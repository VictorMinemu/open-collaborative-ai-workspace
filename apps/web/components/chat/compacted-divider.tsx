"use client";

import { clockFormat } from "@/lib/clock";

/**
 * "Context compacted" in a conversation's timeline (07.27 D-32; UI-SPEC § 11.4, U-23): a system line every reader sees
 * after `/compact` ran, so later answers are explained. It has the day divider's look (`DayDivider` in message-list.tsx,
 * copied: that file does not export it) and the message timestamps' time format. `at` is the system message's
 * `createdAt`; `now` (tests, or a list rendered away from its day dividers) adds the day when it differs.
 */

const timeFmt = clockFormat("en", { hour: "numeric", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

function compactedLabel(at: string, now: number): string {
  const date = new Date(at);
  const time = timeFmt.format(date);
  return date.toDateString() === new Date(now).toDateString() ? time : `${dayFmt.format(date)}, ${time}`;
}

export function CompactedDivider({ at, now = Date.now() }: { at: string; now?: number }) {
  const label = compactedLabel(at, now);
  return (
    <div
      className="relative my-3 flex items-center px-4 sm:px-5"
      role="separator"
      aria-label={`Context compacted at ${label}`}
      data-testid="compacted-divider"
    >
      <div className="h-px flex-1 bg-border" />
      <span className="mx-3 rounded-full border bg-background px-3 py-0.5 font-medium text-[11.5px] text-muted-foreground">
        {`Context compacted · ${label}`}
      </span>
      <div className="h-px flex-1 bg-border" />
    </div>
  );
}
