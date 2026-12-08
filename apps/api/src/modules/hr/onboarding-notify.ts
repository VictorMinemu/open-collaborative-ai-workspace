import { HrChange, type HrInviteIssue, type Invitation } from "@ocw/contracts";
import { hrPeople, hrProposals, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AuthContext, Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { type JobContext, type JobData, lastAttempt } from "../../lib/jobs";
import { ensureAgentDm } from "../chat";
import type { InvitationService } from "../identity";
import { invitationResource, type PermissionService } from "../organization";
import { liveHrAgentId } from "./access";
import { uniqueViolationOn } from "./onboarding";
import { findPerson, type PersonRow } from "./people";
import { readHrSettingsRow } from "./settings";
import { dayName } from "./text";

/**
 * Phase 07.21-03 (D-20, D-43, PD-02 … PD-05, PD-09, PD-17; ADR-0056): the `hr.onboarding_notify` job, one step per
 * proactive onboarding post, dispatched through a step table (03: `invite`; 07 adds `profile_ask` and
 * `profile_status`). Ids only in the payload; every step re-reads inside the tenant.
 *
 * The `invite` step (enqueued by `applyHire` in the Confirm's transaction), outside any HR transaction:
 * 1. a user-less read of the person and the applied hire proposal's email (the email never leaves the payload and
 *    identity's invitation);
 * 2. nothing to do when the person already has an account, or its stored invitation is still pending (a rerun);
 * 3. PD-03: `invitation.create` with role `standard` (least privilege, always) decided for the deciding manager by the
 *    resolver in a transaction opened as them; refreshing someone else's pending invitation for that email also needs
 *    revoke rights on it (the same rule as `POST /api/v1/invitations`);
 * 4. the invitation is created on the auth plane as that manager (`InvitationService.createInvitation`: identity
 *    audits `invitation.created` by them and refreshes a pending one in place, so a resend keeps its id);
 * 5. a user-less transaction stores its id, sent and expiry times on the person and audits `hr.invite_created
 *    { personId, refreshed }`.
 *
 * What cannot be sent is recorded on the person (`invite_issue`) and audited `hr.invite_unavailable { personId, code }`
 * (D-43, PD-03): `not_allowed` when the resolver refuses the manager (anyone who may invite sees Invite on the
 * person's page, plan 12); `already_member` when identity answers that the email is a member (the manager links the
 * member through the 07.19 person edit); any other failure is thrown so the job retries, and on its last attempt
 * becomes `failed` (never the error's text). Audit rows carry ids and codes only, never the email (PD-17).
 *
 * The deciding manager is told in their 1:1 DM with the HR agent, as the agent with no model turn (PD-09), in a fixed
 * sentence naming the person, with the person's panel page as the only link (PD-05): the invitation link never enters
 * a chat message (the agent's model reads the DM) and neither does the email; managers copy or email the link from
 * HR › People (plan 12). Idempotency keys make a rerun the same message (the invited notice's names the person, the
 * invitation and its expiry; an issue's names the person and the code). A refused post (no agent, the Bots module
 * off, …) is audited `hr.onboarding_unposted { personId, step, code }` and never fails the job.
 */

export interface OnboardingNotifyDeps {
  core: Pick<Core, "db" | "audit" | "realtime" | "chatAgent">;
  perms: PermissionService;
  invitations: Pick<InvitationService, "createInvitation" | "findPending" | "getInvitation">;
}

type OnboardingNotifyData = JobData<"hr.onboarding_notify">;
type Step = (deps: OnboardingNotifyDeps, data: OnboardingNotifyData, ctx?: JobContext) => Promise<void>;

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Markdown-inert text: a stored name never becomes a link, an image or emphasis in the agent's message. */
const inert = (v: string) => v.replace(/[\\`*_[\]()<>~|!#]/g, (c) => `\\${c}`);

/** PD-05: the invited notice: the person, the expiry day and their panel page, never the link or the email. */
export function inviteSentText(name: string, expiresOn: string, personId: string): string {
  return (
    `${inert(name)} is invited. The invitation expires on ${expiresOn}. ` +
    `Copy the link or email it from [HR › People › ${inert(name)}](/hr/people/${personId}).`
  );
}

/** D-43: what the deciding manager reads when no invitation could be sent (the person's name only). */
export const INVITE_ISSUE_TEXT: Partial<Record<HrInviteIssue, (name: string) => string>> = {
  not_allowed: (name) =>
    `You can't send workspace invitations. ${inert(name)} was added without one; someone who can invite will see ` +
    "Invite on their page.",
  already_member: (name) => `${inert(name)} already has an account here. Link it from their page.`,
};

/** `2026-12-15T10:00:00.000Z` → `15 Dec 2026`, the day in the organization's HR time zone. */
function localDay(instant: string, timeZone: string): string {
  const iso = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instant));
  return dayName(iso);
}

/** Tells the deciding manager `body` in their 1:1 DM with the HR agent (see the file comment). */
async function tellInviter(
  deps: OnboardingNotifyDeps,
  tx: Tx,
  p: { personId: string; inviterId: string; body: string; idempotencyKey: string },
): Promise<void> {
  const unposted = (code: string) =>
    deps.core.audit.record(tx, {
      action: "hr.onboarding_unposted",
      resourceType: "hr_person",
      resourceId: p.personId,
      result: "error",
      metadata: { personId: p.personId, step: "invite", code: code.slice(0, 64) },
    });
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  if (!agentId) return unposted("no_agent");
  const posted = await withSavepoint(
    tx,
    async (sp) => {
      try {
        const dm = await ensureAgentDm(
          sp,
          { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms },
          { agentId, userId: p.inviterId },
        );
        await deps.core.chatAgent.postAgentMessageIn(sp, {
          agentId,
          conversationId: dm.conversationId,
          threadRootId: null,
          body: p.body,
          idempotencyKey: p.idempotencyKey,
          onBehalfOfUserId: p.inviterId,
        });
        return { ok: true as const };
      } catch (err) {
        if (err instanceof HttpError) return { ok: false as const, code: err.code };
        throw err;
      }
    },
    (r) => r.ok,
  );
  if (!posted.ok) await unposted(posted.code);
}

/** What the invite step reads in the tenant: the person and the hire's email. Null = nothing to send. */
async function readHire(
  tx: Tx,
  data: OnboardingNotifyData & { proposalId: string; userId: string },
): Promise<{ person: PersonRow; email: string } | null> {
  const person = await findPerson(tx, data.personId);
  if (!person || person.userId !== null) return null;
  // The hire's own person: created by the manager whose Confirm enqueued this step.
  if (!sameId(person.createdBy, data.userId)) return null;
  const [p] = await tx.select().from(hrProposals).where(eq(hrProposals.id, data.proposalId)).limit(1);
  if (p?.kind !== "person.hire" || p.status !== "applied") return null;
  const parsed = HrChange.safeParse(p.payload);
  if (!parsed.success || parsed.data.kind !== "person.hire") return null;
  // D-06: no email, or `invite: false` (an external) → nothing, ever.
  if (!parsed.data.invite || parsed.data.email === null) return null;
  return { person, email: parsed.data.email };
}

/** A pending, unexpired invitation of the organization, else null (gone, revoked, accepted or expired). */
async function stillPending(
  deps: OnboardingNotifyDeps,
  auth: AuthContext,
  id: string,
): Promise<Invitation | null> {
  try {
    const inv = await deps.invitations.getInvitation(auth, id);
    return inv.status === "pending" && Date.parse(inv.expiresAt) > Date.now() ? inv : null;
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return null;
    throw err;
  }
}

/** PD-03: may `inviterId` invite `email` with role `standard` (and refresh someone else's pending invitation)? */
async function mayInvite(deps: OnboardingNotifyDeps, auth: AuthContext, email: string): Promise<boolean> {
  const pending = await deps.invitations.findPending(auth, email);
  return deps.core.db.withTenant({ organizationId: auth.organizationId, userId: auth.userId }, async (tx) => {
    const principal = { kind: "user" as const, userId: auth.userId };
    const create = await deps.perms.decide(
      tx,
      principal,
      "invitation.create",
      invitationResource({ inviterId: auth.userId, role: "standard" }, auth.userId),
    );
    if (!create.allowed) return false;
    if (!pending || sameId(pending.inviterId, auth.userId)) return true;
    const revoke = await deps.perms.decide(
      tx,
      principal,
      "invitation.revoke",
      invitationResource({ inviterId: pending.inviterId, role: pending.role }, auth.userId),
    );
    return revoke.allowed;
  });
}

/** Records why no invitation was sent (see the file comment). */
async function recordIssue(
  deps: OnboardingNotifyDeps,
  data: OnboardingNotifyData,
  issue: HrInviteIssue,
  auditCode: string = issue,
): Promise<void> {
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    const [row] = await tx
      .update(hrPeople)
      .set({ inviteIssue: issue })
      .where(and(eq(hrPeople.id, data.personId), isNull(hrPeople.userId)))
      .returning({ id: hrPeople.id, displayName: hrPeople.displayName });
    if (!row) return;
    await deps.core.audit.record(tx, {
      action: "hr.invite_unavailable",
      resourceType: "hr_person",
      resourceId: row.id,
      result: "error",
      metadata: { personId: row.id, code: auditCode },
    });
    const text = INVITE_ISSUE_TEXT[issue];
    if (text && data.userId) {
      await tellInviter(deps, tx, {
        personId: row.id,
        inviterId: data.userId,
        body: text(row.displayName),
        idempotencyKey: `hr:invite_issue:${row.id}:${issue}`,
      });
    }
  });
}

/** The `invite` step (see the file comment). */
const inviteStep: Step = async (deps, data, ctx) => {
  const { proposalId, userId: inviterId } = data;
  if (!proposalId || !inviterId) return;
  const tenant = { organizationId: data.organizationId, userId: null };
  const hire = await deps.core.db.withTenant(tenant, (tx) =>
    readHire(tx, { ...data, proposalId, userId: inviterId }),
  );
  if (!hire) return;
  const { person, email } = hire;
  // The inviter's context on the auth plane: no session (a job), the web client kind.
  const auth: AuthContext = {
    organizationId: data.organizationId,
    userId: inviterId,
    sessionId: "",
    name: "",
    email: "",
    clientKind: "web",
  };
  if (person.invitationId && (await stillPending(deps, auth, person.invitationId))) return;
  if (!(await mayInvite(deps, auth, email))) return recordIssue(deps, data, "not_allowed");

  let invitation: Invitation;
  try {
    invitation = await deps.invitations.createInvitation(auth, { email, role: "standard" });
  } catch (err) {
    // Identity's own conflict code, never its message text.
    if (err instanceof HttpError && err.code === "already_member") {
      return recordIssue(deps, data, "already_member");
    }
    if (lastAttempt(ctx)) return recordIssue(deps, data, "failed");
    throw err;
  }
  const taken = await deps.core.db.withTenant(tenant, async (tx) => {
    // Another person already holds this invitation (two hires with one email): its own savepoint, then a code.
    const stored = await withSavepoint(
      tx,
      async (sp) => {
        try {
          const rows = await sp
            .update(hrPeople)
            .set({
              invitationId: invitation.id,
              invitedAt: sql`now()`,
              inviteExpiresAt: invitation.expiresAt,
              inviteIssue: null,
            })
            .where(and(eq(hrPeople.id, person.id), isNull(hrPeople.userId)))
            .returning({ id: hrPeople.id });
          return { ok: true as const, count: rows.length };
        } catch (err) {
          if (uniqueViolationOn(err) === "hr_people_invitation_uq") return { ok: false as const };
          throw err;
        }
      },
      (r) => r.ok,
    );
    if (!stored.ok) return true;
    if (stored.count === 0) return false;
    await deps.core.audit.record(tx, {
      action: "hr.invite_created",
      resourceType: "hr_person",
      resourceId: person.id,
      metadata: { personId: person.id, refreshed: sameId(person.invitationId, invitation.id) },
    });
    const zone = (await readHrSettingsRow(tx))?.timeZone ?? "UTC";
    await tellInviter(deps, tx, {
      personId: person.id,
      inviterId,
      body: inviteSentText(person.displayName, localDay(invitation.expiresAt, zone), person.id),
      idempotencyKey: `hr:invite:${person.id}:${invitation.id}:${invitation.expiresAt}`,
    });
    return false;
  });
  if (taken) await recordIssue(deps, data, "failed", "invitation_taken");
};

/** 07.21-07 ships the profile steps with their producers (PD-09); until then they post nothing. */
const notYet: Step = async () => {};

const STEPS: Record<OnboardingNotifyData["step"], Step> = {
  invite: inviteStep,
  profile_ask: notYet,
  profile_status: notYet,
};

/** The `hr.onboarding_notify` job (see the file comment). */
export async function runOnboardingNotify(
  deps: OnboardingNotifyDeps,
  data: OnboardingNotifyData,
  ctx?: JobContext,
): Promise<void> {
  await STEPS[data.step](deps, data, ctx);
}
