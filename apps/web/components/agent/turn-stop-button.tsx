"use client";

import { CircleStop, Square } from "lucide-react";
import { createContext, type RefObject, useContext } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { type TurnStopTarget, turnStopShown, useStopTurn, useTurnStops } from "@/lib/agent-queries";
import { cn } from "@/lib/utils";

/** Local to the initiating chat, even when the dock and the main pane both have a composer. */
export const TurnStopFocus = createContext<RefObject<{ focus(): void } | null> | null>(null);

/**
 * Stop for a running bot turn (07.23 D-09, A3; UI-SPEC § 5.3, § 8). One press sends one POST and nothing else: no
 * confirmation (it ends work, it deletes nothing) and no destructive styling. While the POST runs the button is
 * disabled and says "Stopping…"; once the server answered it turns into "Stopped" for 3 s and the surrounding live
 * region announces "{Agent} stopped."; a turn that had already finished (409) makes it go silently; an error toasts
 * "Couldn't stop {Agent}. Try again." and the button returns. The state lives in the query cache (`turnStopMutation`),
 * so it survives the server's `agent.turn_stopped` removing the typer first. The API decides every press (P3).
 *
 * `hit="after"` keeps the button 24 px tall where its line must not grow (an inline activity indicator) and gives
 * it a 44 px touch area below 1024 through an `after:` box instead.
 */
export function TurnStopButton({
  target,
  hit = "grow",
  className,
}: {
  target: TurnStopTarget;
  hit?: "grow" | "after";
  className?: string;
}) {
  const composer = useContext(TurnStopFocus);
  const stops = useTurnStops();
  const stop = useStopTurn(target);
  const entry = stops[target.eventId];
  if (entry && !turnStopShown(entry, Date.now())) return null;
  if (entry?.phase === "stopped") {
    return (
      <span
        data-testid="turn-stopped"
        data-event-id={target.eventId}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 px-1.5 font-medium text-foreground",
          className,
        )}
      >
        <CircleStop aria-hidden className="size-3 shrink-0" />
        <span aria-hidden>Stopped</span>
        <span className="sr-only">{target.agentName} stopped.</span>
      </span>
    );
  }
  const pending = entry?.phase === "pending" || stop.isPending;
  return (
    <Button
      type="button"
      variant="ghost"
      data-testid="turn-stop"
      data-event-id={target.eventId}
      data-state={pending ? "pending" : "idle"}
      aria-label={`Stop ${target.agentName}`}
      title={`Stop ${target.agentName}`}
      aria-busy={pending || undefined}
      disabled={pending}
      onClick={(event) => {
        // One POST per press. A keyboard activation loses its target when the button disappears.
        if (pending) return;
        if (event.detail === 0) composer?.current?.focus();
        stop.mutate();
      }}
      className={cn(
        "h-6 shrink-0 gap-1 px-1.5 font-medium text-[12px] text-foreground",
        hit === "grow"
          ? "max-lg:h-11 max-lg:px-3"
          : "relative max-lg:after:absolute max-lg:after:-inset-x-1 max-lg:after:-inset-y-2.5",
        className,
      )}
    >
      {pending ? <Spinner className="size-3" /> : <Square aria-hidden className="size-3" />}
      {pending ? "Stopping…" : "Stop"}
    </Button>
  );
}
