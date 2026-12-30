import type { PulsePlan } from "@ocw/contracts";
import { localWallTime } from "../automation";
import { inPulseWindow, nextPulse } from "./pulse-window";

/** ADR-0198: the moments of a person's Pulse. The same window arithmetic as ADR-0068's. */
type Window = Pick<PulsePlan, "days" | "start" | "end" | "timeZone">;

const minuteMs = 60_000;
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const lengthOf = (plan: Window) => (minutes(plan.end) - minutes(plan.start) + 1440) % 1440;
const grid = ({ days, start, end, timeZone }: Window, intervalMinutes: number) => ({
  days,
  start,
  end,
  timeZone,
  intervalMinutes,
});

/** Less than this before the end of the day, the introduction waits for the next one. */
const INTRODUCTION_ROOM_MINUTES = 60;
/** Nobody is introduced in the last half hour. */
const CLOSING_MINUTES = 30;
/** A company that turns Pulse on at once is spread over this time. */
const INTRODUCTION_SPREAD_MINUTES = 120;
const OPENING_SPREAD_MINUTES = 60;

export const inWindow = (plan: Window, now: Date) => inPulseWindow(grid(plan, 1440), now);
/** The person's own calendar day, which daily limits count on. */
export const localDay = (plan: Window, now: Date) => localWallTime(now, plan.timeZone).slice(0, 10);

/** When the person's next day opens, always later than `after`. */
export const nextOpening = (plan: Window, after: Date) => nextPulse(grid(plan, 1440), after);

/** Whether `next` is `plan` with something taken away: the same or fewer days, hours and messages, in the same zone. */
export function isLess(plan: PulsePlan, next: PulsePlan) {
  const later = (minutes(next.start) - minutes(plan.start) + 1440) % 1440;
  return (
    next.timeZone === plan.timeZone &&
    next.messagesPerDay <= plan.messagesPerDay &&
    next.wakesPerDay <= plan.wakesPerDay &&
    next.days.every((day) => plan.days.includes(day)) &&
    // A start after midnight would give the night to another day of the week.
    minutes(plan.start) + later < 1440 &&
    later + lengthOf(next) <= lengthOf(plan)
  );
}

/** The next moment to think without anything new: when the day opens, and its middle. */
export const nextPlanned = (plan: Window, after: Date) =>
  nextPulse(grid(plan, Math.max(5, Math.ceil(lengthOf(plan) / 2))), after);

function minutesLeft(plan: Window, now: Date) {
  const wall = minutes(localWallTime(now, plan.timeZone).slice(11));
  return (minutes(plan.end) - wall + 1440) % 1440;
}

/** The first message: today while there is room for an answer, else the next day it may write. `spread` is 0 to 1. */
export function introduceAt(plan: Window, now: Date, spread: number) {
  const later = (from: Date, room: number) => new Date(from.getTime() + Math.floor(spread * room) * minuteMs);
  if (inWindow(plan, now)) {
    const left = minutesLeft(plan, now);
    if (left >= INTRODUCTION_ROOM_MINUTES)
      return later(now, Math.min(INTRODUCTION_SPREAD_MINUTES, left - CLOSING_MINUTES));
  }
  return later(nextOpening(plan, now), Math.min(OPENING_SPREAD_MINUTES, Math.floor(lengthOf(plan) / 2)));
}
