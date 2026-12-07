import type { HrPerson, HrPersonCreate } from "@ocw/contracts";
import { hrGroups, hrPeople, hrPersonGroups, hrSettings, type Tx, tenantOf } from "@ocw/db";
import { asc, eq, inArray } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { assertActiveMember } from "./access";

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
  };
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
async function today(tx: Tx): Promise<string> {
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
  core: Pick<Core, "audit">,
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
  const startDate = body.startDate ?? (await today(tx));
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
  return toPerson(row, groupIds);
}
