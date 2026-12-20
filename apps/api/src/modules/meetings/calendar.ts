import { randomUUID } from "node:crypto";
import {
  CalendarMeetingList,
  type MeetingCalendarChoice,
  type MeetingCalendarEvent,
  type SetCalendarEnrollment,
  type SetOccurrence,
} from "@ocw/contracts";
import { meetingCalendars as calendars, meetingOccurrences as occurrences, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { meetingSource } from "../connectors";
import {
  authorizeCalendar,
  type CurrentEvent,
  calendarBinding,
  calendarRow,
  cancelOccurrence,
  changed,
  normalize,
  occurrenceRow,
  occurrenceTimes,
  presentCalendar,
  presentOccurrence,
  recompute,
  recordOccurrence,
} from "./calendar-state";
import type { Owner } from "./inference";

const sameCalendar = (binding: MeetingCalendarChoice) =>
  and(
    eq(calendars.connectionId, binding.account.slice(8)),
    eq(calendars.serverId, binding.serverId),
    eq(calendars.calendarId, binding.calendarId),
  );
export async function calendarPage(
  core: Core,
  owner: Owner,
  choice: MeetingCalendarChoice,
  signal?: AbortSignal,
) {
  const match = sameCalendar(choice);
  const [before] = await core.db.withTenant(owner, (tx) => tx.select().from(calendars).where(match));
  const page = await meetingSource(core, owner).calendar(choice, signal);
  signal?.throwIfAborted();
  return core.db.withTenant(owner, async (tx) => {
    // Retire a replaced credential. Never transfer defaults or exception settings.
    if (before && before.sourceVersion !== choice.version) {
      await tx
        .delete(calendars)
        .where(and(eq(calendars.id, before.id), eq(calendars.sourceVersion, before.sourceVersion)));
    }
    const [created] = await tx
      .insert(calendars)
      .values({
        organizationId: owner.organizationId,
        ownerUserId: owner.userId,
        serverId: choice.serverId,
        connectionId: choice.account.slice(8),
        sourceVersion: choice.version,
        calendarId: choice.calendarId,
      })
      .onConflictDoNothing()
      .returning();
    const [calendar] = created ? [created] : await tx.select().from(calendars).where(match).for("update");
    if (!calendar || calendar.sourceVersion !== choice.version) throw notFound();
    if (!created && calendar.cursor !== before?.cursor) throw changed();
    await authorizeCalendar(core, tx, owner, calendar);
    const items = [];
    for (const event of page.items) {
      const row = await recordOccurrence(tx, calendar, event);
      items.push(presentOccurrence({ calendar, row, event }));
    }
    // One opaque page-set version. A concurrent refresh that fetched older
    // metadata must restart instead of overwriting this selection.
    await tx.update(calendars).set({ cursor: randomUUID() }).where(eq(calendars.id, calendar.id));
    signal?.throwIfAborted();
    return CalendarMeetingList.parse({ calendar: presentCalendar(calendar), items, next: page.next });
  });
}

export type MeetingFence = { calendarId: string; generation: number; revision: string };
export async function refreshEvent(
  core: Core,
  owner: Owner,
  id: string,
  fence?: MeetingFence,
  signal?: AbortSignal,
): Promise<CurrentEvent> {
  const before = await core.db.withTenant(owner, async (tx) => {
    const row = await occurrenceRow(tx, id);
    if (!row) throw notFound();
    const calendar = await calendarRow(tx, row.calendarId);
    if (!calendar) throw notFound();
    if (
      fence &&
      (calendar.id !== fence.calendarId ||
        calendar.generation !== fence.generation ||
        row.revision !== fence.revision ||
        row.cancelled)
    )
      throw changed();
    await authorizeCalendar(core, tx, owner, calendar);
    return { calendar, row };
  });
  const binding = calendarBinding(before.calendar);
  let event: MeetingCalendarEvent;
  try {
    event = await meetingSource(core, owner).event({ ...binding, id: before.row.externalId }, signal);
  } catch (err) {
    if (
      err instanceof HttpError &&
      [
        "meeting_unreadable",
        "meeting_not_connected",
        "meeting_needs_reconnect",
        "meeting_approval_required",
      ].includes(err.code)
    ) {
      await core.db.withTenant(owner, async (tx) => {
        const cal = await calendarRow(tx, before.calendar.id, true);
        if (cal?.generation !== before.calendar.generation || cal.cursor !== before.calendar.cursor) return;
        const current = await occurrenceRow(tx, id, true);
        if (current?.revision === before.row.revision) await cancelOccurrence(tx, id);
      });
      throw notFound();
    }
    throw err;
  }
  signal?.throwIfAborted();
  const normalized = normalize(before.calendar, event);
  const result = await core.db.withTenant(owner, async (tx) => {
    const calendar = await calendarRow(tx, before.calendar.id, true);
    if (!calendar || calendar.sourceVersion !== binding.version) throw notFound();
    if (fence && calendar.generation !== fence.generation) throw changed();
    const current = await occurrenceRow(tx, id, true);
    if (!current || current.calendarId !== calendar.id) throw notFound();
    if (
      (current.revision !== before.row.revision || calendar.cursor !== before.calendar.cursor) &&
      (current.revision !== normalized.revision || current.cancelled !== normalized.cancelled)
    )
      throw changed();
    await authorizeCalendar(core, tx, owner, calendar);
    if (normalized.instanceKey !== current.instanceKey) {
      await cancelOccurrence(tx, id);
      return null;
    }
    const row = await recordOccurrence(tx, calendar, event, normalized);
    if (row.revision !== current.revision || row.cancelled !== current.cancelled) {
      await tx.update(calendars).set({ cursor: randomUUID() }).where(eq(calendars.id, calendar.id));
    }
    return { calendar, row, event };
  });
  if (!result) throw notFound();
  if (fence && result.row.revision !== fence.revision) throw changed();
  return result;
}

async function bump(tx: Tx, id: string, changes: { prepare?: boolean; remind?: boolean }) {
  const [row] = await tx
    .update(calendars)
    .set({ ...changes, generation: sql`${calendars.generation}+1`, refreshAt: sql`now()` })
    .where(eq(calendars.id, id))
    .returning();
  if (!row) throw notFound();
  return row;
}
export async function setCalendar(core: Core, owner: Owner, id: string, edit?: SetCalendarEnrollment) {
  const selected = await core.db.withTenant(owner, (tx) => calendarRow(tx, id));
  if (!selected) throw notFound();
  if (edit && edit.sourceVersion !== selected.sourceVersion) throw changed();
  // Stopping a schedule can never depend on provider uptime.
  if (edit?.prepare === true || edit?.remind === true)
    await meetingSource(core, owner).calendar(calendarBinding(selected));
  return core.db.withTenant(owner, async (tx) => {
    const calendar = await calendarRow(tx, id, true);
    if (!calendar || calendar.sourceVersion !== selected.sourceVersion) throw notFound();
    if (edit) await authorizeCalendar(core, tx, owner, calendar);
    const next = await bump(
      tx,
      id,
      edit ? { prepare: edit.prepare, remind: edit.remind } : { prepare: false, remind: false },
    );
    await recompute(tx, next, !edit);
    await core.audit.record(tx, {
      action: edit ? "meeting.calendar_updated" : "meeting.calendar_unlinked",
      resourceType: "meeting_calendar",
      resourceId: id,
    });
    return presentCalendar(next);
  });
}
export async function setOccurrence(core: Core, owner: Owner, id: string, edit: SetOccurrence) {
  const snapshot = await refreshEvent(core, owner, id);
  return core.db.withTenant(owner, async (tx) => {
    const calendar = await calendarRow(tx, snapshot.calendar.id, true);
    if (!calendar || calendar.sourceVersion !== snapshot.calendar.sourceVersion) throw notFound();
    const previous = await occurrenceRow(tx, id, true);
    if (!previous || previous.calendarId !== calendar.id) throw notFound();
    if (
      previous.revision !== edit.revision ||
      previous.revision !== snapshot.row.revision ||
      previous.cancelled ||
      !previous.startsAt
    )
      throw changed();
    await authorizeCalendar(core, tx, owner, calendar);
    const next = await bump(tx, calendar.id, {});
    const prepare = edit.prepare === undefined ? previous.prepare : edit.prepare;
    const remind = edit.remind === undefined ? previous.remind : edit.remind;
    const times = occurrenceTimes(next, { ...previous, prepare, remind });
    const [row] = await tx
      .update(occurrences)
      .set({ prepare, remind, ...times })
      .where(eq(occurrences.id, id))
      .returning();
    if (!row) throw changed();
    await core.audit.record(tx, {
      action: "meeting.preference_updated",
      resourceType: "meeting_occurrence",
      resourceId: id,
    });
    return presentOccurrence({ calendar: next, event: snapshot.event, row });
  });
}
