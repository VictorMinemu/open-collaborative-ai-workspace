"use client";

import {
  formatMinutes,
  type HrClockAction,
  type HrClockStatus,
  type HrClockView,
  type MeResponse,
} from "@ocw/contracts";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { useModule } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { errorMessage } from "@/lib/api";
import { useClockTap, useHrClock, useHrClockLive } from "@/lib/hr-clock-queries";
import { cn } from "@/lib/utils";

/**
 * 07.20-04 (D-02, D-20, PD-25, PD-26, PD-30): the clock above the user name. Old-school friendly: the state in words
 * and colour (green Working, amber On break, grey Not working), one big state-aware primary button (Clock in → Pause →
 * Resume) and a red Clock out, every action labelled. The server's view is the only truth; the timer is a display-only
 * tick added to the server's totals, never reported back. Anyone without an available clock sees nothing at all.
 */

export type ClockPlacement = "rail" | "collapsed" | "sheet";
type Available = Extract<HrClockView, { available: true }>;

export interface ClockControlViewProps {
  view: HrClockView;
  placement: ClockPlacement;
  pending: boolean;
  /** Seconds since the view was fetched (display only). */
  elapsedSeconds: number;
  /** The zone the times are shown in (the device's). */
  timeZone?: string;
  /** The break type chosen in the select (null = the first). */
  breakType: string | null;
  /** The last state change, read once by screen readers. */
  announcement: string;
  onTap: (action: HrClockAction) => void;
  onBreakType: (type: string) => void;
}

const STATUS: Record<HrClockStatus, { label: string; pill: string; dot: string }> = {
  working: {
    label: "Working",
    pill: "bg-emerald-100 text-emerald-900 dark:bg-emerald-500/15 dark:text-emerald-200",
    dot: "bg-emerald-500",
  },
  on_break: {
    label: "On break",
    pill: "bg-amber-100 text-amber-900 dark:bg-amber-500/15 dark:text-amber-200",
    dot: "bg-amber-500",
  },
  off: { label: "Not working", pill: "bg-muted text-muted-foreground", dot: "bg-muted-foreground/60" },
};

const PRIMARY: Record<HrClockStatus, { action: HrClockAction; label: string }> = {
  off: { action: "clock_in", label: "Clock in" },
  working: { action: "break_start", label: "Pause" },
  on_break: { action: "break_end", label: "Resume" },
};

const pad = (n: number) => String(n).padStart(2, "0");

/** `4:12:05`. */
function hms(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** `4:12` (hours and minutes). */
function hm(seconds: number): string {
  const m = Math.max(0, Math.floor(seconds / 60));
  return `${Math.floor(m / 60)}:${pad(m % 60)}`;
}

/** `09:02` of an instant in `timeZone`. */
export function clockTime(at: string, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(new Date(at));
}

/** `Sun 6 Dec` of a calendar date. */
function dayLabel(date: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
}

/** The server's totals plus the display-only tick of the running segment. */
function liveTotals(view: Available, elapsedSeconds: number) {
  const tick = Math.max(0, elapsedSeconds);
  return {
    worked: view.day.workedSeconds + (view.status === "working" ? tick : 0),
    breaks: view.day.breakSeconds + (view.status === "on_break" ? tick : 0),
  };
}

export function ClockControlView(props: ClockControlViewProps) {
  const { view, placement } = props;
  if (!view.available) return null;
  if (placement === "collapsed") return <CollapsedClock {...props} view={view} />;
  return <ClockPanel {...props} view={view} />;
}

function CollapsedClock(props: ClockControlViewProps & { view: Available }) {
  const { view, elapsedSeconds } = props;
  const s = STATUS[view.status];
  const { worked } = liveTotals(view, elapsedSeconds);
  const spoken = view.status === "off" ? s.label : `${s.label}, ${formatMinutes(Math.floor(worked / 60))}`;
  return (
    <Popover>
      <PopoverTrigger
        data-testid="hr-clock-collapsed"
        className="flex w-full flex-col items-center gap-0.5 rounded-lg py-1.5 text-sidebar-foreground outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-[3px] focus-visible:ring-sidebar-ring/40 data-popup-open:bg-sidebar-accent"
      >
        <span className="flex items-center gap-1" aria-hidden>
          <span className={cn("size-2 rounded-full", s.dot)} />
          <span className="font-mono text-[11px] tabular-nums">{hm(worked)}</span>
        </span>
        <span className="sr-only">{spoken}. </span>
        <span className="text-[10px] text-muted-foreground">Clock</span>
      </PopoverTrigger>
      <PopoverContent side="right" align="end" className="w-64 p-3">
        <PopoverTitle className="sr-only">Time clock</PopoverTitle>
        <ClockPanel {...props} placement="rail" />
      </PopoverContent>
    </Popover>
  );
}

function ClockPanel(props: ClockControlViewProps & { view: Available }) {
  const { view, placement, pending, elapsedSeconds, timeZone, onTap, onBreakType, announcement } = props;
  const selectId = useId();
  const s = STATUS[view.status];
  const primary = PRIMARY[view.status];
  const { worked, breaks } = liveTotals(view, elapsedSeconds);
  const big = placement === "sheet";
  const inAt = view.day.firstIn ? clockTime(view.day.firstIn, timeZone) : "--:--";
  const outAt = view.status === "off" && view.day.lastOut ? clockTime(view.day.lastOut, timeZone) : "--:--";
  const chooseType = view.status === "working" && view.breakTypes.length >= 2;
  const breakType = props.breakType ?? view.breakTypes[0] ?? "";

  return (
    <section
      aria-label="Time clock"
      data-testid="hr-clock"
      className={cn(
        "grid gap-2 rounded-lg border border-sidebar-border bg-background/60 p-2.5",
        big && "gap-3 p-3",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium text-xs",
            s.pill,
            big && "text-sm",
          )}
        >
          <span className={cn("size-2 rounded-full", s.dot)} aria-hidden />
          {s.label}
        </span>
        <span
          role="timer"
          aria-label="Worked today"
          className={cn("font-mono font-semibold text-base tabular-nums", big && "text-xl")}
        >
          {hms(worked)}
        </span>
      </div>
      <p className={cn("text-muted-foreground text-xs tabular-nums", big && "text-sm")}>
        {`In ${inAt} · Breaks ${hm(breaks)} · Out ${outAt}`}
      </p>
      {chooseType ? (
        <div className="grid gap-1">
          <label htmlFor={selectId} className="font-medium text-xs">
            Break type
          </label>
          <select
            id={selectId}
            value={breakType}
            disabled={pending}
            onChange={(e) => onBreakType(e.target.value)}
            className={cn(
              "h-9 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25",
              big && "h-11 text-base",
            )}
          >
            {view.breakTypes.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <div className="grid gap-1.5">
        <Button
          data-testid="hr-clock-primary"
          disabled={pending}
          onClick={() => onTap(primary.action)}
          className={cn("w-full text-sm", big ? "h-12 text-base" : "h-10")}
        >
          {primary.label}
        </Button>
        {view.status === "off" ? null : (
          <Button
            data-testid="hr-clock-out"
            variant="destructive"
            disabled={pending}
            onClick={() => onTap("clock_out")}
            className={cn("w-full text-sm", big ? "h-12 text-base" : "h-10")}
          >
            Clock out
          </Button>
        )}
      </div>
      {view.unclosed ? (
        <p className="rounded-md bg-amber-100 px-2 py-1.5 text-amber-950 text-xs dark:bg-amber-500/15 dark:text-amber-100">
          {`You didn't clock out on ${dayLabel(view.unclosed.date)} — `}
          <Link
            href={`/hr/me/time?fix=${view.unclosed.date}`}
            className="font-semibold underline underline-offset-2"
          >
            Fix it
          </Link>
        </p>
      ) : null}
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </section>
  );
}

/** What a screen reader hears after a tap. */
function announce(view: HrClockView, action: HrClockAction, timeZone?: string): string {
  if (!view.available) return "";
  const at = view.since ? clockTime(view.since, timeZone) : "";
  const what: Record<HrClockAction, string> = {
    clock_in: "Clocked in",
    break_start: "Break started",
    break_end: "Back at work",
    clock_out: "Clocked out",
  };
  return at ? `${what[action]} at ${at}` : what[action];
}

/** Ticks once a second while `running`; returns `Date.now()`. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);
  return now;
}

/**
 * The container: renders nothing unless the `hr` module is on and `GET /hr/clock` says the clock is available
 * (PD-26), so nobody without a clock sees any change.
 */
export function ClockControl({ me, placement }: { me: MeResponse; placement: ClockPlacement }) {
  const enabled = useModule("hr") === "on";
  const q = useHrClock(enabled);
  useHrClockLive(enabled ? me.user.id : null);
  const tap = useClockTap();
  const [breakType, setBreakType] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const view = q.data;
  const running = !!view?.available && view.status !== "off";
  const now = useNow(running);

  if (!enabled || !view?.available) return null;
  const elapsedSeconds = Math.floor((now - q.dataUpdatedAt) / 1000);
  const control = (
    <ClockControlView
      view={view}
      placement={placement}
      pending={tap.isPending}
      elapsedSeconds={elapsedSeconds}
      breakType={breakType}
      announcement={announcement}
      onBreakType={setBreakType}
      onTap={(action) =>
        tap.mutate(
          {
            action,
            from: view.status,
            ...(action === "break_start" ? { breakType: breakType ?? view.breakTypes[0] } : {}),
          },
          {
            onSuccess: (next) => setAnnouncement(announce(next, action)),
            onError: (err) => toast.error(errorMessage(err)),
          },
        )
      }
    />
  );
  return placement === "sheet" ? <div className="px-3 pb-2">{control}</div> : control;
}
