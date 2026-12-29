"use client";

import { AutomationWatch, WATCH_LIMITS } from "@ocw/contracts";
import { useId } from "react";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

/** A watch's settings as the form holds them (ADR-0157). A switched-off time keeps its value for switching back. */
export interface WatchValue {
  alertsPerDay: string;
  summary: boolean;
  summaryAt: string;
  quiet: boolean;
  from: string;
  to: string;
}

export function watchValueOf(w: AutomationWatch): WatchValue {
  return {
    alertsPerDay: String(w.alertsPerDay),
    summary: w.summaryAt !== null,
    summaryAt: w.summaryAt ?? "08:00",
    quiet: w.quiet !== null,
    from: w.quiet?.from ?? "21:00",
    to: w.quiet?.to ?? "08:00",
  };
}

/** The settings to save, or the one sentence that says what to fix. */
export function watchOf(v: WatchValue): AutomationWatch | string {
  const raw = v.alertsPerDay.trim();
  if (!/^\d+$/.test(raw) || Number(raw) > WATCH_LIMITS.alertsPerDayMax)
    return `Use a whole number of alerts from 0 to ${WATCH_LIMITS.alertsPerDayMax}`;
  if (raw === "0" && !v.summary) return "Allow at least one alert a day or turn on the summary";
  if (v.quiet && v.from === v.to) return "Quiet hours need a different start and end";
  const watch = AutomationWatch.safeParse({
    alertsPerDay: Number(raw),
    summaryAt: v.summary ? v.summaryAt : null,
    quiet: v.quiet ? { from: v.from, to: v.to } : null,
  });
  return watch.success ? watch.data : "Enter a time";
}

const ROW = "flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2";
const TIME = "w-30 px-2 max-md:h-11";

/** Alerts, the daily summary and quiet hours of a watch: the three things a person tunes by talking too. */
export function WatchFields({
  value,
  onChange,
  error,
  disabled,
}: {
  value: WatchValue;
  onChange: (next: WatchValue) => void;
  error?: string | undefined;
  disabled?: boolean | undefined;
}) {
  const id = useId();
  const set = (patch: Partial<WatchValue>) => onChange({ ...value, ...patch });
  const time = (key: "summaryAt" | "from" | "to", label: string) => (
    <Input
      type="time"
      aria-label={label}
      data-testid={`watch-${key}`}
      value={value[key]}
      disabled={disabled}
      onChange={(e) => set({ [key]: e.target.value })}
      className={TIME}
    />
  );
  const toggle = (key: "summary" | "quiet", label: string) => (
    <Switch
      data-testid={`watch-${key}`}
      aria-label={label}
      checked={value[key]}
      disabled={disabled}
      onCheckedChange={(on) => set({ [key]: on })}
      className="max-md:-mr-3 max-md:box-content max-md:border-[12px] max-md:bg-clip-padding"
    />
  );
  return (
    <div className="grid gap-2" data-testid="watch-fields">
      <div className="divide-y rounded-lg border bg-card">
        <div className={ROW}>
          <label htmlFor={`${id}-alerts`} className="font-medium text-sm">
            Alerts a day, at most
          </label>
          <Input
            id={`${id}-alerts`}
            data-testid="watch-alerts"
            inputMode="numeric"
            value={value.alertsPerDay}
            disabled={disabled}
            onChange={(e) => set({ alertsPerDay: e.target.value })}
            aria-invalid={!!error}
            aria-describedby={error ? `${id}-error` : undefined}
            className={cn("w-20 text-right", "max-md:h-11")}
          />
        </div>
        <div className={ROW}>
          <span className="font-medium text-sm">Daily summary</span>
          <span className="flex items-center gap-3">
            {value.summary ? time("summaryAt", "Summary time") : null}
            {toggle("summary", "Daily summary")}
          </span>
        </div>
        <div className={ROW}>
          <span className="font-medium text-sm">Quiet hours</span>
          <span className="flex flex-wrap items-center gap-3">
            {value.quiet ? (
              <span className="flex items-center gap-1.5">
                {time("from", "Quiet from")}
                <span aria-hidden className="text-muted-foreground">
                  –
                </span>
                {time("to", "Quiet until")}
              </span>
            ) : null}
            {toggle("quiet", "Quiet hours")}
          </span>
        </div>
      </div>
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      ) : null}
      <p className="text-muted-foreground text-xs">
        It only reads. It writes to you when something matters and stays quiet when nothing does.
        {value.summary ? " What can wait goes in the summary." : ""}
      </p>
    </div>
  );
}
