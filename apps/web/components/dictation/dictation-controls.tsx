"use client";

import { Mic } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { DICTATION_SHORTCUT_LABEL, formatElapsed } from "@/lib/dictation";
import type { Dictation } from "@/lib/use-dictation";
import { cn } from "@/lib/utils";

/**
 * 07.13.1.1.5 D-06: the microphone beside each composer's attach button and the strip above its textarea. Both render
 * nothing while dictation is unavailable, except the polite live region, which is always present so a screen reader
 * hears the state change.
 */

const HINT = `Dictate · hold ${DICTATION_SHORTCUT_LABEL} to talk`;
/** The title gives the time left from here on. */
const NEAR_LIMIT_MS = 30_000;

export function DictationButton({
  dictation,
  className,
  iconClassName,
  testId = "dictation-button",
}: {
  dictation: Dictation;
  /** The caller's attach-button classes, so both look the same. */
  className?: string;
  iconClassName?: string;
  testId?: string;
}) {
  if (!dictation.available) return null;
  const recording = dictation.phase === "recording" || dictation.phase === "requesting";
  const transcribing = dictation.phase === "transcribing";
  const remaining = dictation.limitMs - dictation.elapsedMs;
  const title =
    dictation.blockedReason ??
    (recording && remaining <= NEAR_LIMIT_MS ? `${formatElapsed(remaining)} left` : undefined);
  return (
    <Tooltip content={title ?? (recording ? "Stop and insert · Enter" : HINT)}>
      <span className="inline-flex">
        <button
          type="button"
          data-testid={testId}
          aria-label={recording ? "Stop and insert dictation" : "Dictate"}
          aria-pressed={recording}
          // The desktop app does not restart into a required update while this is set (ADR-0162).
          data-dictation={recording || transcribing ? "active" : undefined}
          title={title}
          disabled={transcribing || (!recording && dictation.disabled)}
          onClick={dictation.toggle}
          className={cn(
            className,
            recording && "bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive",
          )}
        >
          {transcribing ? (
            <Spinner className={iconClassName ?? "size-[18px]"} />
          ) : (
            <Mic className={iconClassName ?? "size-[18px]"} />
          )}
        </button>
      </span>
    </Tooltip>
  );
}

const ACTION =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 font-medium text-[12.5px] outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11 max-lg:px-4";

export function DictationBar({ dictation, className }: { dictation: Dictation; className?: string }) {
  const live = (
    <div role="status" aria-live="polite" className="sr-only">
      {dictation.announcement}
    </div>
  );
  if (!dictation.available) return live;
  const { phase } = dictation;
  return (
    <>
      {live}
      {phase === "recording" || phase === "requesting" ? (
        <div
          data-testid="dictation-bar"
          className={cn("flex min-w-0 items-center gap-2.5 px-3 pt-2.5", className)}
        >
          <span aria-hidden className="relative flex size-2 shrink-0">
            {phase === "recording" ? (
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-destructive/60" />
            ) : null}
            <span className="relative inline-flex size-2 rounded-full bg-destructive" />
          </span>
          <span aria-hidden className="flex h-[18px] shrink-0 items-center gap-[3px]">
            {dictation.levels.slice(0, 5).map((level, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: five fixed bars, the index is their identity.
                key={i}
                data-testid="dictation-level"
                style={{ height: `${Math.round(4 + Math.min(1, Math.max(0, level)) * 14)}px` }}
                className="w-[3px] rounded-full bg-destructive/75 transition-[height] duration-100 ease-out"
              />
            ))}
          </span>
          <span data-testid="dictation-timer" className="shrink-0 font-medium text-[12.5px] tabular-nums">
            {formatElapsed(dictation.elapsedMs)}
          </span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground max-sm:hidden">
            {phase === "requesting" ? "Waiting for the microphone…" : "Listening…"}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="dictation-cancel"
              aria-label="Cancel dictation"
              onClick={dictation.cancel}
              className={cn(ACTION, "text-muted-foreground hover:bg-accent hover:text-foreground")}
            >
              Cancel
              <kbd className="hidden font-sans text-[11px] text-muted-foreground md:inline">Esc</kbd>
            </button>
            <button
              type="button"
              data-testid="dictation-done"
              aria-label="Insert dictation"
              onClick={dictation.done}
              disabled={phase !== "recording"}
              className={cn(
                ACTION,
                "bg-foreground text-background hover:bg-foreground/90 disabled:opacity-50",
              )}
            >
              Done
              <kbd className="hidden font-sans text-[11px] opacity-70 md:inline">↵</kbd>
            </button>
          </span>
        </div>
      ) : phase === "transcribing" ? (
        <div
          data-testid="dictation-transcribing"
          className={cn("flex items-center gap-2 px-3 pt-2.5 text-[12.5px] text-muted-foreground", className)}
        >
          <Spinner className="size-3.5" />
          Transcribing…
        </div>
      ) : null}
    </>
  );
}
