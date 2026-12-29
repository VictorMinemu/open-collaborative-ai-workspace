"use client";

import { isKnownTimeZone, ONCE_MAX_DAYS, ONCE_MIN_LEAD_MINUTES, onceInstant } from "@ocw/contracts";
import { calendarDayLabel, inPersonZone, localDateOf } from "@/components/agent/time";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { wallTimeText } from "@/lib/clock";
import { TimeZoneField } from "./schedule-builder";

/** Run once (07.24 D-13, UI-SPEC § 8.2): a local date and time in an IANA zone, as the person typed them. */
export interface OnceValue {
  /** `YYYY-MM-DD` (the native date input's value), "" while empty. */
  date: string;
  /** `HH:mm`, 24-hour, "" while empty. */
  time: string;
  timeZone: string;
}

export type OnceErrors = Partial<Record<"date" | "time" | "timeZone", string>>;

const MINUTE = 60_000;
const DAY = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const DEFAULT_TIME = "09:00";
const TOUCH = "max-md:h-11";

export const ONCE_TOO_SOON = `Pick a time at least ${ONCE_MIN_LEAD_MINUTES} minutes from now.`;
export const ONCE_TOO_FAR = "Pick a date within a year.";

/** A new Once: tomorrow at 09:00 in the person's zone (UI-SPEC § 8.2 defaults). */
export function defaultOnce(timeZone: string, now: Date = new Date()): OnceValue {
  const today = inPersonZone(now, timeZone);
  const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  return { date: tomorrow.toISOString().slice(0, 10), time: DEFAULT_TIME, timeZone };
}

/** A stored once's `runAt` (`YYYY-MM-DDTHH:mm`) as the form's value. */
export function onceValueOf(runAt: string, timeZone: string): OnceValue {
  return { date: runAt.slice(0, 10), time: runAt.slice(11, 16), timeZone };
}

/** The local wall time the API stores (`OnceSchedule.runAt`). */
export function onceRunAt(v: Pick<OnceValue, "date" | "time">): string {
  return `${v.date}T${v.time}`;
}

/**
 * The time limits of a once in its own zone (the contracts' `scheduleTimeCheck` rule, worded): at least
 * `ONCE_MIN_LEAD_MINUTES` ahead of `now` and at most `ONCE_MAX_DAYS` days. Null when it fits or the fields are not yet
 * a real date, time and zone (those are `onceErrors`' job). The API checks the same again at save.
 */
export function onceError(date: string, time: string, timeZone: string, now: Date): string | null {
  if (!DATE_RE.test(date) || !TIME_RE.test(time) || !isKnownTimeZone(timeZone)) return null;
  let at: Date;
  try {
    at = onceInstant(onceRunAt({ date, time }), timeZone);
  } catch {
    return null;
  }
  const lead = at.getTime() - now.getTime();
  if (lead < ONCE_MIN_LEAD_MINUTES * MINUTE) return ONCE_TOO_SOON;
  if (lead > ONCE_MAX_DAYS * DAY) return ONCE_TOO_FAR;
  return null;
}

/** Every problem of a Once under its own field: a missing date or time, an unknown zone, then the time limits. */
export function onceErrors(v: OnceValue, now: Date): OnceErrors {
  const e: OnceErrors = {};
  if (!DATE_RE.test(v.date)) e.date = "Pick a date";
  if (!TIME_RE.test(v.time)) e.time = "Enter a time";
  if (!isKnownTimeZone(v.timeZone)) e.timeZone = "Pick a time zone from the list";
  if (Object.keys(e).length > 0) return e;
  const limit = onceError(v.date, v.time, v.timeZone, now);
  if (limit === ONCE_TOO_FAR) return { date: limit };
  if (limit) return { time: limit };
  return {};
}

/** "Runs once on Tue 16 Dec at 09:00." (a reminder: "Reminds you once on …"); null until the date and time are set. */
export function oncePreview(v: OnceValue, opts: { reminder?: boolean; now?: Date } = {}): string | null {
  if (!DATE_RE.test(v.date) || !TIME_RE.test(v.time)) return null;
  const year = isKnownTimeZone(v.timeZone)
    ? Number(localDateOf(opts.now ?? new Date(), v.timeZone).slice(0, 4))
    : undefined;
  const when = `${calendarDayLabel(v.date, year)} at ${wallTimeText(v.time)}`;
  return opts.reminder ? `Reminds you once on ${when}.` : `Runs once on ${when}.`;
}

/**
 * Once (07.24 D-13, UI-SPEC § 8.2): Date and Time (native inputs, 16 px below 1024), the existing Time zone field
 * (default the person's zone, with its "It's … there now." hint) and the sentence of when it runs. The wall time is the
 * zone's, so the sentence needs no conversion.
 */
export function OnceFields({
  value,
  onChange,
  errors,
  disabled,
  reminder = false,
  now,
}: {
  value: OnceValue;
  onChange: (next: OnceValue) => void;
  errors: OnceErrors;
  disabled?: boolean | undefined;
  reminder?: boolean | undefined;
  /** Tests fix the clock; the sentence only reads the year from it. */
  now?: Date | undefined;
}) {
  const set = (patch: Partial<OnceValue>) => onChange({ ...value, ...patch });
  const id = (k: string) => `automation-once-${k}`;
  const preview = oncePreview(value, { reminder, ...(now ? { now } : {}) });
  return (
    <div className="grid gap-4" data-testid="once-fields">
      <div className="grid items-start gap-4 sm:grid-cols-[10rem_8rem]">
        <FormField id={id("date")} label="Date" error={errors.date}>
          <Input
            id={id("date")}
            type="date"
            data-testid="once-date"
            value={value.date}
            disabled={disabled}
            onChange={(e) => set({ date: e.target.value })}
            aria-invalid={!!errors.date}
            aria-describedby={describedBy(id("date"), errors.date)}
            className={TOUCH}
          />
        </FormField>
        <FormField id={id("time")} label="Time" error={errors.time}>
          <Input
            id={id("time")}
            type="time"
            data-testid="once-time"
            value={value.time}
            disabled={disabled}
            onChange={(e) => set({ time: e.target.value })}
            aria-invalid={!!errors.time}
            aria-describedby={describedBy(id("time"), errors.time)}
            className={TOUCH}
          />
        </FormField>
      </div>
      <TimeZoneField
        id={id("zone")}
        testId="once-zone"
        value={value.timeZone}
        onChange={(timeZone) => set({ timeZone })}
        error={errors.timeZone}
        disabled={disabled}
      />
      {preview ? (
        <p data-testid="once-preview" className="text-[13px]" aria-live="polite">
          {preview}
        </p>
      ) : null}
    </div>
  );
}
