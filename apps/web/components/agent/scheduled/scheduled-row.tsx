"use client";

import { type AutomationModel, isKnownTimeZone, onceInstant, type ScheduledItem } from "@ocw/contracts";
import {
  AlarmClock,
  BellRing,
  CalendarCheck,
  CalendarClock,
  CalendarDays,
  History,
  type LucideIcon,
  MoonStar,
} from "lucide-react";
import { StatusMark } from "@/components/automations/automations-list";
import { Badge } from "@/components/ui/badge";
import { RESULT_TONE, runResult } from "@/lib/automation-queries";
import { wallTimeText, watchText } from "@/lib/clock";
import { cn } from "@/lib/utils";
import { calendarDayLabel, inPersonZone, localDateOf, scheduleSummary, zoneCity } from "../time";
import { ScheduledRowMenu } from "./scheduled-row-menu";

/**
 * One row of the Scheduled page (07.24 D-18, D-20, D-26; UI-SPEC § 7.3): a reminder or a scheduled task of the person
 * on this agent, with its next run in the person's zone (B4: the city when the browser runs elsewhere), why it ended on
 * Done, and its menu. Every value is plain text the API sent; the row decides nothing.
 */

export type ScheduledRowTab = "upcoming" | "done";

/** What a row needs besides its item: the person's zone and clock, and the names the item holds ids of. */
export interface ScheduledRowContext {
  /** The person's IANA zone (`me.timeZone`, D-18). */
  personZone: string;
  /** The browser's zone: times of day add " ({city})" when it differs (UI-SPEC § 10.3). */
  deviceZone: string;
  now: Date;
  /** The catalog label of an item's own model ("GPT-5.2"); its id when the catalog doesn't list it (any more). */
  modelLabel: (model: AutomationModel) => string;
  /** A board date's field label (the schedule holds its key). */
  fieldLabel?: ((item: ScheduledItem) => string | undefined) | undefined;
}

const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
const zoneOf = (zone: string) => (isKnownTimeZone(zone) ? zone : "UTC");
const cityOf = (zone: string, deviceZone: string) => (deviceZone !== zone ? ` (${zoneCity(zone)})` : "");

/** The local calendar day of `at` in `zone` as "Tue 16 Dec" (with the year when it is not `now`'s year). */
function dayLabel(at: Date, zone: string, now: Date): string {
  return calendarDayLabel(localDateOf(at, zone), inPersonZone(now, zone).year);
}

/** "16:00" in `zone`. */
function timeLabel(at: Date, zone: string): string {
  const p = inPersonZone(at, zone);
  return wallTimeText(`${pad(p.hour)}:${pad(p.minute)}`);
}

/**
 * An instant in the person's zone (UI-SPEC § 7.3 When): "Today, 16:00", "Tomorrow, 09:00", otherwise "Tue 16 Dec, 09:00"
 * ("Tue 3 Feb 2026, 09:00" in another year), plus " (Madrid)" when the device runs in another zone (B4).
 */
export function scheduledWhen(
  instant: string | Date,
  personZone: string,
  deviceZone: string,
  now: Date,
): string {
  const zone = zoneOf(personZone);
  const at = typeof instant === "string" ? new Date(instant) : instant;
  const day = inPersonZone(at, zone);
  const today = inPersonZone(now, zone);
  const days = Math.round(
    (Date.UTC(day.year, day.month - 1, day.day) - Date.UTC(today.year, today.month - 1, today.day)) / DAY,
  );
  const date = days === 0 ? "Today" : days === 1 ? "Tomorrow" : dayLabel(at, zone, now);
  return `${date}, ${timeLabel(at, zone)}${cityOf(zone, deviceZone)}`;
}

/**
 * Why a Done item ended (D-26; UI-SPEC § 7.3), dated in the person's zone: "Ran once on {date}", "Ended on {date}" (its
 * end day passed), "Cancelled on {date}", "Missed on {date}: the server wasn't running at {time}." (a once that was due
 * while the server was down: its due day and time). Empty for an item that has not ended.
 */
export function doneReason(
  item: Pick<ScheduledItem, "endedAt" | "endReason" | "schedule">,
  personZone: string,
  opts: { now?: Date; deviceZone?: string } = {},
): string {
  if (!item.endedAt) return "";
  const zone = zoneOf(personZone);
  const now = opts.now ?? new Date();
  const ended = new Date(item.endedAt);
  const on = (at: Date) => dayLabel(at, zone, now);
  switch (item.endReason) {
    case "once":
      return `Ran once on ${on(ended)}`;
    case "cancelled":
      return `Cancelled on ${on(ended)}`;
    case "missed": {
      let due = ended;
      if (item.schedule.kind === "once") {
        try {
          due = onceInstant(item.schedule.runAt, item.schedule.timeZone);
        } catch {
          // An unreadable stored time: the end is the best date there is.
        }
      }
      const city = opts.deviceZone === undefined ? "" : cityOf(zone, opts.deviceZone);
      return `Missed on ${on(due)}: the server wasn't running at ${timeLabel(due, zone)}${city}.`;
    }
    default:
      return `Ended on ${on(ended)}`;
  }
}

/** Reminder or Task (UI-SPEC § 7.3), Watch (ADR-0157) or Review (ADR-0173). */
export const kindWord = (item: Pick<ScheduledItem, "actionKind" | "watch" | "appReview">) =>
  item.actionKind === "reminder" ? "Reminder" : item.watch ? "Watch" : item.appReview ? "Review" : "Task";

/** `data-schedule`: once, repeats (a cron) or board_date. */
export function scheduleKindOf(item: Pick<ScheduledItem, "schedule">): "once" | "repeats" | "board_date" {
  const kind = item.schedule.kind;
  return kind === "once" ? "once" : kind === "board_date" ? "board_date" : "repeats";
}

/** The schedule part of the summary: "Once", the cron sentence (+ " · until 31 Jan"), or the board date sentence. */
export function scheduleWords(item: ScheduledItem, ctx: ScheduledRowContext): string {
  if (item.schedule.kind === "once") return "Once";
  return scheduleSummary(item.schedule, {
    personZone: ctx.personZone,
    now: ctx.now,
    browserZone: ctx.deviceZone,
    fieldLabel: ctx.fieldLabel?.(item),
    ...(item.target.kind === "board" ? { boardName: item.target.label } : {}),
  });
}

/** "{Reminder|Task|Watch} · {schedule}{ · until {date}}{ · {watch settings}}{ · {model label}}" (UI-SPEC § 7.3 Summary). */
export function scheduledSummary(item: ScheduledItem, ctx: ScheduledRowContext): string {
  const model = item.model ? ` · ${ctx.modelLabel(item.model)}` : "";
  const watch = item.watch ? ` · ${watchText(item.watch)}` : "";
  const review = item.appReview ? ` · tells you at ${wallTimeText(item.appReview.tellAt)}` : "";
  return `${kindWord(item)} · ${scheduleWords(item, ctx)}${watch}${review}${model}`;
}

/**
 * The amber reason line of an upcoming item (UI-SPEC § 7.3): its last run was skipped because its model is no longer
 * allowed (D-15: nothing falls back silently), or it paused itself after 3 failed runs. Null otherwise.
 */
export function reasonLine(item: Pick<ScheduledItem, "endedAt" | "status" | "lastRun">): string | null {
  if (item.endedAt) return null;
  if (item.lastRun?.status === "skipped" && item.lastRun.reason === "model_not_allowed") {
    return "Last run skipped: its model is no longer allowed. Edit it to pick another.";
  }
  if (item.status === "needs_attention") return "Paused after 3 failed runs.";
  return null;
}

/** The tile's icon: reminder `AlarmClock`; a task once `CalendarCheck`, repeating `CalendarClock`, before a date `CalendarDays`. */
function iconOf(item: ScheduledItem): LucideIcon {
  if (item.actionKind === "reminder") return AlarmClock;
  if (item.watch) return BellRing;
  if (item.appReview) return MoonStar;
  const kind = scheduleKindOf(item);
  return kind === "once" ? CalendarCheck : kind === "board_date" ? CalendarDays : CalendarClock;
}

export function ScheduledRow({
  item,
  tab,
  ctx,
  onOpen,
  onRuns,
}: {
  item: ScheduledItem;
  tab: ScheduledRowTab;
  ctx: ScheduledRowContext;
  /** The full-row button and Edit…: the editor in edit mode. */
  onOpen: () => void;
  /** Run history: the editor on its runs tab. */
  onRuns: () => void;
}) {
  const Icon = iconOf(item);
  const ended = tab === "done" || !!item.endedAt;
  const summary = scheduledSummary(item, ctx);
  const reason = ended
    ? doneReason(item, ctx.personZone, { now: ctx.now, deviceZone: ctx.deviceZone })
    : null;
  const attention = ended ? null : reasonLine(item);
  const at = ended ? item.endedAt : item.nextRunAt;
  const when = at ? scheduledWhen(at, ctx.personZone, ctx.deviceZone, ctx.now) : null;
  // One history per automation ID, including when two different jobs share a display name.
  const last = item.actionKind !== "reminder" && item.lastRun;
  const result = last ? runResult(last.status) : null;
  const ranAt = last ? scheduledWhen(last.at, ctx.personZone, ctx.deviceZone, ctx.now) : null;
  const marked = !ended && item.status !== "active";

  const state = ended
    ? `ended, ${reason}`
    : item.status === "paused"
      ? "paused"
      : item.status === "needs_attention"
        ? "needs attention"
        : when
          ? `next ${when}`
          : null;
  const name = [item.name, kindWord(item), scheduleWords(item, ctx), state].filter(Boolean).join(", ");

  return (
    <li
      data-testid="scheduled-row"
      data-automation-id={item.id}
      data-kind={item.actionKind === "reminder" ? "reminder" : "task"}
      data-schedule={scheduleKindOf(item)}
      data-ended={ended || undefined}
      data-status={item.status}
      className={cn(
        "group/row relative grid min-h-14 grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2 rounded-lg px-1 py-2.5 sm:gap-x-3 sm:px-3",
        "[grid-template-areas:'icon_main_menu'_'icon_when_menu']",
        "sm:grid-cols-[auto_minmax(0,1fr)_auto_auto] sm:items-center sm:[grid-template-areas:'icon_main_when_menu']",
      )}
    >
      <button
        type="button"
        data-testid="scheduled-row-open"
        aria-label={name}
        title={item.name}
        onClick={onOpen}
        className="absolute inset-0 rounded-lg outline-none transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset dark:hover:bg-white/[0.03]"
      />
      <span
        aria-hidden
        className="pointer-events-none relative flex h-5 shrink-0 items-center justify-center self-start [grid-area:icon] sm:self-center"
      >
        <Icon className="size-4 text-muted-foreground" />
      </span>
      <div className="pointer-events-none relative grid min-w-0 gap-0.5 [grid-area:main]">
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="line-clamp-2 wrap-anywhere font-medium text-sm leading-5"
            data-testid="scheduled-row-name"
          >
            {item.name}
          </span>
          {ended ? (
            <Badge variant="outline" className="shrink-0" data-testid="scheduled-row-ended">
              Ended
            </Badge>
          ) : null}
        </span>
        <span
          className="wrap-anywhere text-xs text-muted-foreground leading-4 sm:line-clamp-2"
          data-testid="scheduled-row-summary"
        >
          {summary}
        </span>
        {reason ? (
          <span className="text-[12px] text-muted-foreground leading-4" data-testid="scheduled-row-reason">
            {reason}
          </span>
        ) : null}
        {attention ? (
          <span
            className="text-[12px] text-amber-800 leading-4 dark:text-amber-300"
            data-testid="scheduled-row-attention"
          >
            {attention}
          </span>
        ) : null}
      </div>
      <div className="pointer-events-none relative mt-1 flex min-w-0 flex-wrap items-center gap-x-3 [grid-area:when] sm:mt-0 sm:flex-col sm:items-end">
        {marked ? (
          <StatusMark status={item.status} />
        ) : when ? (
          <span
            className="wrap-anywhere text-[13px] text-muted-foreground tabular-nums sm:text-foreground"
            data-testid="scheduled-row-when"
          >
            {when}
          </span>
        ) : null}
        {result ? (
          <button
            type="button"
            className={cn(
              "pointer-events-auto relative inline-flex min-h-6 items-center gap-1 rounded-md text-xs text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11",
              result.tone === "failed" && RESULT_TONE.failed.text,
            )}
            data-testid="scheduled-row-history"
            aria-label={`Last run · ${result.label}, ${ranAt}. Run history for ${item.name}`}
            title={`Run history · ${ranAt}`}
            onClick={onRuns}
          >
            <History aria-hidden className="size-3.5 shrink-0" />
            Last run · {result.label}
          </button>
        ) : null}
      </div>
      <div className="relative z-10 flex items-start justify-end [grid-area:menu] sm:items-center">
        <ScheduledRowMenu item={item} tab={tab} onEdit={onOpen} onRuns={onRuns} />
      </div>
    </li>
  );
}
