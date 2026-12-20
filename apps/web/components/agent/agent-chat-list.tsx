"use client";

import type { AgentChatSummary, PersonalAgent } from "@ocw/contracts";
import { SquarePen } from "lucide-react";
import Link from "next/link";
import { type FocusEvent, type RefObject, useId, useLayoutEffect, useMemo, useRef } from "react";
import { useMinuteClock } from "@/components/chat/views/all-view";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useToastClearance } from "@/hooks/use-toast-clearance";
import { useAgentChatRows } from "@/lib/agent-queries";
import { type AiChatGroupKey, groupAiChats } from "@/lib/ai-chat-groups";
import { cn } from "@/lib/utils";
import { AgentChatRow } from "./agent-chat-row";
import {
  AgentChatSearch,
  AgentChatSearchResults,
  closeAgentSearch,
  onSearchShortcut,
  useAgentSearch,
} from "./agent-chat-search";
import { FixedEntries, useAgentFixedEntries } from "./fixed-entries";
import { useListReturn } from "./list-return";
import { newAgentChatPath, newestFirst, splitPinned } from "./model";

/** One group of the list: Pinned, then the date groups, then Archived while search browses the archive. */
export interface AgentChatSection {
  key: "pinned" | AiChatGroupKey | "archived";
  label: string;
  chats: AgentChatSummary[];
}

/**
 * The list's groups (UI-SPEC § 4.1, D-05): Pinned (newest pin first, absent when none), then Today / Previous 7 days /
 * Older over the unpinned chats, newest activity first, empty groups left out. Every loaded row counts once; archived
 * rows are left out (an optimistic archive hides the row before the refetch), and a row is pinned by its own
 * `pinnedAt`, so an optimistic pin or unpin moves it at once.
 */
export function agentChatSections(
  pinned: readonly AgentChatSummary[],
  chats: readonly AgentChatSummary[],
  now: number,
): AgentChatSection[] {
  const live = newestFirst(pinned, chats).filter((c) => !c.archived);
  const split = splitPinned(live);
  const groups: AgentChatSection[] = groupAiChats<AgentChatSummary>(split.rest, now);
  return split.pinned.length > 0
    ? [{ key: "pinned", label: "Pinned", chats: split.pinned }, ...groups]
    : groups;
}

// The interview acknowledgement can remain visible on return to the list.
// Measure the real link when it mounts, including after a loading or search row.
function NewChatLink({ agentId }: { agentId: string }) {
  const link = useRef<HTMLAnchorElement>(null);
  useToastClearance(link, "top");
  return (
    <Link
      ref={link}
      href={newAgentChatPath(agentId)}
      data-testid="agent-new-chat"
      className={cn(buttonVariants({ variant: "outline" }), "mx-2 mt-2 h-9 justify-start gap-2 max-lg:h-11")}
    >
      <SquarePen />
      New chat
    </Link>
  );
}

/**
 * The chat list of one agent (UI-SPEC § 4.1-4.3, § 4.6; D-05, D-11): New chat, the fixed entries (07.24 D-01: Approvals
 * first, above the list's loading, error and empty states, hidden only while search is open), Pinned, the date groups, then Load more while the API has older chats. The rows of all groups live in one
 * `<nav aria-label="Chats with {Agent}">`, each group a `<section>` labelled by its heading; the open chat is
 * `aria-current="page"`. Live updates come from the section's `useAgentChatsLive` (`agent_chat.updated` refetches the
 * pages), and the focused row keeps focus when it moves group. The row menu is plan 28.
 *
 * Search (UI-SPEC § 4.5, U-4): while open, the search row replaces New chat; a settled query replaces the groups with
 * the results; an empty query with Include archived on adds a final Archived group with every archived chat (the way to
 * browse the archive). `/` with focus in the column opens search.
 */
export function AgentChatList({
  agent,
  activeChatId,
}: {
  agent: Pick<PersonalAgent, "id" | "name" | "color" | "status">;
  activeChatId: string | null;
}) {
  const { query, pinned, chats } = useAgentChatRows(agent.id);
  const now = useMinuteClock();
  const search = useAgentSearch(agent.id);
  const searching = search.open && search.debounced !== "";
  const browseArchive = search.open && search.archived && !searching;
  const archived = useAgentChatRows(agent.id, { archived: true, enabled: browseArchive });
  const sections = useMemo(() => {
    const live = agentChatSections(pinned, chats, now);
    if (!browseArchive) return live;
    const rows = archivedSection(archived.pinned, archived.chats);
    return rows ? [...live, rows] : live;
  }, [pinned, chats, now, browseArchive, archived.pinned, archived.chats]);
  const canStart = agent.status !== "disabled";
  const baseId = useId();
  const navRef = useRef<HTMLElement>(null);
  const keepFocus = useKeepRowFocus(navRef);
  const fixedEntries = useAgentFixedEntries(agent.id);
  const origin = useListReturn(
    agent.id,
    query.isPending || (browseArchive && archived.query.isPending),
    query.isError,
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: `/` from the column's own controls (rows, buttons) opens search; the container itself does nothing
    <div
      className="flex min-h-0 flex-1 flex-col"
      ref={origin.ref}
      onClickCapture={origin.onClickCapture}
      data-testid="agent-chat-list"
      onKeyDown={onSearchShortcut(agent.id)}
    >
      {search.open ? (
        <AgentChatSearch agent={agent} onClose={closeAgentSearch} />
      ) : canStart ? (
        query.isPending ? (
          <Skeleton className="mx-2 mt-2 h-9 max-lg:h-11" />
        ) : (
          <NewChatLink agentId={agent.id} />
        )
      ) : null}

      <div
        ref={origin.scroller}
        data-agent-scroll=""
        className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-[max(.75rem,env(safe-area-inset-bottom))]"
      >
        {/* The shortcuts sit above whatever the chats query shows (UI-SPEC § 1, R2); search results replace them. */}
        {search.open ? null : <FixedEntries entries={fixedEntries} />}
        {searching ? (
          <AgentChatSearchResults agent={agent} activeChatId={activeChatId} now={now} />
        ) : query.isPending ? (
          <div className="grid gap-px pt-2" aria-hidden>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-9 max-md:h-14" />
            ))}
          </div>
        ) : query.isError ? (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3">
            <span className="text-[13px] text-muted-foreground">Couldn't load your chats.</span>
            <Button size="sm" variant="outline" className="max-lg:h-11" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : (
          <>
            {sections.length === 0 ? (
              <p
                data-testid="agent-chats-empty"
                className="mt-2 rounded-lg border border-dashed px-4 py-6 text-center text-[13px] text-muted-foreground"
              >
                No chats yet. Start one with New chat — only you can read it.
              </p>
            ) : (
              <nav
                ref={navRef}
                aria-label={`Chats with ${agent.name}`}
                onFocus={keepFocus.onFocus}
                onBlur={keepFocus.onBlur}
              >
                {sections.map((s) => {
                  const labelId = `${baseId}-${s.key}`;
                  return (
                    <section
                      key={s.key}
                      aria-labelledby={labelId}
                      data-testid="agent-chat-group"
                      data-group={s.key}
                    >
                      <h2
                        id={labelId}
                        className="px-2.5 pt-3 pb-1 font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wider"
                      >
                        {s.label}
                      </h2>
                      <div className="grid gap-px">
                        {s.chats.map((c) => (
                          <AgentChatRow
                            key={c.id}
                            row={c}
                            agent={agent}
                            active={c.id === activeChatId}
                            now={now}
                          />
                        ))}
                      </div>
                      {s.key === "archived" && archived.query.hasNextPage ? (
                        <div className="flex justify-center pt-2">
                          <Button
                            variant="outline"
                            size="sm"
                            data-testid="agent-archived-more"
                            className="max-lg:h-11"
                            disabled={archived.query.isFetchingNextPage}
                            onClick={() => void archived.query.fetchNextPage()}
                          >
                            {archived.query.isFetchingNextPage ? <Spinner /> : null}
                            Load more
                          </Button>
                        </div>
                      ) : null}
                    </section>
                  );
                })}
              </nav>
            )}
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
 * The Archived group (U-4): every loaded archived chat, newest activity first. A row unarchived from it (optimistic)
 * leaves at once; absent when there is none.
 */
export function archivedSection(
  pinned: readonly AgentChatSummary[],
  chats: readonly AgentChatSummary[],
): AgentChatSection | null {
  const rows = newestFirst(pinned, chats).filter((c) => c.archived);
  return rows.length > 0 ? { key: "archived", label: "Archived", chats: rows } : null;
}

/**
 * Keeps keyboard focus on a row that moves group under a live update (UI-SPEC § 4.6): React mounts a row that changes
 * section anew, so the focused link would drop to `<body>`. The nav remembers which chat holds focus and, after a
 * commit that lost it, focuses that chat's link again. Focus that the person moved elsewhere is never pulled back: a
 * blur whose element is still in the page forgets the chat.
 */
function useKeepRowFocus(navRef: RefObject<HTMLElement | null>) {
  const focused = useRef<string | null>(null);

  useLayoutEffect(() => {
    const chatId = focused.current;
    const nav = navRef.current;
    if (!chatId || !nav) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const link = nav.querySelector<HTMLElement>(
      `[data-testid="agent-chat-row"][data-chat-id="${CSS.escape(chatId)}"] a`,
    );
    if (link) link.focus({ preventScroll: true });
    else focused.current = null;
  });

  return {
    onFocus: (e: FocusEvent<HTMLElement>) => {
      const row = e.target.closest<HTMLElement>('[data-testid="agent-chat-row"]');
      focused.current = row?.dataset.chatId ?? null;
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      const target = e.target;
      // After the event: a removed element (the row moved group) keeps the memory; a real move of focus clears it.
      queueMicrotask(() => {
        if (target.isConnected && !navRef.current?.contains(document.activeElement)) focused.current = null;
      });
    },
  };
}
