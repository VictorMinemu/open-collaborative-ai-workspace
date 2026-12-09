"use client";

import { useEffect, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { type ProgressPhase, progressStep, progressTimer } from "./model";

/**
 * The New project footer's live line while a creation runs (UI-SPEC § 2.4, R9): "Saving the project…" until the API
 * answered, then "Creating the folder on {where}…" or "Copying from {host}…", with the elapsed m:ss once a copy runs
 * longer than 10 s. One polite status region; the timer ticks once a second in tabular figures.
 */
export function CreationProgress({
  phase,
  where,
  host,
  startedAt,
}: {
  phase: ProgressPhase;
  where: string;
  host: string | null;
  /** When Create was pressed (`Date.now()`); without it there is no timer. */
  startedAt?: number | undefined;
}) {
  const [now, setNow] = useState(() => Date.now());
  const ticking = phase === "cloning" && startedAt !== undefined;
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);

  const input = { phase, where, host, elapsedMs: startedAt === undefined ? 0 : now - startedAt };
  const timer = progressTimer(input);
  return (
    <p
      role="status"
      aria-live="polite"
      data-testid="new-project-progress"
      className="flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground max-sm:col-span-2 sm:mr-auto sm:self-center"
    >
      <Spinner className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">
        {progressStep(input)}
        {timer ? (
          <>
            {" "}
            <span className="tabular-nums">{timer}</span>
          </>
        ) : null}
      </span>
    </p>
  );
}
