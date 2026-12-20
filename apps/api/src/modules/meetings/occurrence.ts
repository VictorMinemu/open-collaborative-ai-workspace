import { canonicalJson, MeetingCalendarChoice, MeetingCalendarEvent } from "@ocw/contracts";
import { sha256Hex } from "../../lib/crypto";

/** A Z instant is absolute. An explicit local wall time must also exist in the
 * supplied IANA zone with that offset, including either side of a DST fold. */
function utc(input: string, zone: string) {
  const value = new Date(input);
  if (!Number.isFinite(value.getTime()) || /\.\d{4,}/u.test(input)) throw new Error("Invalid instant");
  if (!input.endsWith("Z")) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(value);
    const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const wall = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
    if (!input.startsWith(wall)) throw new Error("Ambiguous meeting instant");
  }
  return value.toISOString();
}
export function normalizedOccurrence(binding: MeetingCalendarChoice, input: unknown) {
  const { serverId, account, version, calendarId } = MeetingCalendarChoice.parse(binding);
  const event = MeetingCalendarEvent.parse(input);
  if (event.calendarId !== calendarId) throw new Error("Unexpected calendar");
  const zone = "zone" in event ? event.zone : null;
  const startsAt = "startsAt" in event ? utc(event.startsAt, event.zone) : null;
  const originalStart = "originalStart" in event ? utc(event.originalStart, event.zone) : null;
  if ("endsAt" in event && event.endsAt) utc(event.endsAt, event.zone);
  const instanceKey = sha256Hex(
    canonicalJson([serverId, account, version, calendarId, event.id, originalStart]),
  );
  const revision = sha256Hex(canonicalJson([instanceKey, event]));
  const before = (minutes: number) =>
    startsAt && !event.cancelled ? new Date(Date.parse(startsAt) - minutes * 60000).toISOString() : null;
  return {
    instanceKey,
    revision,
    startsAt,
    zone,
    prepareAt: before(15),
    notifyAt: before(10),
    cancelled: event.cancelled,
  };
}

/** Do not keep a projection past an explicit end. Date-only events have
 * no timed reminder and use the end of their calendar date for retention. */
export function briefDeadline(event: MeetingCalendarEvent) {
  if ("date" in event) return Date.parse(event.date + "T00:00:00Z") + 86_400_000;
  return event.endsAt ? Date.parse(event.endsAt) : Date.parse(event.startsAt) + 86_400_000;
}
