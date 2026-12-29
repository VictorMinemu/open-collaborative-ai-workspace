import { type AutomationSchedule, isCronSchedule, isKnownTimeZone, onceInstant } from "@ocw/contracts";
import { cronText, wallTimeText } from "@/lib/clock";

/**
 * Time in the person's zone (07.24 D-07, D-18; UI-SPEC § 6.2, § 6.3, § 10.3). Snoozes, reminders and the notice list
 * follow the person's IANA zone (`me.timeZone`), never the browser's or the machine's: someone travelling still gets
 * "Tomorrow 9:00" at home. Every conversion names the zone explicitly through `Intl.DateTimeFormat`; no dependency.
 */

/** A wall clock in some zone. `month` is 1–12; `weekday` is 0 (Sunday) – 6 (Saturday), like `Date#getDay`. */
export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

/** A local wall time to resolve in a zone (`month` 1–12). */
export type WallTime = Pick<ZonedParts, "year" | "month" | "day" | "hour" | "minute">;

export type SnoozePresetKey = "1h" | "tomorrow" | "monday";

/** One snooze preset (UI-SPEC § 6.3): its key (the menu's label and testid) and the instant it returns. */
export interface SnoozePreset {
  key: SnoozePresetKey;
  at: Date;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const PRESET_HOUR = 9;
const MONDAY = 1;

/** The zone as given, or UTC when this browser does not know it (a render never throws on a newer zone name). */
const zoneOf = (timeZone: string) => (isKnownTimeZone(timeZone) ? timeZone : "UTC");

const formatters = new Map<string, Intl.DateTimeFormat>();

/** One cached formatter per zone and shape (building an `Intl.DateTimeFormat` is the expensive part). */
function formatter(
  timeZone: string,
  shape: "parts" | "weekday" | "dayMonth" | "dayMonthYear",
): Intl.DateTimeFormat {
  const key = `${shape}|${timeZone}`;
  let f = formatters.get(key);
  if (!f) {
    const options: Intl.DateTimeFormatOptions =
      shape === "parts"
        ? {
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric",
            second: "numeric",
            hourCycle: "h23",
          }
        : shape === "weekday"
          ? { weekday: "short" }
          : shape === "dayMonth"
            ? { day: "numeric", month: "short" }
            : { day: "numeric", month: "short", year: "numeric" };
    f = new Intl.DateTimeFormat("en-GB", { ...options, timeZone });
    formatters.set(key, f);
  }
  return f;
}

/** The wall clock at `instant` in `timeZone`, with seconds (the offset maths needs them for old local mean times). */
function wallClock(instant: Date, timeZone: string): ZonedParts & { second: number } {
  const values: Record<string, number> = {};
  for (const part of formatter(timeZone, "parts").formatToParts(instant)) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  const year = values.year ?? 1970;
  const month = values.month ?? 1;
  const day = values.day ?? 1;
  return {
    year,
    month,
    day,
    // Engines that predate `hourCycle` say "24" for midnight.
    hour: (values.hour ?? 0) % 24,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/** `instant`'s wall clock and weekday in the person's zone. */
export function inPersonZone(instant: Date, timeZone: string): ZonedParts {
  const { second: _second, ...parts } = wallClock(instant, zoneOf(timeZone));
  return parts;
}

/** The zone's offset from UTC at `instant`, in ms (positive east of Greenwich). */
function offsetAt(instant: number, timeZone: string): number {
  const w = wallClock(new Date(instant), timeZone);
  const wallAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return wallAsUtc - (instant - (((instant % 1000) + 1000) % 1000));
}

const sameWall = (a: WallTime, b: WallTime) =>
  a.year === b.year && a.month === b.month && a.day === b.day && a.hour === b.hour && a.minute === b.minute;

/**
 * The instant a local wall time names in `timeZone`, DST-safe (the contracts' `onceInstant` rule): the offsets in
 * force a day either side give the candidates; an ambiguous time (clocks going back) takes the earlier instant, and a
 * skipped one (clocks going forward) moves forward to the first valid minute, the moment the clocks change.
 */
export function zonedInstant(wall: WallTime, timeZone: string): Date {
  const zone = zoneOf(timeZone);
  const wallAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const before = offsetAt(wallAsUtc - DAY, zone);
  const after = offsetAt(wallAsUtc + DAY, zone);
  const valid = [wallAsUtc - before, wallAsUtc - after].filter((t) =>
    sameWall(wallClock(new Date(t), zone), wall),
  );
  if (valid.length > 0) return new Date(Math.min(...valid));
  // A gap: `lo` still runs on the old offset, `hi` already on the new one. Find the first minute of the new one.
  let lo = wallAsUtc - Math.max(before, after);
  let hi = wallAsUtc - Math.min(before, after);
  const oldOffset = offsetAt(lo, zone);
  while (hi - lo > MINUTE) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE;
    if (offsetAt(mid, zone) === oldOffset) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}

/** The city a zone names (UI-SPEC § 10.3): its last IANA segment, underscores as spaces. */
export function zoneCity(timeZone: string): string {
  const last = timeZone.split("/").pop() ?? timeZone;
  return last.replaceAll("_", " ");
}

/** The calendar date `days` after a zoned date (pure calendar maths, no zone involved). */
function addDays(date: Pick<ZonedParts, "year" | "month" | "day">, days: number) {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
  };
}

/**
 * The snooze menu's presets (UI-SPEC § 6.3) in the person's zone: 1 hour (now + 60 min, rounded down to the minute),
 * Tomorrow 9:00 (the next local date) and Next Monday 9:00 (the first Monday after tomorrow's date, so on a Sunday it
 * is not the same day as Tomorrow and on a Monday it is a week later). 9:00 stays 9:00 local across a DST change.
 */
export function snoozePresets(now: Date, timeZone: string): SnoozePreset[] {
  const zone = zoneOf(timeZone);
  const today = inPersonZone(now, zone);
  const tomorrow = addDays(today, 1);
  const untilMonday = (MONDAY - tomorrow.weekday + 7) % 7 || 7;
  const monday = addDays(tomorrow, untilMonday);
  const nine = { hour: PRESET_HOUR, minute: 0 };
  return [
    { key: "1h", at: new Date(Math.floor((now.getTime() + 60 * MINUTE) / MINUTE) * MINUTE) },
    { key: "tomorrow", at: zonedInstant({ ...tomorrow, ...nine }, zone) },
    { key: "monday", at: zonedInstant({ ...monday, ...nine }, zone) },
  ];
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local calendar days from `a`'s date to `b`'s date (positive when `b` is later). */
const daysBetween = (a: WallTime, b: WallTime) =>
  Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY);

/**
 * A notice's time (UI-SPEC § 6.2, the 07.23 `rowTime` rules in the person's zone): today the time of day ("10:42"),
 * the day before "Yesterday", the seven days before that the weekday ("Mon"), otherwise "12 Nov" this year and
 * "12 Nov 2025" another year. A later day (a snooze's return) reads as its date. When the browser runs in another zone,
 * a time of day says whose clock it is: "10:42 (Madrid)".
 */
export function noticeTime(
  instant: Date,
  { timeZone, now, browserZone }: { timeZone: string; now: Date; browserZone?: string },
): string {
  const zone = zoneOf(timeZone);
  const at = inPersonZone(instant, zone);
  const today = inPersonZone(now, zone);
  const daysAgo = daysBetween(at, today);
  if (daysAgo === 0) {
    const time = wallTimeText(`${pad(at.hour)}:${pad(at.minute)}`);
    return browserZone !== undefined && browserZone !== zone ? `${time} (${zoneCity(zone)})` : time;
  }
  if (daysAgo === 1) return "Yesterday";
  if (daysAgo > 1 && daysAgo <= 7) return formatter(zone, "weekday").format(instant);
  return formatter(zone, at.year === today.year ? "dayMonth" : "dayMonthYear").format(instant);
}

/**
 * When a snooze ends, in the person's zone: today "11:42"; another day its date and time ("11 Dec, 09:00"), so the
 * hour it comes back is never hidden.
 */
export function untilText(
  instant: Date,
  opts: { timeZone: string; now: Date; browserZone?: string },
): string {
  const day = noticeTime(instant, opts);
  const at = inPersonZone(instant, opts.timeZone);
  const today = inPersonZone(opts.now, opts.timeZone);
  if (at.year === today.year && at.month === today.month && at.day === today.day) return day;
  return `${day}, ${wallTimeText(`${pad(at.hour)}:${pad(at.minute)}`)}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A local calendar date (`YYYY-MM-DD`) in words (UI-SPEC § 7.3, § 8.2): "Tue 16 Dec", with the year when it is not
 * `currentYear` ("Tue 3 Feb 2026"). The date is already local to some zone, so no zone is involved. Anything that is not
 * a `YYYY-MM-DD` comes back as given.
 */
export function calendarDayLabel(date: string, currentYear?: number): string {
  const m = LOCAL_DATE_RE.exec(date);
  if (!m) return date;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const label = `${WEEKDAYS[weekday]} ${day} ${MONTHS[month - 1] ?? ""}`;
  return currentYear === undefined || currentYear === year ? label : `${label} ${year}`;
}

/** The local calendar date (`YYYY-MM-DD`) of `instant` in `timeZone`. */
export function localDateOf(instant: Date, timeZone: string): string {
  const p = inPersonZone(instant, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** "31 Dec" for a local date (`YYYY-MM-DD`), with the year when it is not `currentYear` ("30 Jan 2026"). */
function dayMonthLabel(date: string, currentYear: number): string {
  const m = LOCAL_DATE_RE.exec(date);
  if (!m) return date;
  const label = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? ""}`;
  return Number(m[1]) === currentYear ? label : `${label} ${m[1]}`;
}

/** What `scheduleSummary` needs besides the schedule: the person's zone and clock, and the names a board date holds ids of. */
export interface ScheduleSummaryOptions {
  /** The person's IANA zone (`me.timeZone`, D-18). */
  personZone: string;
  now: Date;
  /** The browser's zone: a time of day adds " ({city})" when it differs (UI-SPEC § 10.3). */
  browserZone?: string | undefined;
  /** A board date's field label and board name (the schedule holds the field key and the target the board id). */
  fieldLabel?: string | undefined;
  boardName?: string | undefined;
}

/**
 * A schedule in words (07.24 D-13, D-14, D-17, D-18; UI-SPEC § 7.3, § 8.5), shared by the automations list, the
 * Scheduled page and the editor: a once reads "Once on Tue 16 Dec, 09:00" in the person's zone (whatever zone it was set
 * in); a repeating schedule is the contracts' cron sentence (`cronText`, the run card's words) plus " · until 31 Dec"
 * with an end day; a board date reads "5 days before «Inspection date» · Inspections" ("1 day before", "On «…»" at 0),
 * plus its end day. Dates carry the year only when it is not this year in the person's zone.
 */
export function scheduleSummary(schedule: AutomationSchedule, opts: ScheduleSummaryOptions): string {
  const zone = zoneOf(opts.personZone);
  const year = inPersonZone(opts.now, zone).year;
  const until = (endsOn: string | undefined) => (endsOn ? ` · until ${dayMonthLabel(endsOn, year)}` : "");
  if (schedule.kind === "once") {
    let at: Date;
    try {
      at = onceInstant(schedule.runAt, schedule.timeZone);
    } catch {
      return `Once on ${schedule.runAt.replace("T", ", ")}`;
    }
    const day = localDateOf(at, zone);
    const p = inPersonZone(at, zone);
    const city = opts.browserZone !== undefined && opts.browserZone !== zone ? ` (${zoneCity(zone)})` : "";
    return `Once on ${calendarDayLabel(day, year)}, ${wallTimeText(`${pad(p.hour)}:${pad(p.minute)}`)}${city}`;
  }
  if (isCronSchedule(schedule)) return `${cronText(schedule.cron)}${until(schedule.endsOn)}`;
  const field = `«${opts.fieldLabel ?? schedule.fieldKey}»`;
  const n = schedule.offsetDays;
  const when = n === 0 ? `On ${field}` : `${n} ${n === 1 ? "day" : "days"} before ${field}`;
  return `${when}${opts.boardName ? ` · ${opts.boardName}` : ""}${until(schedule.endsOn)}`;
}
