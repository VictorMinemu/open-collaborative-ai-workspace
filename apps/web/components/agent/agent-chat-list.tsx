"use client";

import { type AgentChatSummary, agentChatEmojiGlyph, type PersonalAgent } from "@ocw/contracts";
import { SquarePen } from "lucide-react";
import Link from "next/link";
import { useMemo } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useAgentChatRows } from "@/lib/agent-queries";
import { cn } from "@/lib/utils";
import { agentChatPath, agentColorVar, chatTitle, newAgentChatPath, newestFirst, rowTime } from "./model";

/**
 * The chat list of one agent (UI-SPEC § 4.1, § 4.3, § 4.6; D-05 foundation): New chat, then every chat newest activity
 * first (the Pinned and date groups, the row menu and search expand this in plans 21, 28 and 29). The rows of all
 * groups live in one `<nav aria-label="Chats with {Agent}">`; the open one is `aria-current="page"`.
 */
export function AgentChatList({
  agent,
  activeChatId,
}: {
  agent: Pick<PersonalAgent, "id" | "name" | "color" | "status">;
  activeChatId: string | null;
}) {
  const { query, pinned, chats } = useAgentChatRows(agent.id);
  const rows = useMemo(() => newestFirst(pinned, chats), [pinned, chats]);
  const now = Date.now();
  const canStart = agent.status !== "disabled";

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-chat-list">
      {canStart ? (
        query.isPending ? (
          <Skeleton className="mx-2 mt-2 h-9 max-lg:h-11" />
        ) : (
          <Link
            href={newAgentChatPath(agent.id)}
            data-testid="agent-new-chat"
            className={cn(
              buttonVariants({ variant: "outline" }),
              "mx-2 mt-2 h-9 justify-start gap-2 max-lg:h-11",
            )}
          >
            <SquarePen />
            New chat
          </Link>
        )
      ) : null}

      <div className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-3">
        {query.isPending ? (
          <div className="grid gap-px" aria-hidden>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-9 max-md:h-14" />
            ))}
          </div>
        ) : query.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3">
            <span className="text-[13px] text-muted-foreground">Couldn't load your chats.</span>
            <Button size="sm" variant="outline" className="max-lg:h-11" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : rows.length === 0 ? (
          <p
            data-testid="agent-chats-empty"
            className="rounded-lg border border-dashed px-4 py-6 text-center text-[13px] text-muted-foreground"
          >
            No chats yet. Start one with New chat — only you can read it.
          </p>
        ) : (
          <>
            <nav aria-label={`Chats with ${agent.name}`}>
              <div className="grid gap-px">
                {rows.map((c) => (
                  <AgentChatRow
                    key={c.id}
                    chat={c}
                    agentColor={agent.color}
                    active={c.id === activeChatId}
                    now={now}
                  />
                ))}
              </div>
            </nav>
            {query.hasNextPage ? (
              <div className="flex justify-center pt-2">
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="agent-chats-more"
                  className="max-lg:h-11"
                  disabled={query.isFetchingNextPage}
                  onClick={() => void query.fetchNextPage()}
                >
                  {query.isFetchingNextPage ? <Spinner /> : null}
                  Load more
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * One chat (UI-SPEC § 4.3): emoji, title (bold while unread), one dot (working wins over unread, in the agent's
 * colour) and the time. Every state is also a word for screen readers (N5); the visible time is hidden from them in
 * favour of the full date.
 */
function AgentChatRow({
  chat,
  agentColor,
  active,
  now,
}: {
  chat: AgentChatSummary;
  agentColor: string;
  active: boolean;
  now: number;
}) {
  const title = chatTitle(chat);
  const time = rowTime(chat.lastActivityAt, now);
  const dot = chat.running ? "working" : chat.unread ? "unread" : null;
  return (
    <div
      data-testid="agent-chat-row"
      data-chat-id={chat.id}
      data-unread={chat.unread ? "true" : "false"}
      data-pinned={chat.pinnedAt ? "true" : "false"}
      data-running={chat.running ? "true" : "false"}
      className={cn(
        "group/row flex items-center rounded-md transition-colors",
        active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-sidebar-accent/60",
      )}
    >
      <Link
        href={agentChatPath(chat.agentId, chat.id)}
        aria-current={active ? "page" : undefined}
        className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11 max-md:min-h-14"
      >
        <span
          aria-hidden
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-[15px] leading-none"
        >
          {agentChatEmojiGlyph(chat.emoji)}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-[14px] leading-5",
            chat.unread ? "font-semibold text-foreground" : "text-foreground/90",
          )}
        >
          {title}
        </span>
        {dot ? (
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              dot === "working" && "animate-pulse motion-reduce:animate-none",
            )}
            style={{ backgroundColor: agentColorVar(agentColor) }}
          />
        ) : null}
        <span className="sr-only">
          {chat.unread ? ", unread" : ""}
          {chat.running ? ", working" : ""}
          {chat.pinnedAt ? ", pinned" : ""}
          {`, ${time.full}`}
        </span>
        <time
          aria-hidden
          dateTime={chat.lastActivityAt}
          title={time.full}
          className="shrink-0 text-[12px] text-muted-foreground tabular-nums"
        >
          {time.short}
        </time>
      </Link>
    </div>
  );
}
