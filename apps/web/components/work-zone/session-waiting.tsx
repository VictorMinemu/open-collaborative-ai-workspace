"use client";

import {
  MESSAGE_SKIPPED_MESSAGE,
  type Permission,
  type WorkPauseReason,
  type WorkSession,
} from "@ocw/contracts";
import { Clock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { dateTimeText, timeText } from "@/lib/clock";
import { useContinueSession, useStopWaiting } from "@/lib/workzone-queries";

const sayWhy = (error: unknown) => toast.error(errorMessage(error));

const WAITS_FOR: Readonly<Record<WorkPauseReason, string>> = {
  usage: "Usage limit reached.",
  account: "No account can run this turn.",
  access: "Renewing this session’s sign-in.",
};

/** A time still to come, with its day when that is not today. */
function laterText(until: string | null, now: Date): string | null {
  const at = until ? new Date(until) : null;
  if (!at || at <= now) return null;
  const time = { hour: "numeric", minute: "2-digit" } as const;
  return at.toDateString() === now.toDateString()
    ? timeText(at, undefined, time)
    : dateTimeText(at, undefined, { ...time, day: "numeric", month: "short" });
}

/** How a session comes back after its computer or the app restarted (ADR-0200). */
export function resumingText(
  { state, until, detail, promptId }: NonNullable<WorkSession["resuming"]>,
  deviceName: string,
  now = new Date(),
): string {
  if (state === "retrying") {
    const when = laterText(until, now);
    return `${detail ?? "This session could not start yet."} ${when ? `Trying again around ${when}.` : "Trying again in a moment."}`;
  }
  if (!promptId)
    return state === "queued"
      ? `${deviceName} restarted. This session starts again by itself after the ones ahead of it.`
      : `${deviceName} restarted. Starting again…`;
  return state === "queued"
    ? `Cut when ${deviceName} restarted. It continues by itself after the sessions ahead of it.`
    : `Cut when ${deviceName} restarted. Continuing…`;
}

/** What a paused turn waits for and what happens next (ADR-0178). */
export function waitingText(
  { reason, until }: NonNullable<WorkSession["waiting"]>,
  now = new Date(),
): string {
  const when = laterText(until, now);
  if (when) return `${WAITS_FOR[reason]} It continues by itself around ${when}.`;
  return reason === "account"
    ? `${WAITS_FOR.account} It continues by itself once an admin adds or reconnects one.`
    : `${WAITS_FOR[reason]} It continues by itself in a moment.`;
}

/** The session's own line while a turn waits: the platform goes on by itself; a person may hurry or stop it. */
export function SessionWaiting({
  session,
  viewerCan,
}: {
  session: Pick<WorkSession, "id" | "status" | "waiting" | "resuming" | "deviceName">;
  viewerCan: readonly Permission[];
}) {
  const go = useContinueSession(session.id);
  const stop = useStopWaiting(session.id);
  const { resuming } = session;
  const waiting = session.status === "idle" ? session.waiting : null;
  if (!waiting && !resuming) return null;
  // While it goes on by itself there is nothing to hurry, and the turn has its own Stop.
  const waits = !!waiting || (!!resuming && resuming.state !== "continuing");
  const busy = go.isPending || stop.isPending;
  return (
    <div
      role="status"
      data-testid="session-waiting"
      className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs"
    >
      <span className="flex min-w-0 items-start gap-1.5">
        <Clock aria-hidden className="mt-px size-3.5 shrink-0" />
        <span suppressHydrationWarning>
          {waiting ? waitingText(waiting) : resuming ? resumingText(resuming, session.deviceName) : null}
        </span>
      </span>
      <span className="flex items-center gap-1">
        {waits && viewerCan.includes("work_session.prompt") ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs max-md:h-11"
            disabled={busy}
            onClick={() => go.mutate(undefined, { onError: sayWhy })}
          >
            {resuming?.state === "retrying" ? "Try now" : "Continue now"}
          </Button>
        ) : null}
        {waits && (waiting || resuming?.promptId) && viewerCan.includes("work_session.interrupt") ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs max-md:h-11"
            disabled={busy}
            onClick={() => stop.mutate(undefined, { onError: sayWhy })}
          >
            Stop waiting
          </Button>
        ) : null}
      </span>
    </div>
  );
}

/** A session that failed starts again with its queue (ADR-0200). A dropped message is sent again (ADR-0207). */
export function TryAgain({
  session,
  viewerCan,
}: {
  session: Pick<WorkSession, "id" | "status" | "lastError">;
  viewerCan: readonly Permission[];
}) {
  const go = useContinueSession(session.id);
  const skipped = session.status === "idle" && session.lastError === MESSAGE_SKIPPED_MESSAGE;
  if ((session.status !== "failed" && !skipped) || !viewerCan.includes("work_session.prompt")) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="mt-1 h-7 px-2 text-xs max-md:h-11"
      disabled={go.isPending}
      onClick={() => go.mutate(undefined, { onError: sayWhy })}
    >
      Try again
    </Button>
  );
}
