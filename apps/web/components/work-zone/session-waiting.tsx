"use client";

import type { Permission, WorkPauseReason, WorkSession } from "@ocw/contracts";
import { Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { dateTimeText, timeText } from "@/lib/clock";
import { useContinueSession, useStopWaiting } from "@/lib/workzone-queries";

const WAITS_FOR: Readonly<Record<WorkPauseReason, string>> = {
  usage: "Usage limit reached.",
  account: "No account can run this turn.",
  access: "Renewing this session’s sign-in.",
};

/** What a paused turn waits for and what happens next (ADR-0178). */
export function waitingText(
  { reason, until }: NonNullable<WorkSession["waiting"]>,
  now = new Date(),
): string {
  const at = until ? new Date(until) : null;
  if (at && at > now) {
    const time = { hour: "numeric", minute: "2-digit" } as const;
    const when =
      at.toDateString() === now.toDateString()
        ? timeText(at, undefined, time)
        : dateTimeText(at, undefined, { ...time, day: "numeric", month: "short" });
    return `${WAITS_FOR[reason]} It continues by itself around ${when}.`;
  }
  return reason === "account"
    ? `${WAITS_FOR.account} It continues by itself once an admin adds or reconnects one.`
    : `${WAITS_FOR[reason]} It continues by itself in a moment.`;
}

/** The session's own line while a turn waits: the platform goes on by itself; a person may hurry or stop it. */
export function SessionWaiting({
  session,
  viewerCan,
}: {
  session: Pick<WorkSession, "id" | "status" | "waiting">;
  viewerCan: readonly Permission[];
}) {
  const go = useContinueSession(session.id);
  const stop = useStopWaiting(session.id);
  if (!session.waiting || session.status !== "idle") return null;
  const busy = go.isPending || stop.isPending;
  return (
    <div
      role="status"
      data-testid="session-waiting"
      className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs"
    >
      <span className="flex min-w-0 items-start gap-1.5">
        <Clock aria-hidden className="mt-px size-3.5 shrink-0" />
        <span suppressHydrationWarning>{waitingText(session.waiting)}</span>
      </span>
      <span className="flex items-center gap-1">
        {viewerCan.includes("work_session.prompt") ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs max-md:h-11"
            disabled={busy}
            onClick={() => go.mutate()}
          >
            Continue now
          </Button>
        ) : null}
        {viewerCan.includes("work_session.interrupt") ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs max-md:h-11"
            disabled={busy}
            onClick={() => stop.mutate()}
          >
            Stop waiting
          </Button>
        ) : null}
      </span>
    </div>
  );
}
