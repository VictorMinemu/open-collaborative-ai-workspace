import { MessagingScope, type MessagingWindow } from "@ocw/contracts";
import { badRequest } from "../../lib/errors";
export function validateAdmissionPolicy(value: unknown, automatic: boolean) {
  const s = MessagingScope.safeParse(value);
  if (!s.success || (automatic && !s.data.windows.length))
    throw badRequest("Choose valid limits, local hours and a time zone.");
  return s.data;
}
type Hours = { zone: string; windows: readonly MessagingWindow[] };
function wallTime({ zone, windows }: Hours) {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  return (now: Date) => {
    const parts = Object.fromEntries(format.formatToParts(now).map((p) => [p.type, p.value]));
    const day = `${parts.year}-${parts.month}-${parts.day}`,
      time = `${parts.hour}:${parts.minute}`;
    const weekday = new Date(day).getUTCDay();
    const open = windows.some((w) =>
      w.start < w.end
        ? w.day === weekday && time >= w.start && time < w.end
        : (w.day === weekday && time >= w.start) || ((w.day + 1) % 7 === weekday && time < w.end),
    );
    return { open, day };
  };
}
export function serviceWindow(policy: Hours, now = new Date()) {
  return wallTime(policy)(now);
}
// Used only on an operator read. Advancing absolute minutes handles both DST folds and gaps.
export function nextOpening(policy: Hours, now = new Date()) {
  const check = wallTime(policy);
  if (!policy.windows.length || check(now).open) return null;
  const start = Math.floor(now.getTime() / 60000);
  for (let n = 1; n <= 15 * 24 * 60; n++) {
    const candidate = new Date((start + n) * 60000);
    if (check(candidate).open) return candidate.toISOString();
  }
  return null;
}
