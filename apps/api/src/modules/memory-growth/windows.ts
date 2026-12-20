import { nextRunAfter } from "../automation";

/** Choose the first 02:00 on the owner's clock once. Every later interval is a UTC duration. */
export const firstReviewAt = (enrolled: Date, timeZone: string) =>
  nextRunAfter({ cron: "0 2 * * *", timeZone }, enrolled);

export const DAY_MS = 24 * 60 * 60 * 1000;

export function dueReviewWindow(enrolled: Date, nextRun: Date, now: Date) {
  const delta = now.getTime() - nextRun.getTime();
  if (delta < 0) return null;
  const skipped = Math.floor(delta / DAY_MS);
  const end = nextRun.getTime() + skipped * DAY_MS;
  const start = Math.max(enrolled.getTime(), end - DAY_MS);
  if (start >= end) return null;
  return { start: new Date(start), end: new Date(end), next: new Date(end + DAY_MS), skipped };
}
