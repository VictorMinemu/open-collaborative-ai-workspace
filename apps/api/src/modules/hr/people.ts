import {
  type HrInvitationState,
  type HrInviteIssue,
  type HrOnboardingSummary,
  type HrPerson,
  type HrPersonCreate,
  type HrPersonPatch,
  type Invitation,
  missingRequired,
  profileState,
} from "@ocw/contracts";
import { hrGroups, hrPeople, hrPersonGroups, hrPersonProfile, hrSettings, type Tx, tenantOf } from "@ocw/db";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { assertActiveMember } from "./access";
import { assertNotOwnPay, assertOwnLinkAllowed } from "./own-pay";
import { profileFieldsOf, readHrSettingsRow } from "./settings";
import { rebuildProposedMonths } from "./stale";

/**
 * Phase 07.19 (D-02, D-24, D-40; ADR-0054): the people HR pays, with or without a workspace account. Reads run as
 * whoever the transaction is: under the HR lens a manager sees every person of the tenant; anyone else sees only the
 * person linked to their own account (RLS), so "not visible" and "does not exist" are the same 404. Writes run under
 * the lens (the routes wrap them in `withHrLens`). Never deleted: a person who leaves gets `status = 'left'`.
 */

export type PersonRow = typeof hrPeople.$inferSelect;

export function toPerson(r: PersonRow, groupIds: readonly string[]): HrPerson {
  return {
    id: r.id,
    userId: r.userId,
    displayName: r.displayName,
    status: r.status,
    startDate: r.startDate,
    endDate: r.endDate,
    groupIds: [...groupIds],
    notes: r.notes ?? "",
    createdAt: new Date(r.createdAt).toISOString(),
    // 07.20 (D-22, PD-28): the person's own zone; null = the organization's HR zone.
    timeZone: r.timeZone,
  };
}

/** What the invitation state needs of a person: its account and the invitation columns (07.21-02). */
export type InvitationColumns = Pick<
  PersonRow,
  "userId" | "invitationId" | "inviteExpiresAt" | "inviteIssue"
>;

/**
 * 07.21-12 (D-45, PD-06): where a person's invitation stands, apart from `status`. A linked person reads `accepted` when
 * an invitation linked them (`none` when a manager linked a member by hand). Otherwise: with `live` (identity's
 * invitation, one person's page) its status decides, pending until its expiry; without it (`undefined`, lists) the HR
 * columns do: pending until `invite_expires_at`, expired after. A gone or revoked invitation (`live === null`) reads as
 * never sent. An issue (`invite_issue`) reads `unavailable` when no invitation stands.
 */
export function invitationStateOf(
  p: InvitationColumns,
  live?: Pick<Invitation, "status" | "expiresAt"> | null,
  now: number = Date.now(),
): { state: HrInvitationState; issue: HrInviteIssue | null } {
  if (p.userId !== null) return { state: p.invitationId ? "accepted" : "none", issue: null };
  const issue = (p.inviteIssue as HrInviteIssue | null) ?? null;
  const unsent = { state: issue ? ("unavailable" as const) : ("none" as const), issue };
  if (!p.invitationId) return unsent;
  if (live === undefined) {
    const expires = p.inviteExpiresAt ? Date.parse(p.inviteExpiresAt) : 0;
    return { state: expires > now ? "pending" : "expired", issue: null };
  }
  if (live === null) return unsent;
  if (live.status === "accepted") return { state: "accepted", issue: null };
  if (live.status !== "pending") return unsent;
  return { state: Date.parse(live.expiresAt) > now ? "pending" : "expired", issue: null };
}

/**
 * 07.21-12 (D-28, PD-06, PD-14): each person's onboarding for the managers' directory, in two batched reads (the
 * invitation columns of `hr_people`; the latest confirmed profile version per person) plus the configured fields,
 * never one query per person. The invitation comes from the HR columns (`invitationStateOf` without `live`); the
 * profile's state and how many required fields are empty (never which values). Only the managers' list calls this:
 * agent tools and a member's own record never carry it (T-07.21-12-05).
 */
export async function onboardingSummaries(
  tx: Tx,
  personIds: readonly string[],
): Promise<Map<string, HrOnboardingSummary>> {
  const out = new Map<string, HrOnboardingSummary>();
  if (personIds.length === 0) return out;
  const ids = [...personIds];
  const people = await tx
    .select({
      id: hrPeople.id,
      userId: hrPeople.userId,
      invitationId: hrPeople.invitationId,
      inviteExpiresAt: hrPeople.inviteExpiresAt,
      inviteIssue: hrPeople.inviteIssue,
    })
    .from(hrPeople)
    .where(inArray(hrPeople.id, ids));
  const latest = await tx
    .selectDistinctOn([hrPersonProfile.personId], {
      personId: hrPersonProfile.personId,
      values: hrPersonProfile.values,
    })
    .from(hrPersonProfile)
    .where(and(inArray(hrPersonProfile.personId, ids), eq(hrPersonProfile.state, "confirmed")))
    .orderBy(hrPersonProfile.personId, desc(hrPersonProfile.createdAt), desc(hrPersonProfile.id));
  const valuesBy = new Map(latest.map((r) => [r.personId, stringValues(r.values)]));
  const fields = profileFieldsOf(await readHrSettingsRow(tx));
  for (const p of people) {
    const values = valuesBy.get(p.id) ?? {};
    const { state, issue } = invitationStateOf(p);
    out.set(p.id, {
      invitation: state,
      linked: p.userId !== null,
      profile: profileState(fields, values),
      issue,
      missingCount: missingRequired(fields, values).length,
    });
  }
  return out;
}

/** A stored profile version's values (jsonb), strings only. */
function stringValues(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
  return out;
}

async function groupIdsOf(tx: Tx, personIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (personIds.length === 0) return out;
  const rows = await tx
    .select({ personId: hrPersonGroups.personId, groupId: hrPersonGroups.groupId })
    .from(hrPersonGroups)
    .where(inArray(hrPersonGroups.personId, [...personIds]))
    .orderBy(asc(hrPersonGroups.createdAt), asc(hrPersonGroups.groupId));
  for (const r of rows) out.set(r.personId, [...(out.get(r.personId) ?? []), r.groupId]);
  return out;
}

/** Every person the transaction may read, by name (a manager under the lens: everyone). */
export async function listPeople(tx: Tx): Promise<HrPerson[]> {
  const rows = await tx.select().from(hrPeople).orderBy(asc(hrPeople.displayName), asc(hrPeople.id));
  const groups = await groupIdsOf(
    tx,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toPerson(r, groups.get(r.id) ?? []));
}

/** The person `id` when the transaction may read it, else null (absent, other tenant or not theirs). */
export async function findPerson(tx: Tx, id: string): Promise<PersonRow | null> {
  const [row] = await tx.select().from(hrPeople).where(eq(hrPeople.id, id)).limit(1);
  return row ?? null;
}

export async function getPerson(tx: Tx, id: string): Promise<HrPerson | null> {
  const row = await findPerson(tx, id);
  if (!row) return null;
  return toPerson(row, (await groupIdsOf(tx, [row.id])).get(row.id) ?? []);
}

/** Today in the organization's HR time zone (UTC before setup), as `YYYY-MM-DD`. */
export async function hrToday(tx: Tx): Promise<string> {
  const [s] = await tx.select({ timeZone: hrSettings.timeZone }).from(hrSettings).limit(1);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: s?.timeZone ?? "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** 400 `group_not_found` unless every id is a live group of the tenant. */
export async function assertLiveGroups(tx: Tx, groupIds: readonly string[]): Promise<void> {
  const unique = [...new Set(groupIds)];
  if (unique.length === 0) return;
  const rows = await tx
    .select({ id: hrGroups.id, archivedAt: hrGroups.archivedAt })
    .from(hrGroups)
    .where(inArray(hrGroups.id, unique));
  if (rows.length !== unique.length || rows.some((g) => g.archivedAt !== null)) {
    throw new HttpError(400, "group_not_found", "That group does not exist");
  }
}

/**
 * Inserts a person (the caller holds the HR lens). A linked account must be an active member with no person yet (409
 * `person_exists`); groups must be live. No start date = today in the organization's HR time zone.
 */
export async function createPerson(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  body: HrPersonCreate,
  createdBy: string,
): Promise<HrPerson> {
  if (body.userId) {
    await assertActiveMember(tx, body.userId);
    const [taken] = await tx
      .select({ id: hrPeople.id })
      .from(hrPeople)
      .where(eq(hrPeople.userId, body.userId))
      .limit(1);
    if (taken) throw new HttpError(409, "person_exists", "That member already has an HR record");
  }
  await assertLiveGroups(tx, body.groupIds);
  const startDate = body.startDate ?? (await hrToday(tx));
  if (body.endDate && body.endDate < startDate) {
    throw new HttpError(400, "bad_request", "endDate must not precede startDate");
  }
  const { organizationId } = tenantOf(tx);
  const [row] = await tx
    .insert(hrPeople)
    .values({
      organizationId,
      userId: body.userId,
      displayName: body.displayName,
      status: body.status,
      startDate,
      endDate: body.endDate,
      notes: body.notes === "" ? null : body.notes,
      timeZone: body.timeZone ?? null,
      createdBy,
    })
    .returning();
  if (!row) throw new Error("person insert failed");
  const groupIds = [...new Set(body.groupIds)];
  if (groupIds.length > 0) {
    await tx
      .insert(hrPersonGroups)
      .values(groupIds.map((groupId) => ({ organizationId, personId: row.id, groupId })));
  }
  await core.audit.record(tx, {
    action: "hr.person_created",
    resourceType: "hr_person",
    resourceId: row.id,
    metadata: { personId: row.id, linked: row.userId !== null },
  });
  await rebuildProposedMonths(core, tx, null);
  return toPerson(row, groupIds);
}

/** The person the transaction may read, else 404 `person_not_found` (absent, other tenant or not theirs). */
export async function requirePerson(tx: Tx, id: string): Promise<PersonRow> {
  const row = await findPerson(tx, id);
  if (!row) throw notFound("Person not found", "person_not_found");
  return row;
}

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";

/**
 * Applies a patch to a person (the caller holds the HR lens). A linked account must be an active member that no other
 * person links (409 `user_already_linked`); the start date stays set and the dates stay in order against the stored
 * row. Writes and audits only the fields that changed (`hr.person_updated { personId, changed }`, field names only).
 */
export async function patchPerson(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  id: string,
  body: HrPersonPatch,
  actorUserId: string | null,
): Promise<HrPerson> {
  const row = await requirePerson(tx, id);
  const set: Partial<typeof hrPeople.$inferInsert> = {};
  const changed: string[] = [];
  const alreadyLinked = () =>
    new HttpError(409, "user_already_linked", "That member is already linked to another person");
  if (body.userId !== undefined && body.userId?.toLowerCase() !== row.userId?.toLowerCase()) {
    // PD-16 (code review CR-02): never unlink, move or (once it has pay) link one's own record.
    await assertOwnLinkAllowed(tx, row, body.userId, actorUserId);
    if (body.userId) {
      await assertActiveMember(tx, body.userId);
      const [taken] = await tx
        .select({ id: hrPeople.id })
        .from(hrPeople)
        .where(and(eq(hrPeople.userId, body.userId), ne(hrPeople.id, row.id)))
        .limit(1);
      if (taken) throw alreadyLinked();
    }
    set.userId = body.userId;
    changed.push("userId");
  }
  if (body.displayName !== undefined && body.displayName !== row.displayName) {
    set.displayName = body.displayName;
    changed.push("displayName");
  }
  if (body.status !== undefined && body.status !== row.status) {
    set.status = body.status;
    changed.push("status");
  }
  if (body.startDate !== undefined) {
    if (body.startDate === null) throw new HttpError(400, "bad_request", "A person needs a start date");
    if (body.startDate !== row.startDate) {
      set.startDate = body.startDate;
      changed.push("startDate");
    }
  }
  if (body.endDate !== undefined && body.endDate !== row.endDate) {
    set.endDate = body.endDate;
    changed.push("endDate");
  }
  if (body.notes !== undefined && body.notes !== (row.notes ?? "")) {
    set.notes = body.notes === "" ? null : body.notes;
    changed.push("notes");
  }
  if (body.timeZone !== undefined && body.timeZone !== row.timeZone) {
    set.timeZone = body.timeZone;
    changed.push("timeZone");
  }
  const start = set.startDate ?? row.startDate;
  const end = set.endDate !== undefined ? set.endDate : row.endDate;
  if (end && end < start) throw new HttpError(400, "bad_request", "endDate must not precede startDate");
  if (changed.length === 0) return toPerson(row, (await groupIdsOf(tx, [row.id])).get(row.id) ?? []);
  let updated: PersonRow | undefined;
  try {
    [updated] = await tx
      .update(hrPeople)
      .set({ ...set, updatedAt: new Date().toISOString() })
      .where(eq(hrPeople.id, row.id))
      .returning();
  } catch (err) {
    // Two managers linking the same member at once: the unique index decides, the loser gets the same 409.
    if (isUniqueViolation(err)) throw alreadyLinked();
    throw err;
  }
  if (!updated) throw notFound("Person not found", "person_not_found");
  await core.audit.record(tx, {
    action: "hr.person_updated",
    resourceType: "hr_person",
    resourceId: row.id,
    metadata: { personId: row.id, changed: changed.sort() },
  });
  // Code review WR-10: a person who left keeps no live invitation. The revoke runs on the auth plane, so it is its own
  // job step after this commits (`onboarding-notify.ts`); until then the accept hook links no person who left.
  if (updated.status === "left" && updated.userId === null && updated.invitationId !== null) {
    await core.jobs.sendInTx(tx, "hr.onboarding_notify", {
      organizationId: tenantOf(tx).organizationId,
      step: "revoke_invite",
      personId: row.id,
      proposalId: null,
      userId: actorUserId,
    });
  }
  await rebuildProposedMonths(core, tx, null);
  return toPerson(updated, (await groupIdsOf(tx, [row.id])).get(row.id) ?? []);
}

/**
 * Replaces a person's groups (the caller holds the HR lens). Newly added groups must be live; a group the person is
 * already in stays even if it was archived since. Audited as `hr.person_updated { personId, changed: ["groupIds"] }`
 * only when the set changed.
 */
export async function setPersonGroups(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  id: string,
  groupIds: readonly string[],
  actorUserId: string | null,
): Promise<HrPerson> {
  const row = await requirePerson(tx, id);
  const current = (await groupIdsOf(tx, [row.id])).get(row.id) ?? [];
  const wanted = [...new Set(groupIds.map((g) => g.toLowerCase()))];
  const added = wanted.filter((g) => !current.includes(g));
  const removed = current.filter((g) => !wanted.includes(g));
  if (added.length === 0 && removed.length === 0) return toPerson(row, current);
  // PD-16 (code review CR-02): a group brings its raise rules, so nobody sets their own groups.
  await assertNotOwnPay(tx, row.id, actorUserId);
  await assertLiveGroups(tx, added);
  if (removed.length > 0) {
    await tx
      .delete(hrPersonGroups)
      .where(and(eq(hrPersonGroups.personId, row.id), inArray(hrPersonGroups.groupId, removed)));
  }
  if (added.length > 0) {
    const { organizationId } = tenantOf(tx);
    await tx
      .insert(hrPersonGroups)
      .values(added.map((groupId) => ({ organizationId, personId: row.id, groupId })))
      .onConflictDoNothing();
  }
  await core.audit.record(tx, {
    action: "hr.person_updated",
    resourceType: "hr_person",
    resourceId: row.id,
    metadata: { personId: row.id, changed: ["groupIds"] },
  });
  await rebuildProposedMonths(core, tx, null);
  return toPerson(row, (await groupIdsOf(tx, [row.id])).get(row.id) ?? []);
}
