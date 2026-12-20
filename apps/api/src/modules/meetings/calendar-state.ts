import {
  type BriefView,
  CalendarEnrollment,
  LiveOccurrence,
  type MeetingCalendarChoice,
  type MeetingCalendarEvent,
} from "@ocw/contracts";
import { meetingCalendars as calendars, meetingOccurrences as occurrences, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { meetingSource, refuseMeeting } from "../connectors";
import type { Owner } from "./inference";
import { normalizedOccurrence } from "./occurrence";

export type CalendarRow = typeof calendars.$inferSelect;
export type OccurrenceRow = typeof occurrences.$inferSelect;
export type CurrentEvent = { calendar: CalendarRow; row: OccurrenceRow; event: MeetingCalendarEvent };
export const changed = () =>
  conflict("This meeting changed. Refresh the calendar before continuing.", "meeting_changed");
export const instant = (date: string | null) => (date === null ? null : new Date(date).toISOString());
export const cleared = { brief: null, references: null, briefUntil: null };
export function calendarBinding(row: CalendarRow): MeetingCalendarChoice {
  return {
    serverId: row.serverId,
    account: "account:" + row.connectionId,
    version: row.sourceVersion,
    calendarId: row.calendarId,
  };
}
export function presentCalendar({ id, calendarId, sourceVersion, prepare, remind }: CalendarRow) {
  return CalendarEnrollment.parse({ id, calendarId, sourceVersion, prepare, remind });
}
export function effective(
  calendar: CalendarRow,
  row: Pick<OccurrenceRow, "prepare" | "remind" | "cancelled" | "startsAt">,
) {
  const enabled = Boolean(row.startsAt) && !row.cancelled;
  return {
    prepare: enabled && (row.prepare ?? calendar.prepare),
    remind: enabled && (row.remind ?? calendar.remind),
  };
}
export function presentOccurrence(
  { calendar, row, event }: CurrentEvent,
  brief: BriefView = { state: "empty" },
) {
  return LiveOccurrence.parse({
    id: row.id,
    calendar: presentCalendar(calendar),
    revision: row.revision,
    title: event.title,
    startsAt: instant(row.startsAt),
    date: "date" in event ? event.date : null,
    zone: "zone" in event ? event.zone : null,
    cancelled: row.cancelled,
    prepare: row.prepare,
    remind: row.remind,
    effective: effective(calendar, row),
    prepareAt: instant(row.prepareAt),
    notifyAt: instant(row.notifyAt),
    brief,
  });
}
export function occurrenceTimes(
  calendar: CalendarRow,
  row: Pick<OccurrenceRow, "prepare" | "remind" | "cancelled" | "startsAt">,
) {
  const enabled = effective(calendar, row);
  const before = (minutes: number) => new Date(Date.parse(row.startsAt!) - minutes * 60000).toISOString();
  return { prepareAt: enabled.prepare ? before(15) : null, notifyAt: enabled.remind ? before(10) : null };
}
type RowLock = boolean | "skip-busy";
export async function calendarRow(tx: Tx, id: string, lock: RowLock = false) {
  const query = tx.select().from(calendars).where(eq(calendars.id, id));
  const [row] = await (lock ? query.for("update", lock === "skip-busy" ? { skipLocked: true } : {}) : query);
  return row;
}
export async function occurrenceRow(tx: Tx, id: string, lock: RowLock = false) {
  const query = tx.select().from(occurrences).where(eq(occurrences.id, id));
  const [row] = await (lock ? query.for("update", lock === "skip-busy" ? { skipLocked: true } : {}) : query);
  return row;
}
export async function authorizeCalendar(core: Core, tx: Tx, owner: Owner, calendar: CalendarRow) {
  if (calendar.organizationId !== owner.organizationId || calendar.ownerUserId !== owner.userId)
    throw notFound();
  const { calendarId: _, ...source } = calendarBinding(calendar);
  await meetingSource(core, owner).assertAccess(tx, source, "calendar");
}
export function normalize(calendar: CalendarRow, event: MeetingCalendarEvent) {
  try {
    return normalizedOccurrence(calendarBinding(calendar), event);
  } catch {
    throw refuseMeeting("unsupported");
  }
}
export async function recordOccurrence(
  tx: Tx,
  calendar: CalendarRow,
  event: MeetingCalendarEvent,
  normalized = normalize(calendar, event),
) {
  const [old] = await tx
    .select()
    .from(occurrences)
    .where(and(eq(occurrences.calendarId, calendar.id), eq(occurrences.instanceKey, normalized.instanceKey)))
    .for("update");
  const { revision, startsAt, cancelled, instanceKey } = normalized;
  const next = {
    revision,
    startsAt,
    cancelled,
    instanceKey,
    externalId: event.id,
    zone: normalized.zone ?? "date",
    endsAt: "endsAt" in event && event.endsAt ? instant(event.endsAt) : null,
    ...occurrenceTimes(calendar, {
      startsAt,
      cancelled,
      prepare: old?.prepare ?? null,
      remind: old?.remind ?? null,
    }),
  };
  if (
    old &&
    old.revision === revision &&
    old.cancelled === cancelled &&
    instant(old.startsAt) === startsAt &&
    instant(old.notifyAt) === next.notifyAt &&
    instant(old.prepareAt) === next.prepareAt
  )
    return old;
  const [row] = old
    ? await tx
        .update(occurrences)
        .set({ ...next, ...cleared })
        .where(eq(occurrences.id, old.id))
        .returning()
    : await tx
        .insert(occurrences)
        .values({
          ...next,
          calendarId: calendar.id,
          ownerUserId: calendar.ownerUserId,
          organizationId: calendar.organizationId,
        })
        .returning();
  if (!row) throw changed();
  return row;
}
export async function lockCurrentEvent(
  core: Core,
  tx: Tx,
  owner: Owner,
  expected: CurrentEvent,
  lock: true | "skip-busy" = true,
) {
  const calendar = await calendarRow(tx, expected.calendar.id, lock);
  if (!calendar || calendar.sourceVersion !== expected.calendar.sourceVersion) throw notFound();
  if (calendar.generation !== expected.calendar.generation) throw changed();
  const row = await occurrenceRow(tx, expected.row.id, lock);
  if (!row || row.calendarId !== calendar.id) throw notFound();
  if (
    row.revision !== expected.row.revision ||
    row.cancelled ||
    instant(row.startsAt) !== instant(expected.row.startsAt)
  )
    throw changed();
  await authorizeCalendar(core, tx, owner, calendar);
  return { ...expected, calendar, row };
}
export async function cancelOccurrence(tx: Tx, id: string) {
  await tx
    .update(occurrences)
    .set({ cancelled: true, prepareAt: null, notifyAt: null, ...cleared })
    .where(eq(occurrences.id, id));
}

/** Fence all old work on either opt-in change. A personal override survives
 * calendar edits. Neither timestamp borrows authority from the other. */
export async function recompute(tx: Tx, row: CalendarRow, unlink = false) {
  const inherited = (name: "prepare" | "remind") =>
    name === "prepare"
      ? sql`coalesce(${occurrences.prepare},${row.prepare})`
      : sql`coalesce(${occurrences.remind},${row.remind})`;
  await tx
    .update(occurrences)
    .set(
      unlink
        ? {
            prepare: null,
            remind: null,
            prepareAt: null,
            notifyAt: null,
            ...cleared,
          }
        : {
            prepareAt: sql`case when not cancelled and ${inherited("prepare")} then starts_at-interval '15 minutes' else null end`,
            notifyAt: sql`case when not cancelled and ${inherited("remind")} then starts_at-interval '10 minutes' else null end`,
          },
    )
    .where(eq(occurrences.calendarId, row.id));
}
