import type { HrChange } from "@ocw/contracts";
import { hrPeople, type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { AuthContext, Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import type { InvitationService } from "../identity";
import { sameId } from "./access";
import { createPerson } from "./people";
import { appendTerms } from "./terms";

/**
 * Phase 07.21-03 (D-01, D-06, D-20, D-45, PD-02 … PD-04, PD-17; ADR-0056): a hire becomes a person, an invitation and,
 * on sign-up, a linked account.
 *
 * - `applyHire` (PD-02), from `hr.change`'s apply under the decider's lens: an `active` person from the start date
 *   (never `onboarding`, which the month build skips: Pitfall 1), its groups and optional first terms through the
 *   panel's own services, audited `hr.person_hired { personId, invite }`. With `invite` and an email it enqueues ONE
 *   `hr.onboarding_notify { step: invite }` in the same transaction: the invitation is created by that durable job
 *   after the apply committed, never inside the approval's savepoint (another pool; a rollback would orphan it). The
 *   email stays in the proposal payload (managers only) and identity's invitation, never in `hr_people` or audit.
 * - `runOnboardingStart` (PD-04), the accept route's job: one user-less transaction links the person whose stored
 *   `invitation_id` is the accepted invitation's id and who has no account yet (`UPDATE … RETURNING`). Never by email
 *   or name: an invitation no person holds links nothing. The 07.20 trigger sets `clock_start`. A user already linked to
 *   another person hits `hr_people_user_idx`: audited `hr.person_link_failed { code: already_linked }` (managers link
 *   by hand), never thrown. 07.21-07: a successful link enqueues `hr.onboarding_notify { step: profile_ask }` in the
 *   same transaction (the welcome in the member's DM, `onboarding-notify.ts`).
 */

type Hire = Extract<HrChange, { kind: "person.hire" }>;

/** The person `applyHire` created and whether the invite step was enqueued. */
export interface AppliedHire {
  personId: string;
  invite: boolean;
}

export async function applyHire(
  tx: Tx,
  core: Pick<Core, "audit" | "jobs">,
  p: { change: Hire; deciderUserId: string; agentId: string; proposalId: string },
): Promise<AppliedHire> {
  const { change } = p;
  const person = await createPerson(
    core,
    tx,
    {
      userId: null,
      displayName: change.person.displayName,
      status: "active",
      startDate: change.person.startDate,
      endDate: null,
      groupIds: change.person.groupIds,
      notes: change.person.notes ?? "",
      ...(change.person.timeZone !== undefined ? { timeZone: change.person.timeZone } : {}),
    },
    p.deciderUserId,
  );
  if (change.terms) {
    await appendTerms(core, tx, person.id, change.terms, { userId: p.deciderUserId, agentId: p.agentId });
  }
  // D-06: an external (no email, or `invite: false`) is never sent anything.
  const invite = change.invite && change.email !== null;
  await core.audit.record(tx, {
    action: "hr.person_hired",
    resourceType: "hr_person",
    resourceId: person.id,
    metadata: { personId: person.id, invite },
  });
  if (invite) {
    await core.jobs.sendInTx(tx, "hr.onboarding_notify", {
      organizationId: tenantOf(tx).organizationId,
      step: "invite",
      personId: person.id,
      proposalId: p.proposalId,
      userId: p.deciderUserId,
    });
  }
  return { personId: person.id, invite };
}

/** The name of the constraint a Postgres unique violation (direct or wrapped by Drizzle) reports, else null. */
export function uniqueViolationOn(err: unknown): string | null {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const pg = e?.code === "23505" ? e : e?.cause?.code === "23505" ? e.cause : null;
  return pg ? (pg.constraint ?? "") : null;
}

/** The accept hook's link (see the file comment). */
export async function runOnboardingStart(
  core: Pick<Core, "db" | "audit" | "jobs">,
  data: JobData<"hr.onboarding_start">,
): Promise<void> {
  await core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    const linked = await withSavepoint(
      tx,
      async (sp) => {
        try {
          const rows = await sp
            .update(hrPeople)
            .set({ userId: data.userId, inviteIssue: null })
            .where(
              and(
                eq(hrPeople.invitationId, data.invitationId),
                isNull(hrPeople.userId),
                // Code review WR-10: a person who left is never linked (their HR record stays theirs alone to read).
                ne(hrPeople.status, "left"),
              ),
            )
            .returning({ id: hrPeople.id });
          return { ok: true as const, personId: rows[0]?.id ?? null };
        } catch (err) {
          // The account already has a person: the constraint name decides, never the message text.
          if (uniqueViolationOn(err) === "hr_people_user_idx") return { ok: false as const };
          throw err;
        }
      },
      (r) => r.ok,
    );
    if (linked.ok) {
      // No HR person holds this invitation (an ordinary invite, or one already linked): nothing to do.
      if (linked.personId === null) return;
      await core.audit.record(tx, {
        action: "hr.person_linked",
        resourceType: "hr_person",
        resourceId: linked.personId,
        metadata: { personId: linked.personId, via: "invitation" },
      });
      // 07.21-07 (D-01, D-22, PD-09): the welcome in the new member's DM, posted by its own job step after this
      // commits. Only a linked person reaches here: an external never has an account (D-06).
      await core.jobs.sendInTx(tx, "hr.onboarding_notify", {
        organizationId: data.organizationId,
        step: "profile_ask",
        personId: linked.personId,
        proposalId: null,
        userId: data.userId,
      });
      return;
    }
    const [person] = await tx
      .select({ id: hrPeople.id })
      .from(hrPeople)
      .where(eq(hrPeople.invitationId, data.invitationId))
      .limit(1);
    await core.audit.record(tx, {
      action: "hr.person_link_failed",
      resourceType: "hr_person",
      resourceId: person?.id ?? null,
      result: "error",
      metadata: { ...(person ? { personId: person.id } : {}), code: "already_linked" },
    });
  });
}

/**
 * Code review WR-07: whether a person other than `personId` holds invitation `invitationId`. Asked before identity
 * creates or refreshes the invitation for an address (identity refreshes a pending one in place: its inviter and expiry
 * would change for a person this request cannot store it on). Read as the caller may read (the lens, or a job).
 */
export async function heldByAnother(tx: Tx, invitationId: string, personId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: hrPeople.id })
    .from(hrPeople)
    .where(and(eq(hrPeople.invitationId, invitationId), ne(hrPeople.id, personId)))
    .limit(1);
  return row !== undefined;
}

/**
 * Code review WR-07: the person row locked for storing an invitation, and whether it is still as the request read it
 * (no account, the same stored invitation). Two managers inviting one person at once: the second sees the first's
 * invitation here and stores nothing (its own new invitation is then revoked by the caller).
 */
export async function lockForInvite(
  tx: Tx,
  person: { id: string; invitationId: string | null },
): Promise<"ok" | "linked" | "changed"> {
  const [row] = await tx
    .select({ userId: hrPeople.userId, invitationId: hrPeople.invitationId })
    .from(hrPeople)
    .where(eq(hrPeople.id, person.id))
    .for("update");
  if (!row || row.userId !== null) return "linked";
  const same =
    row.invitationId === null ? person.invitationId === null : sameId(row.invitationId, person.invitationId);
  return same ? "ok" : "changed";
}

/**
 * Code review WR-07: revokes an invitation this request created but could not store on its person, so no live
 * invitation is left that no person holds. Best effort: one already accepted or revoked is left as it is.
 */
export async function revokeUnheld(
  invitations: Pick<InvitationService, "revokeInvitation">,
  auth: AuthContext,
  invitationId: string,
): Promise<void> {
  try {
    await invitations.revokeInvitation(auth, invitationId);
  } catch (err) {
    if (err instanceof HttpError && (err.statusCode === 404 || err.statusCode === 409)) return;
    throw err;
  }
}
