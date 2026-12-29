"use client";

import type { AgentChatSummary, PersonalAgent } from "@ocw/contracts";
import { Archive, ArrowLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import {
  type FocusEvent,
  type ReactNode,
  type RefObject,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMinuteClock } from "@/components/chat/views/all-view";
import {
  GroupableRow,
  NewGroupRow,
  SidebarGroupSection,
  SidebarGroupsProvider,
  UngroupedArea,
} from "@/components/shell/sidebar-groups";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useAgentChatRows, useAgentChatsById } from "@/lib/agent-queries";
import { type AiChatGroupKey, groupAiChats } from "@/lib/ai-chat-groups";
import { useInbox } from "@/lib/inbox-queries";
import { useSidebarGroups, useSidebarSections } from "@/lib/sidebar-state";
import { cn } from "@/lib/utils";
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
import { agentPath, chatTitle, newestFirst, splitPinned } from "./model";

/** One group of the list: Pinned, then the date groups, then Archived while search browses the archive. */
export interface AgentChatSection {
  key: "yesterday" | "pinned" | AiChatGroupKey | "archived";
  label: string;
  chats: AgentChatSummary[];
}

/** A decision changes the secondary line, never the date or pin position. */
export function agentChatSections(
  pinned: readonly AgentChatSummary[],
  chats: readonly AgentChatSummary[],
  now: number,
  filter?: Readonly<Record<string, number>>,
): AgentChatSection[] {
  const live = newestFirst(pinned, chats).filter((c) => !c.archived);
  const split = splitPinned(filter ? live.filter((chat) => (filter[chat.id] ?? 0) > 0) : live);
  const groups: AgentChatSection[] = [];
  if (split.pinned.length) groups.push({ key: "pinned", label: "Pinned", chats: split.pinned });
  for (const group of groupAiChats(split.rest, now)) {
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
 * the results; an empty query with Include archived on adds a final Archived group with every archived chat. With search
 * closed, the list ends with the way to the archived chats (`ArchivedChats`). `/` with focus in the column opens search.
 *
 * Every group folds, and the person's own groups come after Pinned (ADR-0159): a chat in one leaves its date (or
 * Pinned) and heads the group while pinned. A folded group keeps the open chat and the ones with something new. The
 * pending filter and the archive show plain, open groups.
 */
export function AgentChatList(props: { agent: PersonalAgent; activeChatId: string | null }) {
  return (
    <SidebarGroupsProvider area="agent" agentId={props.agent.id}>
      <AgentChatListBody {...props} />
    </SidebarGroupsProvider>
  );
}

function AgentChatListBody({ agent, activeChatId }: { agent: PersonalAgent; activeChatId: string | null }) {
  const { query, pinned, chats } = useAgentChatRows(agent.id);
  const now = useMinuteClock();
  const inbox = useInbox();
  const pending = inbox.data?.byConversation;
  const search = useAgentSearch(agent.id);
  const fixedEntries = useAgentFixedEntries(agent.id);
  // This list filters only the current agent. The adjacent inbox still includes every server-authorized
  // decision, even without a chat link or when the chat has not yet been paged in.
  const pendingOnly = !search.open && fixedEntries.some((entry) => entry.id === "approvals" && entry.active);
  const searching = search.open && search.debounced !== "";
  const browseArchive = search.open && search.archived && !searching;
  const archived = useAgentChatRows(agent.id, { archived: true, enabled: browseArchive });
  const grouping = !pendingOnly && !browseArchive;
  const folds = useSidebarSections();
  const { groups: personal, ready: groupsReady } = useSidebarGroups("agent", agent.id);
  const groups = grouping ? personal : NO_GROUPS;
  const grouped = useMemo(() => new Set(groups.flatMap((g) => g.conversationIds)), [groups]);
  // A group's chat may be older than the loaded pages: those are read by id.
  const missing = useMemo(() => {
    if (query.isPending) return [];
    const loaded = new Set([...pinned, ...chats].map((c) => c.id));
    return [...grouped].filter((id) => !loaded.has(id));
  }, [query.isPending, pinned, chats, grouped]);
  const older = useAgentChatsById(agent.id, missing).data;
  const members = useMemo(() => {
    // Each part of the read is a first page of its own, with its own pinned chats.
    const more = missing.length > 0 ? (older?.pages ?? []).flatMap((p) => [...p.pinned, ...p.chats]) : [];
    return newestFirst([...pinned, ...chats], more).filter((c) => grouped.has(c.id) && !c.archived);
  }, [pinned, chats, older, missing, grouped]);
  const sections = useMemo(() => {
    const free = (rows: readonly AgentChatSummary[]) => rows.filter((c) => !grouped.has(c.id));
    const live = agentChatSections(free(pinned), free(chats), now, pendingOnly ? pending : undefined);
    if (!browseArchive) return live;
    const rows = archivedSection(archived.pinned, archived.chats);
    return rows ? [...live, rows] : live;
  }, [pinned, chats, grouped, now, pendingOnly, pending, browseArchive, archived.pinned, archived.chats]);
  const keep = (c: AgentChatSummary) =>
    c.id === activeChatId || c.unread || c.running || (pending?.[c.id] ?? 0) > 0;
  const navRef = useRef<HTMLElement>(null);
  const keepFocus = useKeepRowFocus(navRef);
  const origin = useListReturn(
    agent.id,
    query.isPending || (browseArchive && archived.query.isPending),
    query.isError,
  );

  const pinnedFirst = sections.filter((s) => s.key === "pinned");
  const byDate = sections.filter((s) => s.key !== "pinned");
  const renderRow = (c: AgentChatSummary, dayHeading: boolean) => (
    <GroupableRow key={c.id} chat={{ id: c.id, title: chatTitle(c) }}>
      <AgentChatRow row={c} agent={agent} active={c.id === activeChatId} dayHeading={dayHeading} now={now} />
    </GroupableRow>
  );
  const renderSection = (s: AgentChatSection) => {
    const key = `agent:${s.key}`;
    const open = !grouping || folds.isOpen(key);
    const shown = open ? s.chats : s.chats.filter(keep);
    return (
      <AgentListSection
        key={s.key}
        section={s}
        open={open}
        hidden={s.chats.length - shown.length}
        onToggle={grouping ? () => folds.toggle(key) : null}
      >
        {shown.map((c) => renderRow(c, s.key === "yesterday"))}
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
      </AgentListSection>
    );
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: `/` from the column's own controls (rows, buttons) opens search; the container itself does nothing
    <div
      className="flex min-h-0 flex-1 flex-col"
      ref={origin.ref}
      onClickCapture={origin.onClickCapture}
      data-testid="agent-chat-list"
      data-chat-list-agent={agent.id}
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
        {pendingOnly ? (
          <Link
            href={agentPath(agent.id)}
            data-testid="agent-all-chats"
            className="flex min-h-9 items-center gap-1.5 rounded-lg px-2.5 text-muted-foreground text-xs hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
          >
            <ArrowLeft aria-hidden className="size-3.5" />
            All chats
          </Link>
        ) : null}
        {searching ? (
          <AgentChatSearchResults agent={agent} activeChatId={activeChatId} now={now} />
        ) : query.isPending || !groupsReady || !folds.ready || (pendingOnly && inbox.isPending) ? (
          <div className="grid gap-px pt-2" aria-hidden>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-12 max-md:h-14" />
            ))}
          </div>
        ) : query.isError || (pendingOnly && inbox.isError) ? (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3">
            <span className="text-[13px] text-muted-foreground">Couldn't load your chats.</span>
            <Button
              size="sm"
              variant="outline"
              className="max-lg:h-11"
              onClick={() => void (query.isError ? query : inbox).refetch()}
            >
              Try again
            </Button>
          </div>
        ) : (
          <>
            {sections.length === 0 && groups.length === 0 ? (
              <p
                data-testid="agent-chats-empty"
                className="mt-2 px-4 py-6 text-center text-[13px] text-muted-foreground"
              >
                {pendingOnly ? "No pending chats in this list." : "Your chats will appear here."}
              </p>
            ) : (
              <nav
                ref={navRef}
                aria-label={`Chats with ${agent.name}`}
                onFocus={keepFocus.onFocus}
                onBlur={keepFocus.onBlur}
              >
                {pinnedFirst.map(renderSection)}
                {grouping && (members.length > 0 || groups.length > 0 || sections.length > 0) ? (
                  <div className="mt-2 grid grid-cols-1 gap-1" data-testid="agent-groups">
                    {groups.map((g) => {
                      const inGroup = splitPinned(members.filter((c) => g.conversationIds.includes(c.id)));
                      return (
                        <SidebarGroupSection
                          key={g.id}
                          group={g}
                          rows={[...inGroup.pinned, ...inGroup.rest].map((c) => ({
                            id: c.id,
                            keep: keep(c),
                            node: renderRow(c, false),
                          }))}
                        />
                      );
                    })}
                    <NewGroupRow className="max-lg:h-11" />
                  </div>
                ) : null}
                {byDate.length > 0 ? <UngroupedArea>{byDate.map(renderSection)}</UngroupedArea> : null}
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
            {search.open || pendingOnly ? null : (
              <ArchivedChats key={agent.id} agent={agent} activeChatId={activeChatId} now={now} />
            )}
          </>
        )}
      </div>
    </div>
  );
}

const NO_GROUPS: never[] = [];

/** Pinned, a date or Archived: its heading, the fold's button when it folds, and its rows. */
function AgentListSection({
  section,
  open,
  hidden,
  onToggle,
  children,
}: {
  section: AgentChatSection;
  open: boolean;
  hidden: number;
  onToggle: (() => void) | null;
  children: ReactNode;
}) {
  const labelId = useId();
  return (
    <section
      aria-labelledby={labelId}
      data-testid="agent-chat-group"
      data-group={section.key}
      data-collapsed={open ? undefined : "true"}
    >
      <h2 id={labelId} className="pt-3 pb-1 font-medium text-muted-foreground text-xs">
        {onToggle ? (
          <button
            type="button"
            aria-expanded={open}
            data-testid="agent-section-toggle"
            onClick={onToggle}
            className="group/fold flex w-full items-center gap-1 rounded-md px-2.5 text-left outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 pointer-coarse:min-h-11"
          >
            {section.label}
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 motion-safe:transition-[transform,opacity]",
                open &&
                  "rotate-90 pointer-fine:opacity-0 pointer-fine:group-hover/fold:opacity-100 pointer-fine:group-focus-visible/fold:opacity-100",
              )}
            />
            {hidden > 0 ? (
              <span
                data-testid="section-count"
                className="rounded-full bg-muted px-1.5 font-normal text-[10.5px] tabular-nums"
              >
                {hidden}
                <span className="sr-only"> hidden</span>
              </span>
            ) : null}
          </button>
        ) : (
          <span className="px-2.5">{section.label}</span>
        )}
      </h2>
      <div className="grid grid-cols-1 gap-px">{children}</div>
    </section>
  );
}

/** The agent whose archive was left open: a phone unmounts the list while a chat is on screen. */
let archiveOpenFor: string | null = null;

/** The way to the archived chats at the end of the list (ADR-0156): one press shows them, one tap restores each. */
export function ArchivedChats({
  agent,
  activeChatId,
  now,
  defaultOpen = archiveOpenFor === agent.id,
}: {
  agent: PersonalAgent;
  activeChatId: string | null;
  now: number;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const { query, pinned, chats } = useAgentChatRows(agent.id, { archived: true, enabled: open });
  const rows = archivedSection(pinned, chats)?.chats ?? [];
  const listId = useId();
  const ref = useRef<HTMLElement>(null);
  return (
    <section ref={ref} aria-label="Archived chats" className="mt-3 border-border/60 border-t pt-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        data-testid="agent-archived-toggle"
        className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2.5 text-[13px] text-muted-foreground outline-none hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
        onClick={() => {
          archiveOpenFor = open ? null : agent.id;
          setOpen(!open);
          if (!open) requestAnimationFrame(() => ref.current?.scrollIntoView({ block: "start" }));
        }}
      >
        <Archive aria-hidden className="size-4 shrink-0" />
        Archived
        <ChevronRight
          aria-hidden
          className={cn(
            "ml-auto size-3.5 transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>
      <div id={listId} hidden={!open} data-testid="agent-archived-list" className="pt-1">
        {!open ? null : query.isPending ? (
          <Skeleton className="h-12 max-md:h-14" />
        ) : query.isError ? (
          <div className="flex items-center justify-between gap-3 px-2.5 py-1">
            <span className="text-[13px] text-muted-foreground">Couldn't load your archived chats.</span>
            <Button size="sm" variant="outline" className="max-lg:h-11" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : rows.length === 0 ? (
          <p className="px-2.5 py-2 text-[13px] text-muted-foreground">No archived chats.</p>
        ) : (
          <div className="grid grid-cols-1 gap-px">
            {rows.map((c) => (
              <AgentChatRow key={c.id} row={c} agent={agent} active={c.id === activeChatId} now={now} />
            ))}
          </div>
        )}
        {open && query.hasNextPage ? (
          <div className="flex justify-center pt-2">
            <Button
              variant="outline"
              size="sm"
              className="max-lg:h-11"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage ? <Spinner /> : null}
              Load more
            </Button>
          </div>
        ) : null}
      </div>
    </section>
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
