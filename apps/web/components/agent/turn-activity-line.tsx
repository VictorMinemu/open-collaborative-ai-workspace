"use client";

import type { Typer } from "@/components/chat/typing";
import { type TurnStopTarget, turnEnded, turnStopShown, useTurnStops } from "@/lib/agent-queries";
import { cn } from "@/lib/utils";
import { agentColorVar } from "./model";
import { TurnStopButton } from "./turn-stop-button";

/**
 * "● Working… · Stop" while an agent's turn runs in a chat (07.23 D-09, A3; UI-SPEC § 5.3, § 7.3, § 7.7). Shown from an
 * `agent.typing` that names its turn (`eventId`) until the reply lands, `agent.turn_stopped` arrives or the typing TTL
 * expires; a turn this browser stopped hides at once and the line shows "Stopped" for 3 s instead. The detailed step
 * stays in the message list's live row. A polite status: it announces "Working…" once per turn and "{Agent} stopped."
 *
 * Variants: `line` under the chat title (the header from 1024 px), `strip` under a header (the chat header below 1024,
 * the dock), `inline` after the agent's name in the window's caption.
 */

export type TurnActivityVariant = "line" | "strip" | "inline";

/** Pure: the turn the line is about (a running one first, else one this browser is stopping or just stopped). */
export function activityTurn(
  typers: readonly Typer[],
  stops: ReturnType<typeof useTurnStops>,
  where: { conversationId: string; threadRootId: string | null; agentName: string },
  now: number,
): TurnStopTarget | null {
  const running = typers.find(
    (t) =>
      t.kind === "agent" &&
      !!t.eventId &&
      t.threadRootId === where.threadRootId &&
      !turnEnded(stops, t.eventId),
  );
  if (running?.eventId) {
    return {
      eventId: running.eventId,
      conversationId: where.conversationId,
      threadRootId: where.threadRootId,
      agentName: where.agentName,
    };
  }
  const recent = Object.values(stops).find(
    (e) =>
      e.conversationId === where.conversationId &&
      e.threadRootId === where.threadRootId &&
      turnStopShown(e, now),
  );
  return recent ?? null;
}

const FRAME: Record<TurnActivityVariant, string> = {
  line: "-mt-0.5 flex min-w-0 items-center gap-2 px-1 text-[12px] text-muted-foreground leading-4",
  strip: "flex h-11 shrink-0 items-center gap-2 border-b bg-muted/40 px-4 text-[13px] text-muted-foreground",
  inline: "inline-flex min-w-0 items-center gap-1.5",
};

export function TurnActivityLine({
  conversationId,
  threadRootId = null,
  agent,
  typers,
  canStop,
  variant,
  className,
}: {
  conversationId: string;
  threadRootId?: string | null;
  agent: { name: string; color: string };
  typers: readonly Typer[];
  /** `canStopTurn` for the viewer; the owner of an agent chat always may. */
  canStop: boolean;
  variant: TurnActivityVariant;
  className?: string;
}) {
  const stops = useTurnStops();
  const turn = activityTurn(
    typers,
    stops,
    { conversationId, threadRootId, agentName: agent.name },
    Date.now(),
  );
  if (!turn) return null;
  const entry = stops[turn.eventId];
  const stopped = entry?.phase === "stopped";
  const offerStop = canStop || !!entry;
  const Root = variant === "inline" ? "span" : "div";
  return (
    <Root
      role="status"
      aria-live="polite"
      data-testid="agent-activity"
      data-variant={variant}
      data-event-id={turn.eventId}
      className={cn(FRAME[variant], className)}
    >
      {variant === "inline" ? <span aria-hidden>·</span> : null}
      {stopped ? null : (
        <>
          {variant === "inline" ? null : (
            <span
              aria-hidden
              style={{ backgroundColor: agentColorVar(agent.color) }}
              className="size-1.5 shrink-0 animate-pulse rounded-full motion-reduce:animate-none"
            />
          )}
          <span className="truncate">Working…</span>
        </>
      )}
      {offerStop ? (
        <>
          {variant !== "strip" && !stopped ? <span aria-hidden="true">·</span> : null}
          <TurnStopButton
            target={turn}
            hit={variant === "inline" ? "after" : "grow"}
            className={variant === "strip" ? "ml-auto" : undefined}
          />
        </>
      ) : null}
    </Root>
  );
}
