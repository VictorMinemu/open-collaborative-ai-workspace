import { assertIsoDate } from "@ocw/contracts";
import { CronExpressionParser } from "cron-parser";

/**
 * Phase 07.20 (D-22, PD-03, PD-10; ADR-0055): a person's time zone and the conversions between instants and
 * person-local dates and wall times. Days are local calendar days in the person's zone (their own `time_zone`, else the
 * organization's HR zone). Everything goes through `Intl` with an explicit zone, never the machine's `TZ`.
 *
 * PD-10 DST rule (the one automations and the HR calc schedule pin): a wall time inside a spring-forward gap is moved
 * one hour later; one inside a fall-back overlap takes its first occurrence. `localTimeToInstant` gets that from
 * cron-parser, so the three places that turn a local time into an instant agree.
 */

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** D-22: the person's own zone when set, else the organization's HR zone. */
export function personZone(person: { timeZone: string | null }, settings: { timeZone: string }): string {
  return person.timeZone ?? settings.timeZone;
}

function parts(at: Date | string, tz: string): Record<string, string> {
  const instant = typeof at === "string" ? new Date(at) : at;
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant)) {
    out[p.type] = p.value;
  }
  return out;
}

/** The local calendar date (`YYYY-MM-DD`) of an instant in `tz`. */
export function localDateOf(at: Date | string, tz: string): string {
  const p = parts(at, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/** The local wall time (`HH:MM`, 24-hour) of an instant in `tz`. */
export function localTimeOf(at: Date | string, tz: string): string {
  const p = parts(at, tz);
  return `${p.hour}:${p.minute}`;
}

/** Today's local date and the current wall time in `tz`. */
export function localNow(tz: string, now: Date = new Date()): { date: string; time: string } {
  return { date: localDateOf(now, tz), time: localTimeOf(now, tz) };
}

/**
 * PD-10: the instant of the wall time `time` on the local `date` in `tz` (ISO, milliseconds). cron-parser finds the
 * first matching minute after a start 26 hours before the date's UTC midnight (earlier than that local midnight in
 * every zone, UTC−12 … UTC+14), which applies the DST rule above. Throws on a malformed date or time, or when the
 * match is not on `date` (never expected; a guard against a zone database surprise).
 */
export function localTimeToInstant(date: string, time: string, tz: string): string {
  assertIsoDate(date);
  const t = TIME.exec(time);
  if (!t) throw new RangeError("invalid_time");
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const start = new Date(Date.UTC(y, m - 1, d) - 26 * 3_600_000);
  const next = CronExpressionParser.parse(`${Number(t[2])} ${Number(t[1])} ${d} ${m} *`, {
    tz,
    currentDate: start,
    strict: false,
  })
    .next()
    .toDate();
  if (localDateOf(next, tz) !== date) throw new RangeError("local_time_not_on_date");
  return next.toISOString();
}
