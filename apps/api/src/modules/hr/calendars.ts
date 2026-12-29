import {
  addDays,
  type HrCalendar,
  type HrCalendarCreate,
  type HrCalendarPatch,
  type HrHoliday,
  type HrHolidayPasteResult,
  parseHolidayPaste,
  spanDays,
} from "@ocw/contracts";
import { hrCalendars, hrGroups, hrHolidays, hrPeople, hrPersonGroups, type Tx, tenantOf } from "@ocw/db";
import { and, asc, count, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { readHrSettingsRow } from "./settings";

/**
 * Phase 07.20 (D-30, PD-17, PD-20, PD-24; ADR-0055): holiday calendars. Managers keep them under the HR lens (the
 * tables are every member's to read and lens-or-user-less to write); holidays are entered one by one or pasted (the
 * contracts' bounded `parseHolidayPaste`: at most 100 lines, a date already live is skipped), and removed softly
 * (`removed_at`): the row stays, so a confirmed month can still see what it counted, and the date is free again.
 *
 * Every added or removed holiday queues `hr.time_changed` in the same transaction for each active person whose
 * calendar it is (their first group's with a calendar, else the organization's default; PD-17), so the month
 * reconciles (PD-20). Audit `hr.calendar_changed { calendarId }`: ids only, never a date or a name (PD-24).
 */

type CalendarRow = typeof hrCalendars.$inferSelect;
type HolidayRow = typeof hrHolidays.$inferSelect;

/** The most people one calendar change fans out to (T-07.20-09-07). */
const FAN_OUT_MAX = 2000;
/** `hr.time_changed` covers at most 400 days; longer spans are split. */
const CHANGED_SPAN_MAX = 400;

const calendarNotFound = () => notFound("Calendar not found", "calendar_not_found");

function toHoliday(row: HolidayRow): HrHoliday {
  return { id: row.id, calendarId: row.calendarId, date: row.date, name: row.name };
}

async function holidayCounts(tx: Tx, ids: readonly string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const list = await tx
    .select({ calendarId: hrHolidays.calendarId, n: count() })
    .from(hrHolidays)
    .where(and(inArray(hrHolidays.calendarId, [...ids]), isNull(hrHolidays.removedAt)))
    .groupBy(hrHolidays.calendarId);
  return new Map(list.map((r) => [r.calendarId, Number(r.n)]));
}

function toCalendar(row: CalendarRow, holidays: number): HrCalendar {
  return {
    id: row.id,
    name: row.name,
    archivedAt: row.archivedAt ? new Date(row.archivedAt).toISOString() : null,
    holidayCount: holidays,
  };
}

/** `GET /hr/calendars`: every calendar of the organization by name, with its live holiday count. */
export async function listCalendars(tx: Tx): Promise<HrCalendar[]> {
  const list = await tx
    .select()
    .from(hrCalendars)
    .orderBy(asc(hrCalendars.name), asc(hrCalendars.id))
    .limit(200);
  const counts = await holidayCounts(
    tx,
    list.map((c) => c.id),
  );
  return list.map((c) => toCalendar(c, counts.get(c.id) ?? 0));
}

async function loadCalendar(tx: Tx, id: string): Promise<CalendarRow> {
  const [row] = await tx.select().from(hrCalendars).where(eq(hrCalendars.id, id)).limit(1);
  if (!row) throw calendarNotFound();
  return row;
}

async function auditCalendar(core: Pick<Core, "audit">, tx: Tx, calendarId: string): Promise<void> {
  await core.audit.record(tx, {
    action: "hr.calendar_changed",
    resourceType: "hr_calendar",
    resourceId: calendarId,
    metadata: { calendarId },
  });
}

/** `POST /hr/calendars` (manager, under the lens). */
export async function createCalendar(
  core: Pick<Core, "audit">,
  tx: Tx,
  body: HrCalendarCreate,
): Promise<HrCalendar> {
  const [row] = await tx
    .insert(hrCalendars)
    .values({ organizationId: tenantOf(tx).organizationId, name: body.name })
    .returning();
  if (!row) throw new Error("hr calendar insert returned no row");
  await auditCalendar(core, tx, row.id);
  return toCalendar(row, 0);
}

/** `PATCH /hr/calendars/:id` (manager): rename or archive (holidays and their effect stay). */
export async function patchCalendar(
  core: Pick<Core, "audit">,
  tx: Tx,
  id: string,
  patch: HrCalendarPatch,
): Promise<HrCalendar> {
  const current = await loadCalendar(tx, id);
  const [row] = await tx
    .update(hrCalendars)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.archived === true && current.archivedAt === null ? { archivedAt: sql`now()` } : {}),
      ...(patch.archived === false ? { archivedAt: null } : {}),
    })
    .where(eq(hrCalendars.id, id))
    .returning();
  if (!row) throw calendarNotFound();
  await auditCalendar(core, tx, id);
  return toCalendar(row, (await holidayCounts(tx, [id])).get(id) ?? 0);
}

/** `GET /hr/calendars/:id/holidays`: the live holidays by date (every member's). */
export async function listHolidays(tx: Tx, calendarId: string): Promise<HrHoliday[]> {
  await loadCalendar(tx, calendarId);
  const list = await tx
    .select()
    .from(hrHolidays)
    .where(and(eq(hrHolidays.calendarId, calendarId), isNull(hrHolidays.removedAt)))
    .orderBy(asc(hrHolidays.date))
    .limit(2000);
  return list.map(toHoliday);
}

/**
 * PD-17: the active people (not `left`) whose calendar is `calendarId`: their first group (by id) that has a calendar
 * sets it; with none, the organization's default. At most 2000 (T-07.20-09-07).
 */
export async function peopleOnCalendar(tx: Tx, calendarId: string): Promise<string[]> {
  const people = await tx
    .select({ id: hrPeople.id })
    .from(hrPeople)
    .where(ne(hrPeople.status, "left"))
    .orderBy(asc(hrPeople.id))
    .limit(FAN_OUT_MAX);
  if (people.length === 0) return [];
  const memberships = await tx
    .select({ personId: hrPersonGroups.personId, calendarId: hrGroups.calendarId })
    .from(hrPersonGroups)
    .innerJoin(
      hrGroups,
      and(
        eq(hrGroups.organizationId, hrPersonGroups.organizationId),
        eq(hrGroups.id, hrPersonGroups.groupId),
      ),
    )
    .where(
      inArray(
        hrPersonGroups.personId,
        people.map((p) => p.id),
      ),
    )
    .orderBy(asc(hrPersonGroups.personId), asc(hrGroups.id));
  const own = new Map<string, string>();
  for (const m of memberships) {
    if (m.calendarId !== null && !own.has(m.personId)) own.set(m.personId, m.calendarId);
  }
  const fallback = (await readHrSettingsRow(tx))?.calendarId ?? null;
  return people.map((p) => p.id).filter((id) => (own.get(id) ?? fallback) === calendarId);
}

/** Sorted dates grouped into spans of at most 400 days (one `hr.time_changed` each). */
function spansOf(dates: readonly string[]): { from: string; to: string }[] {
  const sorted = [...new Set(dates)].sort();
  const out: { from: string; to: string }[] = [];
  for (const date of sorted) {
    const last = out.at(-1);
    if (last && spanDays(last.from, date) <= CHANGED_SPAN_MAX) last.to = date;
    else out.push({ from: date, to: date });
  }
  return out;
}

/** PD-20: queues the month of every person on the calendar for the changed dates, in this transaction. */
async function queueHolidayChanges(
  core: Pick<Core, "jobs">,
  tx: Tx,
  calendarId: string,
  dates: readonly string[],
): Promise<void> {
  if (dates.length === 0) return;
  const { organizationId } = tenantOf(tx);
  const spans = spansOf(dates);
  for (const personId of await peopleOnCalendar(tx, calendarId)) {
    for (const span of spans) {
      await core.jobs.sendInTx(tx, "hr.time_changed", { organizationId, personId, ...span });
    }
  }
}

export async function liveDates(tx: Tx, calendarId: string): Promise<Set<string>> {
  const list = await tx
    .select({ date: hrHolidays.date })
    .from(hrHolidays)
    .where(and(eq(hrHolidays.calendarId, calendarId), isNull(hrHolidays.removedAt)));
  return new Set(list.map((h) => h.date));
}

/**
 * `POST /hr/calendars/:id/holidays` (manager): one holiday; 409 `holiday_exists` when the date is already live on the
 * calendar. Queues the people on the calendar for that day.
 */
export async function addHoliday(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  userId: string,
  calendarId: string,
  body: { date: string; name: string },
): Promise<HrHoliday> {
  await loadCalendar(tx, calendarId);
  if ((await liveDates(tx, calendarId)).has(body.date)) {
    throw conflict("That day is already a holiday on this calendar", "holiday_exists");
  }
  const [row] = await tx
    .insert(hrHolidays)
    .values({
      organizationId: tenantOf(tx).organizationId,
      calendarId,
      date: body.date,
      name: body.name,
      createdBy: userId,
    })
    // LO-05: a concurrent add of the same date (the live partial unique index) is the same 409, never a 500.
    .onConflictDoNothing()
    .returning();
  if (!row) throw conflict("That day is already a holiday on this calendar", "holiday_exists");
  await queueHolidayChanges(core, tx, calendarId, [row.date]);
  await auditCalendar(core, tx, calendarId);
  return toHoliday(row);
}

/** Adds the holidays whose date is not live yet and answers how many (the caller holds the HR lens). */
export async function addHolidays(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  userId: string,
  calendarId: string,
  holidays: readonly { date: string; name: string }[],
): Promise<number> {
  await loadCalendar(tx, calendarId);
  const live = await liveDates(tx, calendarId);
  const fresh = holidays.filter((h) => !live.has(h.date));
  if (fresh.length === 0) return 0;
  const { organizationId } = tenantOf(tx);
  // LO-05: a date someone else added meanwhile is skipped like one already live, never a 500 for the whole list.
  const added = (
    await tx
      .insert(hrHolidays)
      .values(
        fresh.map((h) => ({ organizationId, calendarId, date: h.date, name: h.name, createdBy: userId })),
      )
      .onConflictDoNothing()
      .returning({ date: hrHolidays.date })
  ).map((r) => r.date);
  if (added.length > 0) {
    await queueHolidayChanges(core, tx, calendarId, added);
    await auditCalendar(core, tx, calendarId);
  }
  return added.length;
}

/**
 * `POST /hr/calendars/:id/holidays/paste` (manager, D-30): every parsed line whose date is not live yet is added (the
 * others, and a date added concurrently, are counted as skipped), every refused line reported by its number. Queues the people on the calendar for
 * the added dates.
 */
export async function pasteHolidays(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  userId: string,
  calendarId: string,
  text: string,
): Promise<HrHolidayPasteResult> {
  const parsed = parseHolidayPaste(text);
  const added = await addHolidays(core, tx, userId, calendarId, parsed.holidays);
  return { added, skipped: parsed.holidays.length - added, errors: parsed.errors };
}

/**
 * `DELETE /hr/calendars/:id/holidays/:holidayId` (manager, PD-17): soft removal (`removed_at`); 404 when it is not a
 * live holiday of that calendar. Queues the people on the calendar for that day.
 */
export async function removeHoliday(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  calendarId: string,
  holidayId: string,
): Promise<void> {
  const [row] = await tx
    .update(hrHolidays)
    .set({ removedAt: sql`now()` })
    .where(
      and(eq(hrHolidays.id, holidayId), eq(hrHolidays.calendarId, calendarId), isNull(hrHolidays.removedAt)),
    )
    .returning();
  if (!row) throw notFound("Holiday not found", "holiday_not_found");
  await queueHolidayChanges(core, tx, calendarId, [row.date]);
  await auditCalendar(core, tx, calendarId);
}

/** The dates of a month (`YYYY-MM`). */
export function monthDays(month: string): string[] {
  const first = `${month}-01`;
  const out: string[] = [];
  for (let d = first; d.slice(0, 7) === month; d = addDays(d, 1)) out.push(d);
  return out;
}
