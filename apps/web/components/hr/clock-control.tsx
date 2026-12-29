"use client";

import {
  formatMinutes,
  type HrClockAction,
  type HrClockStatus,
  type HrClockView,
  type MeResponse,
} from "@ocw/contracts";
import { History, Pause, Play, Square } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useModule } from "@/components/shell/module-gate";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverClose, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { errorMessage } from "@/lib/api";
import { clockFormat } from "@/lib/clock";
import { useClockTap, useHrClock, useHrClockLive } from "@/lib/hr-clock-queries";
import { cn } from "@/lib/utils";

/** The server owns clock state. The local tick only advances the displayed totals. */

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
  /** The last state change, read once by screen readers. */
  announcement: string;
  onTap: (action: HrClockAction, breakType?: string) => void;
}

const STATUS: Record<HrClockStatus, { label: string; tone: string }> = {
  working: {
    label: "Working",
    tone: "text-emerald-700 dark:text-emerald-400",
  },
  on_break: {
    label: "On break",
    tone: "text-amber-700 dark:text-amber-400",
  },
  off: { label: "Not working", tone: "text-muted-foreground" },
};

/** An open clock face and a punch mark. The adjacent text always carries the state. */
function ClockMark({ status }: { status: HrClockStatus }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      className={cn("size-4 shrink-0", STATUS[status].tone)}
    >
      <path d="M14 3.2A9 9 0 1 0 20.8 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      <path
        d="M12 7.5v5l3 1.7"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="19.2" cy="4.8" r="2.7" fill="currentColor" />
    </svg>
  );
}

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
  return clockFormat("en-GB", {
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
        <ClockMark status={view.status} />
        <span className="text-[11px] font-medium tabular-nums" aria-hidden>
          {hm(worked)}
        </span>
        <span className="sr-only">Clock. {spoken}.</span>
      </PopoverTrigger>
      <PopoverContent side="right" align="end" className="w-64 p-3">
        <PopoverTitle className="sr-only">Time clock</PopoverTitle>
        <ClockPanel {...props} />
      </PopoverContent>
    </Popover>
  );
}

type PanelProps = ClockControlViewProps & { view: Available };

function ClockAction({ view, pending, onTap }: PanelProps) {
  const primary = PRIMARY[view.status];
  const chooseType = view.status === "working" && view.breakTypes.length > 1;
  const Icon = view.status === "working" ? Pause : Play;
  const button = (
    <Button
      variant={view.status === "working" ? "outline" : "secondary"}
      size="sm"
      data-testid="hr-clock-primary"
      disabled={pending}
      onClick={chooseType ? undefined : () => onTap(primary.action)}
      className="gap-1 rounded-lg px-2 text-xs shadow-none max-lg:h-11 has-[>svg]:px-1.5"
    >
      {view.status !== "off" ? <Icon aria-hidden className="size-3.5 fill-current" /> : null}
      {primary.label}
    </Button>
  );
  if (!chooseType) return button;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={button} disabled={pending} />
      <DropdownMenuContent
        side="top"
        align="end"
        className="max-h-[var(--available-height)] w-44 min-w-0 max-w-[var(--available-width)] overflow-y-auto"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>Start a break</DropdownMenuLabel>
          {view.breakTypes.map((type) => (
            <DropdownMenuItem
              key={type}
              disabled={pending}
              className="min-h-9 max-lg:min-h-11 [overflow-wrap:anywhere]"
              onClick={() => onTap("break_start", type)}
            >
              {type}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ClockDetails({ view, elapsedSeconds, timeZone, pending, onTap }: PanelProps) {
  const { firstIn, lastOut } = view.day;
  const { breaks } = liveTotals(view, elapsedSeconds);
  return (
    <div className="grid gap-2">
      <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-[13px] tabular-nums">
        {firstIn ? (
          <>
            <dt className="text-muted-foreground">Clocked in</dt>
            <dd>{clockTime(firstIn, timeZone)}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">Breaks</dt>
        <dd>{hm(breaks)}</dd>
        {view.status === "off" && lastOut ? (
          <>
            <dt className="text-muted-foreground">Clocked out</dt>
            <dd>{clockTime(lastOut, timeZone)}</dd>
          </>
        ) : null}
      </dl>
      {view.status !== "off" ? (
        <PopoverClose
          render={<Button variant="ghost" size="sm" />}
          data-testid="hr-clock-out"
          disabled={pending}
          onClick={() => onTap("clock_out")}
          className="justify-start bg-destructive/5 text-destructive hover:bg-destructive/10 max-lg:h-11"
        >
          <Square aria-hidden className="size-3.5" />
          Clock out
        </PopoverClose>
      ) : null}
    </div>
  );
}

function ClockPanel(props: PanelProps) {
  const { view, placement, elapsedSeconds, announcement } = props;
  const s = STATUS[view.status];
  const { worked } = liveTotals(view, elapsedSeconds);
  const showDetails = view.status !== "off" || !!view.day.firstIn || !!view.day.lastOut;
  const collapsed = placement === "collapsed";
  return (
    <section aria-label="Time clock" data-testid="hr-clock" className="grid gap-1.5">
      <div
        className={cn(
          "flex min-h-12 items-center gap-1",
          !collapsed && "rounded-xl bg-sidebar-accent/60 py-1 pl-2 pr-1",
          !showDetails && "pr-2",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <ClockMark status={view.status} />
            {s.label}
          </div>
          <span
            role="timer"
            aria-label="Worked today"
            className="block font-semibold text-sm tabular-nums leading-5"
          >
            {hms(worked)}
          </span>
        </div>
        <ClockAction {...props} />
        {showDetails && !collapsed ? (
          <Popover>
            <PopoverTrigger
              render={<Button variant="ghost" size="sm" />}
              aria-label={view.status === "off" ? "Time details" : "End shift and view time details"}
              data-testid="hr-clock-details"
              className={cn(
                "min-w-8 gap-0.5 rounded-lg text-xs max-lg:h-11 max-lg:min-w-11 has-[>svg]:px-1",
                view.status === "off"
                  ? "text-muted-foreground hover:text-foreground"
                  : "text-sidebar-foreground hover:bg-destructive/5 hover:text-destructive",
              )}
            >
              {view.status === "off" ? (
                <History aria-hidden />
              ) : (
                <>
                  <Square aria-hidden className="size-2.5 fill-current" />
                  End
                </>
              )}
            </PopoverTrigger>
            <PopoverContent side="top" align="end" className="grid w-52 gap-2 p-3">
              <PopoverTitle className="font-medium text-sm">
                {view.status === "off" ? "Today" : "End shift?"}
              </PopoverTitle>
              <ClockDetails {...props} />
            </PopoverContent>
          </Popover>
        ) : null}
      </div>
      {collapsed && showDetails ? <ClockDetails {...props} /> : null}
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
      announcement={announcement}
      onTap={(action, breakType) =>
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
