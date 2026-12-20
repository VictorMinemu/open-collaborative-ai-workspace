import type { FollowUpTerms } from "@ocw/contracts";
import { localWallTime, nextInstant } from "../automation";

type Schedule = Pick<FollowUpTerms, "timeZone" | "reviewDays" | "reminderDays">;
export interface FollowUpClocks {
  nextReviewAt: string | null;
  nextReminderAt: string | null;
}
const DAY = 86400000;
const day = (wall: string) => Date.parse(`${wall.slice(0, 10)}T00:00Z`);

/** Jump whole local calendar intervals. The interval's anchor is the previous due
 * instant, so a late dispatch never shifts the reminder to the time of an event. */
function nextDay(previous: Date, now: Date, days: number, zone: string) {
  if (previous > now) return previous.toISOString();
  const wall = localWallTime(previous, zone);
  const base = day(wall);
  const periods = Math.max(1, Math.floor((day(localWallTime(now, zone)) - base) / (days * DAY)));
  for (let n = periods; n <= periods + 2; n++) {
    const runAt = new Date(base + n * days * DAY).toISOString().slice(0, 10) + wall.slice(10);
    const next = nextInstant({ kind: "once", runAt, timeZone: zone }, now);
    if (next) return next.toISOString();
  }
  throw new Error("Invalid review interval");
}
export function followUpClocks(s: Schedule, now: Date): FollowUpClocks {
  return {
    nextReviewAt: nextDay(now, now, s.reviewDays, s.timeZone),
    nextReminderAt: s.reminderDays ? nextDay(now, now, s.reminderDays, s.timeZone) : null,
  };
}
export function advanceFollowUpClocks(s: Schedule, clocks: FollowUpClocks, now: Date): FollowUpClocks {
  return {
    nextReviewAt: clocks.nextReviewAt
      ? nextDay(new Date(clocks.nextReviewAt), now, s.reviewDays, s.timeZone)
      : null,
    nextReminderAt:
      s.reminderDays && clocks.nextReminderAt
        ? nextDay(new Date(clocks.nextReminderAt), now, s.reminderDays, s.timeZone)
        : null,
  };
}
