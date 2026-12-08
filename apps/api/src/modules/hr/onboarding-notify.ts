import { HrChange, type HrInviteIssue, type Invitation } from "@ocw/contracts";
import { hrPeople, hrProposals, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AuthContext, Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { type JobContext, type JobData, lastAttempt } from "../../lib/jobs";
import type { InvitationService } from "../identity";
import { invitationResource, type PermissionService } from "../organization";
import { uniqueViolationOn } from "./onboarding";
import { findPerson, type PersonRow } from "./people";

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
    const rows = await tx
      .update(hrPeople)
      .set({ inviteIssue: issue })
      .where(and(eq(hrPeople.id, data.personId), isNull(hrPeople.userId)))
      .returning({ id: hrPeople.id });
    if (rows.length === 0) return;
    await deps.core.audit.record(tx, {
      action: "hr.invite_unavailable",
      resourceType: "hr_person",
      resourceId: data.personId,
      result: "error",
      metadata: { personId: data.personId, code: auditCode },
    });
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
