"use client";

import type { Message } from "@ocw/contracts";
import { type Ref, useRef } from "react";
import { Routines } from "@/components/agent/background/routines";
import { AgentCardView } from "@/components/chat/agent-card";
import { Markdown } from "@/components/markdown/markdown";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { leadSize, repeatsLead, type StageView } from "./stage-model";

/**
 * Phase 35 (D-03, UI-SPEC § 1.4, § 2.2): one interview step on the stage, in this order: at most two earlier agent
 * lines, the lead, the echo of the owner's unanswered message (with Retry after a failed send), the typing and activity
 * lines while the agent works, every card of the step, the routines disclosure and "See {n} earlier messages" (focus runs
 * lead → cards → earlier, § Accessibility). There is no skip (D-16): nothing on the stage ends the interview.
 *
 * Cards are never forked (D-03, T-35-07-01): each card message renders `AgentCardView` exactly as `MessageList` calls
 * it, so a decision taken here is the card's own hash-bound call. Agent text goes through the shared `Markdown` only;
 * the echo is plain text (T-35-07-03).
 */

export interface StageStepCopy {
  earlier: string;
  echo: string;
  echoFailed: string;
  echoRetry: string;
  typing: string;
}

export interface StageEcho {
  body: string;
  failed: boolean;
  onRetry?: (() => void) | undefined;
}

const STEP_IN = "motion-safe:animate-[ocw-stage-in_500ms_ease-out_both]";
const LINE_IN = "motion-safe:animate-[ocw-fog-in_200ms_ease-out_both]";
const STAGGER_MS = 100;
const STAGGER_CAP_MS = 300;
/**
 * A card that repeats the lead (35-18): its own title becomes visually hidden, so the question shows once on the stage
 * while the card keeps its accessible name (`aria-labelledby` on that title). `AgentCardView` itself is unchanged.
 */
const HIDE_REPEATED_TITLE = "[&_[data-testid=agent-card-title]]:sr-only";

/** The title a card shows: a question card's question, else its title (as `AgentCardView` renders `agent-card-title`). */
function visibleTitle(card: NonNullable<Message["card"]>): string {
  return (card.kind === "question" ? card.question?.question : null) ?? card.title;
}

/** Fills `{agent}`, `{n}` and `{text}` in one pass; a value is plain text and is never re-read as a placeholder. */
function fill(template: string, vars: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{([a-z]+)\}/g, (whole, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : whole,
  );
}

/** A lead's text as a screen reader should hear it: Markdown syntax and link targets removed. */
export function plainText(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d{1,9}[.)]\s+)/gm, "")
    .replace(/[`*_~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** `AgentCardView`'s props for a card message, built the way `MessageList`'s row builds them in a private chat. */
function cardProps(message: Message) {
  const author = message.author ?? {
    kind: message.authorKind,
    id: message.authorId,
    displayName: "Unknown",
    avatarUrl: null,
  };
  const isBot = author.kind === "agent";
  return {
    privateConversationId: isBot ? message.conversationId : undefined,
    workMessage: message,
    messageId: message.id,
    summary: message.body,
    authorName: author.displayName,
    ...(isBot && author.id
      ? { author: { id: author.id, name: author.displayName, avatarUrl: author.avatarUrl } }
      : {}),
  };
}

/**
 * The entry delay of each card: on a step change the cards follow the lead 100 ms apart (capped at 300 ms); a card that
 * arrives later in the same step enters alone, at once, and nothing already shown replays (§ 2.2).
 */
function useCardDelays(leadId: string | null, cardIds: readonly string[]): Map<string, number> {
  const memo = useRef<{ leadId: string | null; delays: Map<string, number> }>({
    leadId: null,
    delays: new Map(),
  });
  if (memo.current.leadId !== leadId) {
    memo.current = {
      leadId,
      delays: new Map(cardIds.map((id, i) => [id, Math.min((i + 1) * STAGGER_MS, STAGGER_CAP_MS)])),
    };
  } else {
    for (const id of cardIds) if (!memo.current.delays.has(id)) memo.current.delays.set(id, 0);
  }
  return memo.current.delays;
}

export function StageStep({
  view,
  agentId,
  agentName,
  copy,
  typing,
  activity,
  echo,
  running,
  onOpenConversation,
  leadRef,
}: {
  view: StageView<Message>;
  agentId: string;
  agentName: string;
  copy: StageStepCopy;
  typing: boolean;
  /** The running turn's API-authored activity label, or null. */
  activity: string | null;
  echo: StageEcho | null;
  running: boolean;
  onOpenConversation: () => void;
  leadRef?: Ref<HTMLDivElement>;
}) {
  const lead = view.lead;
  const size = lead ? leadSize(lead.body) : "body";
  const delays = useCardDelays(
    lead?.id ?? null,
    view.cards.map((c) => c.id),
  );

  return (
    <div data-testid="stage-step" className="flex flex-col">
      {view.earlier.length > 0 ? (
        <div className="mb-4 flex flex-col gap-2">
          {view.earlier.map((m) => (
            <div key={m.id} data-testid="stage-earlier-line" className="text-muted-foreground">
              <Markdown text={m.body} className="text-base text-inherit leading-relaxed [&_p]:text-inherit" />
            </div>
          ))}
        </div>
      ) : null}
      {lead ? (
        <div
          key={lead.id}
          ref={leadRef}
          data-testid="stage-lead"
          data-size={size}
          className={cn(
            "transition-colors duration-200",
            typing || echo ? "text-muted-foreground" : "text-foreground",
            STEP_IN,
          )}
        >
          <Markdown
            text={lead.body}
            className={cn(
              "text-inherit",
              size === "display"
                ? "text-[26px] leading-[1.25] font-normal tracking-tight text-pretty wrap-anywhere sm:text-[32px] [&_p]:text-inherit"
                : "max-w-prose text-base leading-relaxed text-pretty wrap-anywhere",
            )}
          />
        </div>
      ) : null}
      {echo ? (
        <div data-testid="stage-echo-row" className={cn("mt-4 flex flex-col gap-1", LINE_IN)}>
          <p data-testid="stage-echo" className="line-clamp-2 text-muted-foreground text-sm leading-normal">
            {fill(copy.echo, { text: echo.body })}
          </p>
          {echo.failed ? (
            <p className="flex flex-wrap items-center gap-x-2 text-sm leading-normal">
              <span className="text-destructive">{copy.echoFailed}</span>
              {echo.onRetry ? (
                <Button
                  variant="link"
                  data-testid="stage-retry"
                  onClick={echo.onRetry}
                  className="h-11 text-sm lg:h-auto"
                >
                  {copy.echoRetry}
                </Button>
              ) : null}
            </p>
          ) : null}
        </div>
      ) : null}
      {typing ? (
        <p
          role="status"
          data-testid="stage-typing"
          className={cn(
            "flex items-center gap-2 text-muted-foreground text-sm leading-normal",
            echo ? "mt-2" : "mt-4",
            LINE_IN,
          )}
        >
          <Spinner className="size-3.5" />
          {fill(copy.typing, { agent: agentName })}
        </p>
      ) : null}
      {activity ? (
        <p
          data-testid="stage-activity"
          className={cn("mt-1 line-clamp-1 text-muted-foreground text-sm leading-normal", LINE_IN)}
        >
          {activity}
        </p>
      ) : null}
      {view.cards.length > 0 ? (
        <div className="mt-6 flex flex-col gap-4">
          {view.cards.map((m) => {
            if (!m.card) return null;
            const repeats = lead !== null && repeatsLead(lead.body, visibleTitle(m.card));
            return (
              <div
                key={m.id}
                data-testid="stage-card"
                data-repeats-lead={repeats ? "" : undefined}
                className={cn("w-full min-w-0", STEP_IN, repeats && HIDE_REPEATED_TITLE)}
                style={{ animationDelay: `${delays.get(m.id) ?? 0}ms` }}
              >
                <AgentCardView card={m.card} {...cardProps(m)} />
              </div>
            );
          })}
        </div>
      ) : null}
      {running ? (
        <div className="mt-6 w-full max-w-[36rem] [&_details]:mx-0">
          <Routines agentId={agentId} compact />
        </div>
      ) : null}
      {running && view.hiddenEarlier > 0 ? (
        <div className="mt-6 flex flex-wrap items-center gap-2">
          <Button
            variant="link"
            data-testid="stage-earlier"
            onClick={onOpenConversation}
            className="h-11 text-muted-foreground text-sm hover:text-foreground lg:h-9"
          >
            {fill(copy.earlier, { n: view.hiddenEarlier })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
