import {
  AUTOMATION_LIMITS,
  type AutomationEndReason,
  type AutomationSchedule,
  type CronSchedule,
  isKnownTimeZone,
  onceInstant,
} from "@ocw/contracts";
import { CronExpressionParser } from "cron-parser";
import type { AutomationRow } from "./actions";

/**
 * Schedule math of automations (P-07, Pitfall 5, A4). One code path for save, preview and the runner: cron-parser in the
 * automation's IANA zone, every next instant computed from the previous *scheduled* instant (never from "now" when a
 * run was late), so a late tick never drifts and never fires the same instant twice.
 *
 * DST semantics (pinned by schedule.test.ts against cron-parser 5.10.2, not hand-corrected):
 * - a local time inside a spring-forward gap (02:30 on 2026-03-29 in Europe/Madrid) runs once, one hour later in wall
 *   time (03:30 CEST, the same absolute offset from midnight); the day is not skipped;
 * - a local time inside a fall-back overlap (02:30 on 2026-10-25 in Europe/Madrid) runs once, at its first occurrence
 *   (CEST).
 *
 * 07.24 (D-13, D-14, D-26): `validateSchedule`, `nextRunAfter`, `nextRuns` and `firstRunAt` take the repeating (cron)
 * variant; `nextInstant` takes every kind (a once's single instant, a cron or board-date grid cut at its inclusive end
 * date in its own zone) and answers null when there is none, which is when the tick ends the automation.
 */

export type ScheduleCode = "invalid_cron" | "invalid_time_zone" | "schedule_too_frequent";
export type ScheduleCheck = { ok: true } | { ok: false; code: ScheduleCode };

/** How many upcoming instants the minimum-interval check looks at (two of them closer than the minimum = too often). */
const FREQUENCY_WINDOW = 10;

/** When a scheduled instant was missed (the server was down), it still fires up to this long after it. */
const MISSED_MAX_MS = AUTOMATION_LIMITS.missedMaxHours * 3_600_000;

function parse(s: CronSchedule, currentDate: Date) {
  return CronExpressionParser.parse(s.cron, { tz: s.timeZone, currentDate, strict: false });
}

/**
 * Whether the schedule is a valid five-field cron in a known zone that fires no more often than every `minMinutes`
 * (any two of its next instants closer than that = `schedule_too_frequent`).
 */
export function validateSchedule(s: CronSchedule, minMinutes: number, now: Date = new Date()): ScheduleCheck {
  if (!isKnownTimeZone(s.timeZone)) return { ok: false, code: "invalid_time_zone" };
  if (s.cron.trim().split(/\s+/).length !== 5) return { ok: false, code: "invalid_cron" };
  let instants: Date[];
  try {
    instants = nextRuns(s, now, FREQUENCY_WINDOW);
  } catch {
    return { ok: false, code: "invalid_cron" };
  }
  if (instants.length === 0) return { ok: false, code: "invalid_cron" };
  const minMs = minMinutes * 60_000;
  for (let i = 1; i < instants.length; i++) {
    if (instants[i]!.getTime() - instants[i - 1]!.getTime() < minMs) {
      return { ok: false, code: "schedule_too_frequent" };
    }
  }
  return { ok: true };
}

/** The first instant strictly after `after`, in the schedule's zone. */
export function nextRunAfter(s: CronSchedule, after: Date): Date {
  return parse(s, after).next().toDate();
}

/** The next `n` instants strictly after `from`. */
export function nextRuns(s: CronSchedule, from: Date, n = 3): Date[] {
  const it = parse(s, from);
  const out: Date[] = [];
  for (let i = 0; i < n; i++) {
    if (!it.hasNext()) break;
    out.push(it.next().toDate());
  }
  return out;
}

/** The first run of a new (or resumed, or rescheduled) automation: the next instant after now. */
export function firstRunAt(s: CronSchedule, now: Date = new Date()): Date {
  return nextRunAfter(s, now);
}

/** A due instant fires when it is at most 6 hours old; an older one is recorded as `skipped` (`missed`). */
export function missedPolicy(scheduledFor: Date, now: Date): "fire" | "skip" {
  return now.getTime() - scheduledFor.getTime() <= MISSED_MAX_MS ? "fire" : "skip";
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

/** The local wall time (`YYYY-MM-DDTHH:mm`) of `at` in the IANA `zone`. */
export function localWallTime(at: Date, zone: string): string {
  let f = zoneFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    zoneFormatters.set(zone, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(at)) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** The repeating grid of a cron or board-date schedule (a board-date trigger fires daily at its `time`). */
export function gridOf(s: Exclude<AutomationSchedule, { kind: "once" }>): CronSchedule {
  if (s.kind === "board_date") {
    const [hour, minute] = s.time.split(":").map(Number) as [number, number];
    return { cron: `${minute} ${hour} * * *`, timeZone: s.timeZone };
  }
  return { cron: s.cron, timeZone: s.timeZone };
}

/**
 * The schedule's next instant strictly after `after`, or null when it has none (D-13, D-14, D-26): a once has its
 * single instant while it is still ahead; a cron or board-date grid stops at its end date, inclusive, read in the
 * schedule's own zone (a run on the end date itself still happens, DST included).
 */
export function nextInstant(s: AutomationSchedule, after: Date): Date | null {
  if (s.kind === "once") {
    const at = onceInstant(s.runAt, s.timeZone);
    return at.getTime() > after.getTime() ? at : null;
  }
  const next = nextRunAfter(gridOf(s), after);
  return endsBefore(s, next) ? null : next;
}

/** Whether the schedule's end date (inclusive, in its own zone) is already past at `at`. */
export function endsBefore(s: Exclude<AutomationSchedule, { kind: "once" }>, at: Date): boolean {
  return s.endsOn !== undefined && localWallTime(at, s.timeZone).slice(0, 10) > s.endsOn;
}

/** Why a schedule with no next instant ended: a once ran (or was missed by more than 6 hours); a grid passed its end. */
export function endReasonOf(s: AutomationSchedule, missed: boolean): AutomationEndReason {
  if (s.kind === "once") return missed ? "missed" : "once";
  return "end_date";
}

type StoredScheduleRow = Pick<
  AutomationRow,
  | "triggerKind"
  | "scheduleKind"
  | "scheduleCron"
  | "timeZone"
  | "runOnceAt"
  | "endsOn"
  | "boardDateField"
  | "boardDateOffsetDays"
>;

/**
 * A stored row's schedule as the contracts union (null for a webhook or mail trigger): a once's instant rendered back
 * to its local wall time in its zone, a board-date trigger's daily time read from its `M H * * *` cron, an end date
 * kept as stored. The database checks guarantee the columns each kind needs.
 */
export function storedSchedule(row: StoredScheduleRow): AutomationSchedule | null {
  if (row.triggerKind !== "schedule" || row.timeZone === null) return null;
  const timeZone = row.timeZone;
  const endsOn = row.endsOn === null ? {} : { endsOn: row.endsOn };
  if (row.scheduleKind === "once") {
    if (row.runOnceAt === null) return null;
    return { kind: "once", runAt: localWallTime(new Date(row.runOnceAt), timeZone), timeZone };
  }
  if (row.scheduleCron === null) return null;
  if (row.scheduleKind === "board_date") {
    const [minute, hour] = row.scheduleCron.trim().split(/\s+/).map(Number) as [number, number];
    return {
      kind: "board_date",
      fieldKey: row.boardDateField as string,
      offsetDays: row.boardDateOffsetDays as number,
      time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
      timeZone,
      ...endsOn,
    };
  }
  return { kind: "cron", cron: row.scheduleCron, timeZone, ...endsOn };
}
