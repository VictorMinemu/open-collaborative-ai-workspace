import { PulseSettings } from "@ocw/contracts";
import { localWallTime, nextInstant } from "../automation";

export type WindowSettings = Omit<PulseSettings, "dailyMicros">;
const dayMinutes = 1440;
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const midnight = (wall: string) => Date.parse(`${wall.slice(0, 10)}T00:00:00Z`);
const minuteMs = 60000;

/** A weekday owns the start of its window. The pre-midnight and post-midnight
 * halves share a grid even when the next weekday is not selected. */
export function inPulseWindow(settings: WindowSettings, instant: Date) {
  const wall = localWallTime(instant, settings.timeZone);
  const today = new Date(midnight(wall)).getUTCDay();
  const time = minutes(wall.slice(11));
  const start = minutes(settings.start),
    end = minutes(settings.end);
  if (start < end) return settings.days.includes(today) && time >= start && time < end;
  return (
    (settings.days.includes(today) && time >= start) ||
    (settings.days.includes((today + 6) % 7) && time < end)
  );
}

export function nextPulse(settings: WindowSettings, after: Date): Date {
  const s = PulseSettings.parse({ ...settings, dailyMicros: 0 });
  const wall = localWallTime(after, s.timeZone),
    base = midnight(wall),
    start = minutes(s.start),
    end = minutes(s.end);
  const length = (end - start + dayMinutes) % dayMinutes;
  const localNow = base + minutes(wall.slice(11)) * minuteMs;
  // At most one week plus a skipped day and yesterday's overnight half. Candidate wall
  // times go through automation’s once semantics (earlier fold, first minute after a gap).
  for (let day = -1; day <= 14; day++) {
    const localDate = base + day * dayMinutes * minuteMs;
    if (!s.days.includes(new Date(localDate).getUTCDay())) continue;
    const open = localDate + start * minuteMs;
    const first = Math.max(0, Math.floor((localNow - open) / (s.intervalMinutes * minuteMs)) + 1);
    for (let offset = first * s.intervalMinutes; offset < length; offset += s.intervalMinutes) {
      const runAt = new Date(open + offset * minuteMs).toISOString().slice(0, 16);
      const next = nextInstant({ kind: "once", runAt, timeZone: s.timeZone }, after);
      if (next && inPulseWindow(s, next)) return next;
    }
  }
  throw new Error("No valid pulse in the next two weeks");
}

export function pulseInstants(settings: WindowSettings, after: Date) {
  const first = nextPulse(settings, after);
  return [first.toISOString(), nextPulse(settings, first).toISOString()];
}
export function pulseAdmission(settings: WindowSettings, scheduled: Date, actual: Date) {
  if (actual < scheduled || !inPulseWindow(settings, scheduled) || !inPulseWindow(settings, actual))
    return false;
  const runAt = localWallTime(scheduled, settings.timeZone);
  const canonical = nextInstant(
    { kind: "once", runAt, timeZone: settings.timeZone },
    new Date(scheduled.getTime() - 1),
  );
  return (
    canonical?.getTime() === scheduled.getTime() &&
    nextPulse(settings, scheduled) > actual &&
    actual.getTime() - scheduled.getTime() < settings.intervalMinutes * minuteMs
  );
}
export function advancePulse({ settings }: { settings: WindowSettings }, scheduled: Date, now: Date) {
  const next = nextPulse(settings, scheduled);
  return {
    slot: localWallTime(scheduled, settings.timeZone),
    next: next > now ? next : nextPulse(settings, now),
    ...(!pulseAdmission(settings, scheduled, now) ? { skip: "outside_hours" as const } : {}),
  };
}
