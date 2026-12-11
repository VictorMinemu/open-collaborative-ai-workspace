"use client";

import { X } from "lucide-react";
import { calendarDayLabel } from "@/components/agent/time";
import { Button } from "@/components/ui/button";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import type { ScheduleValue } from "@/lib/automation-queries";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY = 86_400_000;

export const ENDS_BEFORE_FIRST_RUN = "Pick a day after the first run.";

/**
 * An end date before the first run's day (both local `YYYY-MM-DD` in the schedule's zone) can never run (D-14; the
 * contracts' `ends_before_first_run`). The end day itself is inclusive. Null when unset or fine; the API decides again.
 */
export function endsOnError(endsOn: string, firstRunDay: string | null): string | null {
  if (!endsOn || !firstRunDay) return null;
  return endsOn < firstRunDay ? ENDS_BEFORE_FIRST_RUN : null;
}

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * The last day on or before `endsOn` the schedule's preset runs on, for "Last run on {date}." (UI-SPEC § 8.2): weekly
 * and weekdays step back to a chosen weekday, monthly to its day (or the last day of a month); daily and the hourly
 * presets run on the end day itself. Null for Custom, or an end date that is not a date.
 */
export function lastRunDay(schedule: ScheduleValue, endsOn: string): string | null {
  const m = DATE_RE.exec(endsOn);
  if (!m) return null;
  const end = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const back = (ok: (d: Date) => boolean, limit: number): string | null => {
    for (let i = 0; i <= limit; i++) {
      const d = new Date(end - i * DAY);
      if (ok(d)) return iso(d.getTime());
    }
    return null;
  };
  switch (schedule.preset) {
    case "every_minutes":
    case "hourly":
    case "daily":
      return endsOn;
    case "weekdays":
      return back((d) => d.getUTCDay() >= 1 && d.getUTCDay() <= 5, 6);
    case "weekly": {
      const days = new Set(schedule.days.map((x) => x % 7));
      return days.size === 0 ? null : back((d) => days.has(d.getUTCDay()), 6);
    }
    case "monthly": {
      if (schedule.monthDay === "L") {
        return back((d) => new Date(d.getTime() + DAY).getUTCDate() === 1, 31);
      }
      const day = Number(schedule.monthDay);
      return back((d) => d.getUTCDate() === day, 31);
    }
    case "custom":
      return null;
  }
}

/**
 * Ends on (07.24 D-14, UI-SPEC § 8.2), under Repeats: an optional, inclusive local day in the schedule's zone with Clear,
 * its hint, and the day the last run falls on when the preset tells it.
 */
export function EndsOnField({
  value,
  onChange,
  error,
  disabled,
  lastRun,
  now = new Date(),
}: {
  value: string;
  onChange: (next: string) => void;
  error?: string | undefined;
  disabled?: boolean | undefined;
  /** `lastRunDay` of the schedule, or null when it cannot be told (Custom) or no end date is set. */
  lastRun: string | null;
  now?: Date | undefined;
}) {
  const id = "automation-ends-on";
  const hint = "The last run is on or before this day.";
  return (
    <div className="grid gap-2" data-testid="ends-on">
      <FormField id={id} label="Ends on (optional)" error={error} hint={hint}>
        <div className="flex items-center gap-2">
          <Input
            id={id}
            type="date"
            data-testid="ends-on-input"
            value={value}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            aria-invalid={!!error}
            aria-describedby={describedBy(id, error, hint)}
            className="w-full sm:w-44 max-md:h-11"
          />
          {value && !disabled ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="ends-on-clear"
              onClick={() => onChange("")}
              className="text-muted-foreground max-md:h-11"
            >
              <X aria-hidden />
              Clear
            </Button>
          ) : null}
        </div>
      </FormField>
      {value && lastRun && !error ? (
        <p className="text-muted-foreground text-xs" data-testid="ends-on-last">
          Last run on {calendarDayLabel(lastRun, now.getUTCFullYear())}.
        </p>
      ) : null}
    </div>
  );
}
