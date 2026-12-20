import { randomUUID } from "node:crypto";
import type { MeetingCalendarEvent } from "@ocw/contracts";
import { meetingCalendars as calendars, meetingOccurrences as occurrences } from "@ocw/db";
import { and, eq, notInArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { meetingSource } from "../connectors";
import {
  authorizeCalendar,
  calendarBinding,
  calendarRow,
  cleared,
  normalize,
  recordOccurrence,
} from "./calendar-state";
import type { Owner } from "./inference";

const revoked = new Set([
  "meeting_not_connected",
  "meeting_needs_reconnect",
  "meeting_approval_required",
  "meeting_unreadable",
  "meeting_unsupported",
]);
type Status = "stale" | "updated" | "deferred" | "unavailable";
const refreshAfter = sql`clock_timestamp()+interval '1 minute'`;

/** Read a bounded full set. Page cursors are scoped to the source and expire
 * at the provider. The DB marker is committed only with a complete refresh.
 * Partial results, unknown ordering and interrupted workers leave the last
 * complete set intact. No calendar text or bearer survives the attempt. */
export async function refreshMeetingCalendar(
  core: Core,
  owner: Owner,
  id: string,
  generation: number,
): Promise<Status> {
  const initial = await core.db.withTenant(owner, (tx) => calendarRow(tx, id));
  if (!initial || initial.generation !== generation) return "stale";
  const binding = calendarBinding(initial);
  const source = meetingSource(core, owner);
  const signal = AbortSignal.timeout(35000);
  const events = new Map<string, MeetingCalendarEvent>();
  const ids = new Set<string>();
  try {
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= 10) throw new Error("Incomplete calendar");
      const result = await source.calendar({ ...binding, cursor }, signal);
      for (const event of result.items) {
        const normalized = normalize(initial, event);
        if (ids.has(event.id) || events.has(normalized.instanceKey)) throw new Error("Ambiguous occurrence");
        ids.add(event.id);
        events.set(normalized.instanceKey, event);
      }
      if (!result.next) break;
      cursor = result.next;
    }
    signal.throwIfAborted();
    return await core.db.withTenant(owner, async (tx) => {
      const calendar = await calendarRow(tx, id, true);
      if (!calendar || calendar.generation !== generation || calendar.cursor !== initial.cursor)
        return "stale";
      await authorizeCalendar(core, tx, owner, calendar);
      for (const event of events.values()) {
        signal.throwIfAborted();
        await recordOccurrence(tx, calendar, event);
      }
      await tx
        .update(occurrences)
        .set({ cancelled: true, prepareAt: null, notifyAt: null, ...cleared })
        .where(
          and(
            eq(occurrences.calendarId, id),
            events.size ? notInArray(occurrences.instanceKey, [...events.keys()]) : undefined,
          ),
        );
      signal.throwIfAborted();
      await tx
        .update(calendars)
        .set({ cursor: randomUUID(), refreshAt: refreshAfter })
        .where(eq(calendars.id, id));
      return "updated" as const;
    });
  } catch (err) {
    const withdrawn = err instanceof HttpError && revoked.has(err.code);
    return core.db.withTenant(owner, async (tx) => {
      const calendar = await calendarRow(tx, id, true);
      if (!calendar || calendar.generation !== generation || calendar.cursor !== initial.cursor)
        return "stale";
      if (withdrawn) {
        await tx
          .update(calendars)
          .set({ prepare: false, remind: false, generation: generation + 1, refreshAt: refreshAfter })
          .where(eq(calendars.id, id));
        await tx
          .update(occurrences)
          .set({ cancelled: true, prepare: null, remind: null, prepareAt: null, notifyAt: null, ...cleared })
          .where(eq(occurrences.calendarId, id));
        await core.audit.record(tx, {
          action: "meeting.calendar_unavailable",
          resourceId: id,
          resourceType: "meeting_calendar",
        });
        return "unavailable" as const;
      }
      await tx.update(calendars).set({ refreshAt: refreshAfter }).where(eq(calendars.id, id));
      return "deferred" as const;
    });
  }
}
