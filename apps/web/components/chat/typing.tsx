"use client";

import type { AgentTypingEvent } from "@ocw/contracts";
import { Fragment, useCallback, useEffect, useState } from "react";
import { TurnStopButton } from "@/components/agent/turn-stop-button";
import {
  type TurnStops,
  type TurnStopTarget,
  turnEnded,
  turnStopShown,
  useTurnStops,
} from "@/lib/agent-queries";
import { cn } from "@/lib/utils";

export interface Typer {
  kind: "user" | "agent";
  id: string;
  name: string;
  /** null = typing at channel level. */
  threadRootId: string | null;
  /** An agent's running turn (`agent.typing.eventId`, 07.23 R7): Stop targets it; null from an older server. */
  eventId?: string | null;
  /** The person whose message started that turn (07.23 R7), for `canStopTurn`. */
  requesterUserId?: string | null;
  expiresAt: number;
}

const USER_TTL = 5_000;
const AGENT_TTL = 12_000;

/** An `agent.typing` frame as a typer: the turn it belongs to and who started it travel with it (07.23 D-09). */
export function agentTyper(d: AgentTypingEvent): Omit<Typer, "expiresAt"> {
  return {
    kind: "agent",
    id: d.agentId,
    name: d.displayName,
    threadRootId: d.threadRootId,
    eventId: d.eventId ?? null,
    requesterUserId: d.requesterUserId ?? null,
  };
}

/** Pure: the typers after one typing ping (the author's entry is replaced and moved last, with a fresh TTL). */
export function touchTypers(prev: readonly Typer[], t: Omit<Typer, "expiresAt">, now: number): Typer[] {
  const expiresAt = now + (t.kind === "agent" ? AGENT_TTL : USER_TTL);
  return [...prev.filter((x) => !(x.kind === t.kind && x.id === t.id)), { ...t, expiresAt }];
}

/** Pure: the typers once a turn stopped (`agent.turn_stopped`); the same array when no typer ran that turn. */
export function withoutTurn<T extends readonly Typer[]>(prev: T, eventId: string): T {
  return prev.some((x) => x.eventId === eventId)
    ? (prev.filter((x) => x.eventId !== eventId) as unknown as T)
    : prev;
}

/**
 * Live "X is typing" state for one conversation, fed by ephemeral `user.typing` / `agent.typing`; an
 * `agent.turn_stopped` drops that turn's typer at once (`stopTurn`, 07.23 D-09).
 */
export function useTypers() {
  const [typers, setTypers] = useState<Typer[]>([]);

  useEffect(() => {
    if (typers.length === 0) return;
    const t = setInterval(() => {
      const now = Date.now();
      setTypers((prev) => {
        const next = prev.filter((x) => x.expiresAt > now);
        return next.length === prev.length ? prev : next;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [typers.length]);

  const touch = useCallback((t: Omit<Typer, "expiresAt">) => {
    setTypers((prev) => touchTypers(prev, t, Date.now()));
  }, []);

  /** `agent.turn_stopped`: the turn's typer goes now, not at its TTL. */
  const stopTurn = useCallback((eventId: string) => {
    setTypers((prev) => withoutTurn(prev, eventId));
  }, []);

  /** A message from this author arrived: they are done typing. */
  const clear = useCallback((kind: string, id: string | null) => {
    setTypers((prev) => {
      const next = prev.filter((x) => !(x.kind === kind && x.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, []);

  return { typers, touch, clear, stopTurn };
}

export function typingLabel(typers: Typer[], inThreadHint = false): string | null {
  if (typers.length === 0) return null;
  const names = typers.map((t) => t.name);
  const verb = inThreadHint && typers.every((t) => t.threadRootId) ? "replying in a thread" : "typing";
  if (names.length === 1) return `${names[0]} is ${verb}`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are ${verb}`;
  return "Several people are typing";
}

export function TypingDots({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-[3px]", className)} aria-hidden>
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="chat-typing-dot size-[5px] rounded-full bg-current"
          style={{ animationDelay: `${i * 0.16}s` }}
        />
      ))}
    </span>
  );
}

/**
 * Stop in the typing line (07.23 D-09, UI-SPEC § 8): where the line is (a conversation's main list or one thread), who
 * may stop which turn (`canStopTurn`), and the turns whose Stop sits on their live activity row instead (never both).
 * Absent = no Stop here (the Agent section, the dock and the window: their header carries it).
 */
export interface TypingStop {
  conversationId: string;
  /** null = the conversation's main list; a thread's typers are stopped from that thread. */
  threadRootId: string | null;
  canStop: (t: Typer) => boolean;
  onLiveRow?: ReadonlySet<string>;
}

/**
 * Pure: the Stops the typing line shows, in the typers' order: one per agent turn the viewer may stop here, then any
 * turn this browser is stopping or just stopped whose typer already left (its "Stopping…" or 3 s "Stopped").
 */
export function typingStopTargets(
  typers: readonly Typer[],
  stops: TurnStops,
  stop: TypingStop,
  now: number,
): TurnStopTarget[] {
  const out: TurnStopTarget[] = [];
  const seen = new Set<string>();
  for (const t of typers) {
    if (t.kind !== "agent" || !t.eventId || t.threadRootId !== stop.threadRootId) continue;
    if (turnEnded(stops, t.eventId) || stop.onLiveRow?.has(t.eventId) || !stop.canStop(t)) continue;
    seen.add(t.eventId);
    out.push({
      eventId: t.eventId,
      conversationId: stop.conversationId,
      threadRootId: stop.threadRootId,
      agentName: t.name,
    });
  }
  for (const e of Object.values(stops)) {
    if (seen.has(e.eventId) || stop.onLiveRow?.has(e.eventId)) continue;
    if (e.conversationId !== stop.conversationId || e.threadRootId !== stop.threadRootId) continue;
    if (turnStopShown(e, now)) out.push(e);
  }
  return out;
}

/**
 * Shared chats reserve the typing line. A private chat uses its composer inset and only shows the fallback. With `stop`, "{Agent} is typing… · Stop" for
 * each agent the viewer may stop (§ 8); a turn this browser stopped leaves the line at once.
 */
export function TypingIndicator({
  typers,
  inThreadHint,
  privateChat,
  stop,
}: {
  typers: readonly Typer[];
  inThreadHint?: boolean;
  privateChat?: {
    inset: string;
    live: readonly { agentId: string; eventId: string }[];
  };
  stop?: TypingStop;
}) {
  const stops = useTurnStops();
  const shown = typers.filter((t) => !turnEnded(stops, t.eventId));
  // Earlier servers have no event id. Only then match by agent in this private conversation.
  const fallback = privateChat
    ? shown.filter(
        (t) =>
          t.kind !== "agent" ||
          !privateChat.live.some((row) => (t.eventId ? row.eventId === t.eventId : row.agentId === t.id)),
      )
    : shown;
  const label =
    privateChat && fallback.length === 1 && fallback[0]?.kind === "agent"
      ? "Typing"
      : typingLabel(fallback, inThreadHint);
  const targets = stop ? typingStopTargets(shown, stops, stop, Date.now()) : [];
  return (
    <div
      data-testid="typing-indicator"
      aria-live="polite"
      className={cn(
        "flex min-h-6 shrink-0 items-center gap-2 text-muted-foreground text-xs",
        privateChat ? [privateChat.inset, "pb-2 empty:min-h-0 empty:pb-0"] : "px-4 sm:px-5",
        targets.length > 0 && "max-lg:min-h-11",
      )}
    >
      {label ? (
        <>
          <TypingDots className={fallback.some((t) => t.kind === "agent") ? "text-primary" : ""} />
          <span className="min-w-0 truncate">
            <span className="font-medium text-foreground/80">{label}</span>…
          </span>
        </>
      ) : null}
      {targets.map((target, i) => (
        <Fragment key={target.eventId}>
          {label || i > 0 ? <span aria-hidden="true">·</span> : null}
          <TurnStopButton target={target} hit="grow" />
        </Fragment>
      ))}
    </div>
  );
}
