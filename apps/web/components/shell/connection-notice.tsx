"use client";

import type { ConnectionStatus } from "@ocw/realtime-client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { isUnavailable } from "@/lib/api";
import { useRealtime, useRealtimeStatus } from "@/lib/realtime";

/** A blip, or the installed app renewing its proof, is over sooner than this and is nobody's business. */
export const NOTICE_DELAY_MS = 3_000;

/** What failed because nobody answered is read again once the server is back; a refusal is an answer and stays. */
export function refetchUnanswered(qc: QueryClient): void {
  void qc.refetchQueries({
    type: "active",
    predicate: (q) => q.state.status === "error" && isUnavailable(q.state.error),
  });
}

/** True once `down` has lasted `NOTICE_DELAY_MS`; false at once when it ends. */
function useLasting(down: boolean): boolean {
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!down) {
      setLasting(false);
      return;
    }
    const timer = setTimeout(() => setLasting(true), NOTICE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [down]);
  return down && lasting;
}

const DOWN: ReadonlySet<ConnectionStatus> = new Set(["connecting", "reconnecting", "closed"]);

/**
 * One small line over the page while the workspace cannot be reached. It floats, so nothing moves when it comes and
 * goes, and it never takes the focus or a click meant for the page. When the connection is back, everything that went
 * unanswered is read again.
 */
export function ConnectionNotice() {
  const client = useRealtime();
  const status = useRealtimeStatus();
  const qc = useQueryClient();
  const show = useLasting(!!client && DOWN.has(status));
  const interrupted = useRef(false);
  useEffect(() => {
    if (status === "reconnecting" || status === "closed") interrupted.current = true;
    else if (status === "open" && interrupted.current) {
      interrupted.current = false;
      refetchUnanswered(qc);
    }
  }, [status, qc]);

  const offline = status === "closed" && typeof navigator !== "undefined" && !navigator.onLine;
  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+0.5rem)] z-50 flex justify-center px-4 max-lg:top-[calc(env(safe-area-inset-top)+4rem)]"
    >
      {show ? (
        <div
          data-testid="connection-notice"
          className="pointer-events-auto flex min-h-8 items-center gap-2 rounded-full border bg-popover px-3 py-1 text-popover-foreground text-xs shadow-md motion-safe:animate-in motion-safe:fade-in"
        >
          {status === "closed" ? null : <Spinner className="size-3.5 motion-reduce:animate-none" />}
          <span>
            {offline
              ? "You're offline. What you send waits here."
              : status === "closed"
                ? "Not connected."
                : "Reconnecting…"}
          </span>
          {status === "closed" && !offline ? (
            <button
              type="button"
              onClick={() => client?.wake()}
              className="font-medium underline underline-offset-2 max-lg:min-h-11"
            >
              Reconnect
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
