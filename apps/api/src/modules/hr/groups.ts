import type { HrCurrency, HrGroup, HrGroupCreate, HrGroupPatch, HrLadderLevel } from "@ocw/contracts";
import { hrCalendars, hrGroups, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { requireLiveRoute } from "./pay-routes";
import { rebuildProposedMonths } from "./stale";

/**
 * Phase 07.19 (D-04, D-24; ADR-0054): groups drive behaviour (default route, time policy, currency, ladder). They are
 * configuration every member with `hr.read` reads (no row policy beyond the tenant's); only managers write, under the
 * HR lens (the routes wrap these in `withHrLens`). Archived, never deleted. Audit carries ids and field names only.
 * 07.20 (D-23, D-30, PD-16, PD-17, PD-28): every group also answers its working week (`workDays`, `dailyMinutes`) and
 * its holiday calendar; a calendar must be a live calendar of the tenant.
 */

export type GroupRow = typeof hrGroups.$inferSelect;

export function toGroup(r: GroupRow): HrGroup {
  return {
    id: r.id,
    name: r.name,
    defaultRouteId: r.defaultRouteId,
    timePolicy: r.timePolicy,
    // Every writer (this file, preset A) sets a currency; the column is nullable only for the schema's sake.
    currency: (r.currency ?? "EUR") as HrCurrency,
    ladder: r.ladder as HrLadderLevel[],
    archivedAt: r.archivedAt === null ? null : new Date(r.archivedAt).toISOString(),
    workDays: [...r.workDays],
    dailyMinutes: r.dailyMinutes,
    calendarId: r.calendarId,
  };
}

/** 400 `calendar_not_found` unless `id` is a live (not archived) calendar the tenant holds (RLS hides the rest). */
export async function requireLiveCalendar(tx: Tx, id: string): Promise<void> {
  const [row] = await tx
    .select({ id: hrCalendars.id })
    .from(hrCalendars)
    .where(and(eq(hrCalendars.id, id), isNull(hrCalendars.archivedAt)))
    .limit(1);
  if (!row) throw new HttpError(400, "calendar_not_found", "That calendar does not exist");
}

export async function listGroups(tx: Tx): Promise<HrGroup[]> {
  const rows = await tx.select().from(hrGroups).orderBy(asc(hrGroups.name), asc(hrGroups.id));
  return rows.map(toGroup);
}

/** The tenant's group `id` (404 when absent: RLS hides every other organization's). */
async function requireGroup(tx: Tx, id: string): Promise<GroupRow> {
  const [row] = await tx.select().from(hrGroups).where(eq(hrGroups.id, id)).limit(1);
  if (!row) throw notFound("Group not found", "group_not_found");
  return row;
}

/** Inserts a group (the caller holds the HR lens). A default route must be a live route of the tenant. */
export async function createGroup(core: Pick<Core, "audit">, tx: Tx, body: HrGroupCreate): Promise<HrGroup> {
  if (body.defaultRouteId) await requireLiveRoute(tx, body.defaultRouteId);
  if (body.calendarId) await requireLiveCalendar(tx, body.calendarId);
  const [row] = await tx
    .insert(hrGroups)
    .values({
      organizationId: tenantOf(tx).organizationId,
      name: body.name,
      defaultRouteId: body.defaultRouteId,
      timePolicy: body.timePolicy,
      currency: body.currency,
      ladder: body.ladder,
      // Absent = the database defaults (Mon–Fri, 480 minutes, no calendar).
      ...(body.workDays !== undefined ? { workDays: body.workDays } : {}),
      ...(body.dailyMinutes !== undefined ? { dailyMinutes: body.dailyMinutes } : {}),
      ...(body.calendarId !== undefined ? { calendarId: body.calendarId } : {}),
    })
    .returning();
  if (!row) throw new Error("group insert failed");
  await core.audit.record(tx, {
    action: "hr.group_created",
    resourceType: "hr_group",
    resourceId: row.id,
    metadata: { groupId: row.id },
  });
  return toGroup(row);
}

/**
 * Applies a patch to a group (the caller holds the HR lens). `archived` sets or clears `archivedAt`; a new default
 * route must be live. Writes and audits only the fields that changed (`hr.group_updated { groupId, changed }`).
 */
export async function patchGroup(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  id: string,
  body: HrGroupPatch,
): Promise<HrGroup> {
  const row = await requireGroup(tx, id);
  const set: Partial<typeof hrGroups.$inferInsert> = {};
  const changed: string[] = [];
  if (body.name !== undefined && body.name !== row.name) {
    set.name = body.name;
    changed.push("name");
  }
  if (body.defaultRouteId !== undefined && body.defaultRouteId !== row.defaultRouteId) {
    if (body.defaultRouteId) await requireLiveRoute(tx, body.defaultRouteId);
    set.defaultRouteId = body.defaultRouteId;
    changed.push("defaultRouteId");
  }
  if (body.timePolicy !== undefined && body.timePolicy !== row.timePolicy) {
    set.timePolicy = body.timePolicy;
    changed.push("timePolicy");
  }
  if (body.currency !== undefined && body.currency !== row.currency) {
    set.currency = body.currency;
    changed.push("currency");
  }
  if (body.ladder !== undefined && JSON.stringify(body.ladder) !== JSON.stringify(row.ladder)) {
    set.ladder = body.ladder;
    changed.push("ladder");
  }
  if (body.workDays !== undefined && JSON.stringify(body.workDays) !== JSON.stringify(row.workDays)) {
    set.workDays = body.workDays;
    changed.push("workDays");
  }
  if (body.dailyMinutes !== undefined && body.dailyMinutes !== row.dailyMinutes) {
    set.dailyMinutes = body.dailyMinutes;
    changed.push("dailyMinutes");
  }
  if (body.calendarId !== undefined && body.calendarId?.toLowerCase() !== row.calendarId?.toLowerCase()) {
    if (body.calendarId) await requireLiveCalendar(tx, body.calendarId);
    set.calendarId = body.calendarId;
    changed.push("calendarId");
  }
  if (body.archived !== undefined && body.archived !== (row.archivedAt !== null)) {
    set.archivedAt = body.archived ? new Date().toISOString() : null;
    changed.push("archived");
  }
  if (changed.length === 0) return toGroup(row);
  const [updated] = await tx.update(hrGroups).set(set).where(eq(hrGroups.id, row.id)).returning();
  if (!updated) throw notFound("Group not found", "group_not_found");
  await core.audit.record(tx, {
    action: "hr.group_updated",
    resourceType: "hr_group",
    resourceId: row.id,
    metadata: { groupId: row.id, changed: changed.sort() },
  });
  await rebuildProposedMonths(core, tx, null);
  return toGroup(updated);
}
