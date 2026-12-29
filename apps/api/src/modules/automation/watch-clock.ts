import {
  type AutomationSchedule,
  type AutomationWatch,
  type CronSchedule,
  inQuietHours,
  isCronSchedule,
} from "@ocw/contracts";
import { endsBefore, localWallTime, nextInstant, nextRunAfter } from "./schedule";

/**
 * When a watch runs (ADR-0157): its own schedule outside its quiet hours, and once a day at `summaryAt` on that
 * schedule's days. One automation, one `next_run_at`: the scheduler stays the ordinary one.
 */

/** Instants looked at before a schedule whose checks are all quiet is given up on (more than a year of daily ones). */
const LOOK_AHEAD = 400;
const DAY_MS = 86_400_000;

/** The summary's own schedule: `summaryAt` on the days the watch runs. */
function summarySchedule(s: CronSchedule, summaryAt: string): CronSchedule {
  const [hour, minute] = summaryAt.split(":").map(Number);
  return {
    kind: "cron",
    cron: [minute, hour, ...s.cron.trim().split(/\s+/).slice(2)].join(" "),
    timeZone: s.timeZone,
  };
}

/**
 * The first summary strictly after `after`. Read from three hours earlier: a time the clock change skips lands an hour
 * later, and a check in between would otherwise step over it.
 */
function nextSummary(s: CronSchedule, summaryAt: string, after: Date): Date {
  const schedule = summarySchedule(s, summaryAt);
  let at = nextRunAfter(schedule, new Date(after.getTime() - 3 * 3_600_000));
  while (at <= after) at = nextRunAfter(schedule, at);
  return at;
}

const localTime = (at: Date, zone: string) => localWallTime(at, zone).slice(11);

function nextCheck(s: CronSchedule, watch: AutomationWatch, after: Date): Date | null {
  if (watch.alertsPerDay === 0) return null;
  let at = after;
  for (let i = 0; i < LOOK_AHEAD; i++) {
    at = nextRunAfter(s, at);
    if (!inQuietHours(watch.quiet, localTime(at, s.timeZone))) return at;
  }
  return null;
}

/** The next instant of any automation: `nextInstant`, or a watch's next check or summary, whichever comes first. */
export function nextFire(s: AutomationSchedule, watch: AutomationWatch | null, after: Date): Date | null {
  if (!watch || !isCronSchedule(s)) return nextInstant(s, after);
  const check = nextCheck(s, watch, after);
  const summary = watch.summaryAt ? nextSummary(s, watch.summaryAt, after) : null;
  const next = check && summary ? (check < summary ? check : summary) : (check ?? summary);
  return next && !endsBefore(s, next) ? next : null;
}

/**
 * The next instant after a run that fired late, when `due` was missed and the grid went on without it. An ordinary
 * schedule goes on from `now`. A watch's checks do too, but never over a summary: the last one missed comes first.
 */
export function nextFireLate(
  s: AutomationSchedule,
  watch: AutomationWatch | null,
  due: Date,
  now: Date,
): Date | null {
  const next = nextFire(s, watch, due);
  if (!next || next > now) return next;
  if (watch?.summaryAt && isCronSchedule(s)) {
    let missed: Date | null = null;
    // A day back is enough: what waits is told by one summary, not by one for each day the server was down.
    let at = nextSummary(s, watch.summaryAt, new Date(Math.max(due.getTime(), now.getTime() - DAY_MS)));
    while (at <= now && !endsBefore(s, at)) {
      missed = at;
      at = nextSummary(s, watch.summaryAt, at);
    }
    if (missed) return missed;
  }
  return nextFire(s, watch, now);
}

/** Whether the run due at `at` is the day's summary. Asked of the schedule, so a clock change cannot lose one. */
export function isSummaryRun(s: AutomationSchedule | null, watch: AutomationWatch, at: Date | null): boolean {
  // Run now has no instant of its own: it checks, or writes the summary of a watch that only does that.
  if (!at) return watch.alertsPerDay === 0;
  if (!s || !watch.summaryAt || !isCronSchedule(s)) return false;
  return nextSummary(s, watch.summaryAt, new Date(at.getTime() - 1)).getTime() === at.getTime();
}

/** Runs a day a watch may add to its own schedule with Run now. */
const SPARE_RUNS = 4;

/**
 * When a watch runs next and its daily run limit, which follow from its schedule and settings: nobody sets a limit that
 * would silently drop checks. A refusal is the service's error code.
 */
export function watchPlan(
  s: AutomationSchedule | null,
  watch: AutomationWatch,
  maxRunsPerDayCap: number,
):
  | { next: Date; perDay: number; maxRunsPerDay: number }
  | "watch_not_allowed"
  | "watch_never_runs"
  | "runs_per_day" {
  if (!s || !isCronSchedule(s)) return "watch_not_allowed";
  const now = new Date();
  const next = nextFire(s, watch, now);
  if (!next) return "watch_never_runs";
  const perDay = watchRunsPerDay(s, watch, now);
  if (perDay > maxRunsPerDayCap) return "runs_per_day";
  return { next, perDay, maxRunsPerDay: Math.min(perDay + SPARE_RUNS, maxRunsPerDayCap) };
}

/** The most runs one local day has in the next two weeks: what the card says and what the daily run limit allows. */
export function watchRunsPerDay(s: CronSchedule, watch: AutomationWatch, now: Date): number {
  const until = now.getTime() + 15 * 86_400_000;
  const days = new Map<string, number>();
  let at = nextFire(s, watch, now);
  while (at && at.getTime() < until) {
    const day = localWallTime(at, s.timeZone).slice(0, 10);
    days.set(day, (days.get(day) ?? 0) + 1);
    at = nextFire(s, watch, at);
  }
  return Math.max(1, ...days.values());
}
