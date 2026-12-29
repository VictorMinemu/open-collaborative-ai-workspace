"use client";

import { type AutomationWatch, type ResolvedAppearance, scheduleSummary, watchWords } from "@ocw/contracts";
import { pageValue } from "./page-value";

/**
 * Every time of day the web paints goes through here (ADR-0163), so one choice, 12-hour or 24-hour, reaches all of
 * them. With `auto` each place keeps the clock it always had: the options it passes are used as they are.
 * `clock.test.ts` refuses a time formatted anywhere else.
 */

export type Clock = ResolvedAppearance["clock"];
type Locale = Intl.LocalesArgument;
type Options = Intl.DateTimeFormatOptions;

const page = pageValue<Clock>("auto");
export const setClock = page.set;
export const currentClock = page.get;
/** Paints again when the clock changes. For what stays on screen while the person is in Settings. */
export const useClock = page.use;

function chosen(options: Options): Options {
  if (currentClock() === "auto") return options;
  const { hour12: _hour12, hourCycle: _hourCycle, ...rest } = options;
  return currentClock() === "h24"
    ? { ...rest, ...(rest.hour ? { hour: "2-digit" } : {}), hourCycle: "h23" }
    : { ...rest, ...(rest.hour ? { hour: "numeric" } : {}), hourCycle: "h12" };
}

export interface ClockFormat {
  format(at: Date | number): string;
}

/** `new Intl.DateTimeFormat(locale, options)` for options with a time of day, in the person's clock. */
export function clockFormat(locale: Locale, options: Options): ClockFormat {
  const built = new Map<Clock, Intl.DateTimeFormat>();
  return {
    format(at) {
      let f = built.get(currentClock());
      if (!f) {
        f = new Intl.DateTimeFormat(locale, chosen(options));
        built.set(currentClock(), f);
      }
      return f.format(at);
    },
  };
}

/** `at.toLocaleString(locale, options)` in the person's clock: a date and a time. */
export const dateTimeText = (at: Date, locale?: Locale, options: Options = {}): string =>
  at.toLocaleString(locale, chosen(options));

/** `at.toLocaleTimeString(locale, options)` in the person's clock: a time of day. */
export const timeText = (at: Date, locale?: Locale, options: Options = {}): string =>
  at.toLocaleTimeString(locale, chosen(options));

/** A wall time already in 24-hour digits ("9:05", "18:40"): as it is, or "6:40 PM" for who chose 12 hours. */
export function wallTimeText(time: string): string {
  const m = currentClock() === "auto" ? null : /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m) return time;
  const hour = Number(m[1]);
  return currentClock() === "h24"
    ? `${String(hour).padStart(2, "0")}:${m[2]}`
    : `${hour % 12 || 12}:${m[2]} ${hour < 12 ? "AM" : "PM"}`;
}

/** The contracts' words for a cron ("Weekdays at 9:00 AM"), in the person's clock. */
export const cronText = (cron: string): string =>
  currentClock() === "h24" ? scheduleSummary(cron, time24) : scheduleSummary(cron);

/** The contracts' words for a watch's settings ("summary at 8:30 AM"), in the person's clock. */
export const watchText = (watch: AutomationWatch): string =>
  currentClock() === "h24" ? watchWords(watch, time24) : watchWords(watch);

const time24 = (hour: number, minute: number): string =>
  wallTimeText(`${hour}:${String(minute).padStart(2, "0")}`);
