/**
 * Phase 07.19 (D-20, D-23, ADR-0054): pure calendar helpers over `YYYY-MM-DD` dates and `YYYY-MM` periods in the
 * organization's calendar. Integer arithmetic on year/month/day only: no clock, no time zone, no `Date` object. Month
 * arithmetic always starts from the anchor and clamps to the target month's last day (research pitfall "month add
 * clamping": 31 Aug + 6 months is 28 Feb, and stepping again from 28 Feb would drift).
 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PERIOD_RE = /^(\d{4})-(\d{2})$/;

interface Ymd {
  y: number;
  m: number;
  d: number;
}

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function monthLength(y: number, m: number): number {
  if (m === 2) return isLeapYear(y) ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}

function pad(value: number, width: number): string {
  return value.toString().padStart(width, "0");
}

function format(y: number, m: number, d: number): string {
  if (y < 0 || y > 9999) throw new RangeError("invalid_date");
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
}

function parseDate(date: string): Ymd {
  const match = DATE_RE.exec(date);
  if (!match) throw new RangeError("invalid_date");
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > monthLength(y, m)) throw new RangeError("invalid_date");
  return { y, m, d };
}

function parsePeriod(period: string): { y: number; m: number } {
  const match = PERIOD_RE.exec(period);
  if (!match) throw new RangeError("invalid_period");
  const y = Number(match[1]);
  const m = Number(match[2]);
  if (m < 1 || m > 12) throw new RangeError("invalid_period");
  return { y, m };
}

/** Throws `RangeError("invalid_date")` unless `date` is a real calendar date. */
export function assertIsoDate(date: string): void {
  parseDate(date);
}

/** Calendar days in a `YYYY-MM` period (`"2028-02"` → 29). */
export function daysInMonth(period: string): number {
  const { y, m } = parsePeriod(period);
  return monthLength(y, m);
}

/** The period of a date (`"2026-12-24"` → `"2026-12"`). */
export function periodOf(date: string): string {
  const { y, m } = parseDate(date);
  return `${pad(y, 4)}-${pad(m, 2)}`;
}

/** First and last date of a period. */
export function periodBounds(period: string): { first: string; last: string } {
  const { y, m } = parsePeriod(period);
  return { first: format(y, m, 1), last: format(y, m, monthLength(y, m)) };
}

/** Every date of a period, in order. */
export function periodDays(period: string): string[] {
  const { y, m } = parsePeriod(period);
  const out: string[] = [];
  for (let d = 1; d <= monthLength(y, m); d += 1) out.push(format(y, m, d));
  return out;
}

/** `date` plus `months` (may be negative), clamped to the last day of the target month. */
export function addMonthsClamped(date: string, months: number): string {
  if (!Number.isSafeInteger(months)) throw new RangeError("invalid_months");
  const { y, m, d } = parseDate(date);
  const index = y * 12 + (m - 1) + months;
  const ty = Math.floor(index / 12);
  const tm = index - ty * 12 + 1;
  return format(ty, tm, Math.min(d, monthLength(ty, tm)));
}

/** `date` plus `days` (may be negative). */
export function addDays(date: string, days: number): string {
  if (!Number.isSafeInteger(days)) throw new RangeError("invalid_days");
  let { y, m, d } = parseDate(date);
  let left = days;
  while (left > 0) {
    const room = monthLength(y, m) - d;
    if (left <= room) {
      d += left;
      left = 0;
    } else {
      left -= room + 1;
      d = 1;
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
  }
  while (left < 0) {
    if (-left < d) {
      d += left;
      left = 0;
    } else {
      left += d;
      m -= 1;
      if (m < 1) {
        m = 12;
        y -= 1;
      }
      d = monthLength(y, m);
    }
  }
  return format(y, m, d);
}

/** Whole calendar months from `from`'s month to `to`'s month (days ignored). */
export function monthsBetween(from: string, to: string): number {
  const a = parseDate(from);
  const b = parseDate(to);
  return b.y * 12 + b.m - (a.y * 12 + a.m);
}
