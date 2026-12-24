"use client";

import type { AgentChatSummary, PersonalAgent } from "@ocw/contracts";
import { type FocusEvent, type RefObject, useId, useLayoutEffect, useMemo, useRef } from "react";
import { useMinuteClock } from "@/components/chat/views/all-view";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useAgentChatRows } from "@/lib/agent-queries";
import { type AiChatGroupKey, groupAiChats } from "@/lib/ai-chat-groups";
import { useInboxByConversation } from "@/lib/inbox-queries";
import { AgentChatRow } from "./agent-chat-row";
import {
  AgentChatSearch,
  AgentChatSearchResults,
  closeAgentSearch,
  onSearchShortcut,
  useAgentSearch,
} from "./agent-chat-search";
import { AgentListHeader } from "./agent-list-header";
import { FixedEntries, useAgentFixedEntries } from "./fixed-entries";
import { useListReturn } from "./list-return";
import { newestFirst, splitPinned } from "./model";

/** One group of the list: Pinned, then the date groups, then Archived while search browses the archive. */
export interface AgentChatSection {
  key: "waiting" | "yesterday" | "pinned" | AiChatGroupKey | "archived";
  label: string;
  chats: AgentChatSummary[];
}

/** Surface outstanding decisions even on older chats. Explicit pins keep their position. */
export function agentChatSections(
  pinned: readonly AgentChatSummary[],
  chats: readonly AgentChatSummary[],
  now: number,
  pending: Readonly<Record<string, number>> = {},
): AgentChatSection[] {
  const live = newestFirst(pinned, chats).filter((c) => !c.archived);
  const split = splitPinned(live);
  const groups: AgentChatSection[] = [];
  if (split.pinned.length) groups.push({ key: "pinned", label: "Pinned", chats: split.pinned });
  const needsDecision = (chat: AgentChatSummary) => (pending[chat.id] ?? 0) > 0;
  const waiting = split.rest.filter(needsDecision);
  if (waiting.length) groups.push({ key: "waiting", label: "Needs you", chats: waiting });
  for (const group of groupAiChats(
    split.rest.filter((chat) => !needsDecision(chat)),
    now,
  )) {
    if (group.key !== "week") {
      groups.push(group);
      continue;
    }
    const yesterday = new Date(now);
    yesterday.setHours(0, 0, 0, 0);
    yesterday.setDate(yesterday.getDate() - 1);
    const previousDay = (chat: AgentChatSummary) => Date.parse(chat.lastActivityAt) >= yesterday.getTime();
    const recent = group.chats.filter(previousDay);
    const rest = group.chats.filter((chat) => !previousDay(chat));
    if (recent.length) groups.push({ key: "yesterday", label: "Yesterday", chats: recent });
    if (rest.length) groups.push({ ...group, chats: rest });
  }
  return groups;
}

/**
 * The chat list of one agent (UI-SPEC § 4.1-4.3, § 4.6; D-05, D-11): New chat, the fixed entries (07.24 D-01: Approvals
 * first, above the list's loading, error and empty states, hidden only while search is open), Pinned, the date groups, then Load more while the API has older chats. The rows of all groups live in one
 * `<nav aria-label="Chats with {Agent}">`, each group a `<section>` labelled by its heading; the open chat is
 * `aria-current="page"`. Live updates come from the section's `useAgentChatsLive` (`agent_chat.updated` refetches the
 * pages), and the focused row keeps focus when it moves group. The row menu is plan 28.
 *
 * Search (UI-SPEC § 4.5, U-4): the search row opens below the persistent header; a settled query replaces the groups with
 * the results; an empty query with Include archived on adds a final Archived group with every archived chat (the way to
 * browse the archive). `/` with focus in the column opens search.
 */
export function AgentChatList({
  agent,
  activeChatId,
}: {
  agent: PersonalAgent;
  activeChatId: string | null;
}) {
  const { query, pinned, chats } = useAgentChatRows(agent.id);
  const now = useMinuteClock();
  const pending = useInboxByConversation();
  const search = useAgentSearch(agent.id);
  const searching = search.open && search.debounced !== "";
  const browseArchive = search.open && search.archived && !searching;
  const archived = useAgentChatRows(agent.id, { archived: true, enabled: browseArchive });
  const sections = useMemo(() => {
    const live = agentChatSections(pinned, chats, now, pending);
    if (!browseArchive) return live;
    const rows = archivedSection(archived.pinned, archived.chats);
    return rows ? [...live, rows] : live;
  }, [pinned, chats, now, pending, browseArchive, archived.pinned, archived.chats]);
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
      <AgentListHeader agent={agent} />
      {search.open ? <AgentChatSearch agent={agent} onClose={closeAgentSearch} /> : null}

      <div
        ref={origin.scroller}
        data-agent-scroll=""
        className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-[max(.75rem,env(safe-area-inset-bottom))]"
      >
        {/* The shortcuts sit above whatever the chats query shows (UI-SPEC § 1, R2); search results replace them. */}
        {search.open ? null : <FixedEntries entries={fixedEntries} returnTarget={origin.returnTarget} />}
        {searching ? (
          <AgentChatSearchResults agent={agent} activeChatId={activeChatId} now={now} />
        ) : query.isPending ? (
          <div className="grid gap-px pt-2" aria-hidden>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-12 max-md:h-14" />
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
                Your chats will appear here.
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
                      <h2 id={labelId} className="px-2.5 pt-3 pb-1 font-medium text-muted-foreground text-xs">
                        {s.label}
                      </h2>
                      <div className="grid grid-cols-1 gap-px">
                        {s.chats.map((c) => (
                          <AgentChatRow
                            key={c.id}
                            row={c}
                            agent={agent}
                            active={c.id === activeChatId}
                            inWaitingGroup={s.key === "waiting"}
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
