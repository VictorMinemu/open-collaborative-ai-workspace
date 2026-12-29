"use client";

import type {
  AgentChatMessageHit,
  AgentChatSearchResponse,
  AgentChatSummary,
  PersonalAgent,
  SnippetRange,
} from "@ocw/contracts";
import { Search, X } from "lucide-react";
import Link from "next/link";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useAgentChat, useAgentChatRows, useAgentChatSearch } from "@/lib/agent-queries";
import { AgentArchivedPill, AgentChatRow } from "./agent-chat-row";
import { AgentChatGlyph } from "./agent-emoji-tile";
import { agentChatPath, chatTitle } from "./model";

/**
 * Search in one agent's chat list (07.23 D-05, U-4; UI-SPEC § 4.5): titles and message content of the viewer's chats
 * with that agent, archived ones too unless they are left out. The toggle lives in the band (`AgentListHeader`) and the input in the list
 * column (`AgentChatList`). Both use one small external store for which agent's list
 * is searching, the typed query, the settled (debounced) query and Include archived. Search belongs to one agent:
 * switching agent shows the other list as it is, with search closed.
 */

// ---------------------------------------------------------------- state

/** The debounce of the query (UI-SPEC § 4.5). */
export const AGENT_SEARCH_DEBOUNCE_MS = 250;
/** The longest query, in characters after trimming (the API's `AGENT_CHAT_SEARCH_MAX`). */
const QUERY_MAX = 200;

export interface AgentSearchState {
  /** The agent whose list is searching. */
  agentId: string | null;
  open: boolean;
  /** What the person typed. */
  q: string;
  /** The settled query the API is asked for: trimmed, at most 200 characters; "" while nothing is searched. */
  debounced: string;
  /** Include archived. */
  archived: boolean;
  /** Bumped whenever the input should take focus (opening, `/` while open, ×). */
  focus: number;
}

const CLOSED: AgentSearchState = {
  agentId: null,
  open: false,
  q: "",
  debounced: "",
  archived: false,
  focus: 0,
};

let current: AgentSearchState = CLOSED;
const listeners = new Set<() => void>();

function update(next: Partial<AgentSearchState>): void {
  current = { ...current, ...next };
  for (const l of listeners) l();
}

/** A query as the API gets it: trimmed and cut to 200 characters. */
export function normalizeSearchQuery(q: string): string {
  return q.trim().slice(0, QUERY_MAX).trim();
}

/** The search store (module state: one search at a time, in the one list column on screen). */
export const agentSearch = {
  get: (): AgentSearchState => current,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /**
   * Opens search on an agent's list with an empty query, archived chats included; when it is already open there,
   * focuses the input.
   */
  open(agentId: string): void {
    if (current.open && current.agentId === agentId) update({ focus: current.focus + 1 });
    else update({ ...CLOSED, agentId, open: true, archived: true, focus: current.focus + 1 });
  },
  close(): void {
    update({ ...CLOSED, focus: current.focus });
  },
  setQuery(q: string): void {
    update({ q });
  },
  /** The debounce fired: the typed query becomes the searched one. */
  commit(): void {
    update({ debounced: normalizeSearchQuery(current.q) });
  },
  /** × and the first Escape: empty at once (no debounce), search stays open with the input focused. */
  clear(): void {
    update({ q: "", debounced: "", focus: current.focus + 1 });
  },
  setArchived(archived: boolean): void {
    update({ archived });
  },
  /** Tests only: back to closed. */
  reset(): void {
    current = CLOSED;
    for (const l of listeners) l();
  },
};

/** The search state one agent's list sees: closed unless the open search is that agent's. */
export function agentSearchFor(state: AgentSearchState, agentId: string): AgentSearchState {
  return state.open && state.agentId === agentId ? state : { ...CLOSED, agentId };
}

/** The search state of one agent's list (the server snapshot is the same store, so static renders see it too). */
export function useAgentSearch(agentId: string): AgentSearchState {
  const state = useSyncExternalStore(agentSearch.subscribe, agentSearch.get, agentSearch.get);
  return agentSearchFor(state, agentId);
}

/** What Escape does (UI-SPEC § 4.5 Close): clears a non-empty query, else closes search. */
export function searchEscape(q: string): "clear" | "close" {
  return q.length > 0 ? "clear" : "close";
}

/** The polite count (UI-SPEC § Copywriting, Search). */
export function searchCountText(n: number): string {
  if (n === 0) return "No results";
  return n === 1 ? "1 result" : `${n} results`;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/**
 * Whether a key press opens search (UI-SPEC § Interaction, Section): `/` without ⌘, Ctrl or Alt (Shift is allowed, as
 * some layouts type `/` with it), and never from a field, so a `/` typed in an input, the composer or an editor stays
 * text.
 */
export function isSearchShortcut(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
}): boolean {
  if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return false;
  const t = e.target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!t) return true;
  if (t.isContentEditable) return false;
  return !EDITABLE_TAGS.has((t.tagName ?? "").toUpperCase());
}

/**
 * The list column's key handler: `/` opens (or focuses) search. Keys from a portal (a menu opened from the
 * column) bubble through React but are not in the column, so they are left alone.
 */
export function onSearchShortcut(agentId: string) {
  return (e: KeyboardEvent<HTMLElement>) => {
    if (!isSearchShortcut(e)) return;
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    e.preventDefault();
    agentSearch.open(agentId);
  };
}

let toggle: HTMLElement | null = null;

/** The band's toggle registers itself, so closing search from the keyboard can return focus to it. */
export function registerAgentSearchToggle(el: HTMLElement | null): void {
  toggle = el;
}

/** Closes search and returns focus to the toggle (Escape on an empty query). */
export function closeAgentSearch(): void {
  agentSearch.close();
  toggle?.focus();
}

// ---------------------------------------------------------------- snippet runs

export interface SnippetRun {
  text: string;
  match: boolean;
}

/**
 * A plain-text snippet split at the API's match ranges (UTF-16 `[start, end)`): ranges are sorted, merged, clamped to
 * the snippet and empty ones dropped. The runs are rendered as text, never as HTML (T-07.23-29-01).
 */
export function highlightRuns(snippet: string, ranges: readonly SnippetRange[]): SnippetRun[] {
  const sorted = ranges
    .map(
      ([s, e]) =>
        [Math.max(0, Math.min(s, snippet.length)), Math.max(0, Math.min(e, snippet.length))] as const,
    )
    .filter(([s, e]) => s < e)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  const runs: SnippetRun[] = [];
  let at = 0;
  for (const [s, e] of merged) {
    if (s > at) runs.push({ text: snippet.slice(at, s), match: false });
    runs.push({ text: snippet.slice(s, e), match: true });
    at = e;
  }
  if (at < snippet.length || runs.length === 0) runs.push({ text: snippet.slice(at), match: false });
  return runs;
}

// ---------------------------------------------------------------- controls

/**
 * The search row below the header (UI-SPEC § 4.5): the input (16 px below 1024, × to clear), the Include
 * archived switch and the polite count. Escape clears a non-empty query, then closes (`onClose`, which returns focus to
 * the toggle).
 */
export function AgentChatSearch({
  agent,
  onClose,
}: {
  agent: Pick<PersonalAgent, "id">;
  onClose: () => void;
}) {
  const s = useAgentSearch(agent.id);
  const inputRef = useRef<HTMLInputElement>(null);
  const switchId = useId();
  const search = useAgentChatSearch(agent.id, s.debounced, s.archived);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focus on open and whenever the store asks for it
  useEffect(() => {
    inputRef.current?.focus();
  }, [s.focus]);

  useEffect(() => {
    if (normalizeSearchQuery(s.q) === s.debounced) return;
    const t = setTimeout(() => agentSearch.commit(), AGENT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [s.q, s.debounced]);

  const count =
    s.debounced && search.data ? searchCountText(search.data.chats.length + search.data.messages.length) : "";

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (searchEscape(s.q) === "clear") agentSearch.clear();
    else onClose();
  };

  return (
    <div role="search" aria-label="Search chats" className="mx-2 mt-2 grid gap-1" onKeyDown={onKeyDown}>
      <div className="relative">
        <Search
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          ref={inputRef}
          data-testid="agent-search-input"
          aria-label="Search chats"
          placeholder="Search chats"
          value={s.q}
          onChange={(e) => agentSearch.setQuery(e.target.value)}
          maxLength={QUERY_MAX}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          className="h-9 pr-9 pl-8 max-lg:h-11 max-lg:pr-12 max-lg:text-base"
        />
        {s.q ? (
          <button
            type="button"
            aria-label="Clear search"
            data-testid="agent-search-clear"
            onClick={() => agentSearch.clear()}
            className="absolute top-1/2 right-1 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:right-0 max-lg:size-11"
          >
            <X aria-hidden className="size-4" />
          </button>
        ) : null}
      </div>
      <div className="flex h-8 items-center justify-between gap-2 pr-1 pl-2.5 max-lg:h-11">
        <label htmlFor={switchId} className="text-[13px] text-foreground/90 leading-[18px]">
          Include archived
        </label>
        <Switch
          id={switchId}
          checked={s.archived}
          onCheckedChange={(on) => agentSearch.setArchived(on)}
          aria-label="Include archived"
          data-testid="agent-search-archived"
          // A 44 px hit area around the 36 × 20 track below 1024.
          className="max-lg:after:absolute max-lg:after:-inset-x-1 max-lg:after:-inset-y-3 max-lg:after:content-['']"
        />
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {count}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- results

/**
 * The results that replace the groups while the query is non-empty (UI-SPEC § 4.5). A message hit names its chat by
 * the rows already loaded (this search's title matches, the list, the archived list), else by `GET /agent-chats/:id`.
 */
export function AgentChatSearchResults({
  agent,
  activeChatId,
  now,
}: {
  agent: Pick<PersonalAgent, "id" | "color">;
  activeChatId: string | null;
  now: number;
}) {
  const s = useAgentSearch(agent.id);
  const search = useAgentChatSearch(agent.id, s.debounced, s.archived);
  const active = useAgentChatRows(agent.id);
  const archived = useAgentChatRows(agent.id, { archived: true, enabled: s.archived });

  const chatsById = useMemo(() => {
    const map = new Map<string, AgentChatSummary>();
    for (const c of [
      ...archived.pinned,
      ...archived.chats,
      ...active.pinned,
      ...active.chats,
      ...(search.data?.chats ?? []),
    ]) {
      map.set(c.id, c);
    }
    return map;
  }, [active.pinned, active.chats, archived.pinned, archived.chats, search.data]);

  const state: SearchViewState = search.data
    ? "results"
    : search.isError && !search.isFetching
      ? "error"
      : "loading";

  return (
    <AgentSearchResultsView
      agent={agent}
      activeChatId={activeChatId}
      now={now}
      q={s.debounced}
      archived={s.archived}
      state={state}
      data={search.data}
      chatsById={chatsById}
      onIncludeArchived={() => agentSearch.setArchived(true)}
      onRetry={() => void search.refetch()}
    />
  );
}

type SearchViewState = "loading" | "error" | "results";

const GROUP_LABEL_CLASS =
  "px-2.5 pt-3 pb-1 font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wider";

/** The results as markup: loading, error, nothing matched, or the Chats and Messages sections. */
export function AgentSearchResultsView({
  agent,
  activeChatId,
  now,
  q,
  archived,
  state,
  data,
  chatsById,
  onIncludeArchived,
  onRetry,
}: {
  agent: Pick<PersonalAgent, "id" | "color">;
  activeChatId: string | null;
  now: number;
  q: string;
  archived: boolean;
  state: SearchViewState;
  data: AgentChatSearchResponse | undefined;
  chatsById: ReadonlyMap<string, AgentChatSummary>;
  onIncludeArchived: () => void;
  onRetry: () => void;
}) {
  const baseId = useId();

  if (state === "loading" || (state === "results" && !data)) {
    return (
      <div className="grid gap-px pt-2" aria-hidden>
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-12 max-md:h-14" />
        ))}
      </div>
    );
  }
  if (state === "error" || !data) {
    return (
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3">
        <span className="text-[13px] text-muted-foreground">Couldn't search your chats.</span>
        <Button size="sm" variant="outline" className="max-lg:h-11" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }
  if (data.chats.length === 0 && data.messages.length === 0) {
    return (
      <div
        data-testid="agent-search-empty"
        className="px-4 py-6 text-center text-[13px] text-muted-foreground leading-[18px]"
      >
        <p>{`No chats match “${q}”.`}</p>
        {archived ? null : (
          <p className="mt-1">
            Archived chats aren't included.{" "}
            <button
              type="button"
              data-testid="agent-search-include-archived"
              onClick={onIncludeArchived}
              className="inline-flex items-center rounded-sm text-primary-text underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11 max-lg:px-2"
            >
              Include archived
            </button>
          </p>
        )}
      </div>
    );
  }

  const chatsLabel = `${baseId}-chats`;
  const messagesLabel = `${baseId}-messages`;
  return (
    <div>
      {data.chats.length > 0 ? (
        <section aria-labelledby={chatsLabel}>
          <h2 id={chatsLabel} className={GROUP_LABEL_CLASS}>
            Chats
          </h2>
          <div className="grid gap-px">
            {data.chats.map((c) => (
              <div key={c.id} data-testid="agent-search-result" data-kind="chat">
                <AgentChatRow row={c} agent={agent} active={c.id === activeChatId} now={now} />
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {data.messages.length > 0 ? (
        <section aria-labelledby={messagesLabel}>
          <h2 id={messagesLabel} className={GROUP_LABEL_CLASS}>
            Messages
          </h2>
          <div className="grid gap-px">
            {data.messages.map((hit) => (
              <MessageResult
                key={hit.messageId}
                agentId={agent.id}
                hit={hit}
                known={chatsById.get(hit.chatId)}
              />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/**
 * One message hit (UI-SPEC § 4.5): the chat's emoji and title (14/500, the Archived pill when archived) over the
 * snippet (12/400 muted, the matched words 600 in the foreground colour, never a colour of their own). It opens the
 * chat at the message (`?m=`, the permalink centring).
 */
function MessageResult({
  agentId,
  hit,
  known,
}: {
  agentId: string;
  hit: AgentChatMessageHit;
  known: AgentChatSummary | undefined;
}) {
  const fetched = useAgentChat(known ? null : hit.chatId);
  const chat = known ?? fetched.data;
  return (
    <Link
      href={`${agentChatPath(agentId, hit.chatId)}?m=${encodeURIComponent(hit.messageId)}`}
      data-testid="agent-search-result"
      data-kind="message"
      data-message-id={hit.messageId}
      className="flex min-h-14 items-start gap-2 rounded-md px-2.5 py-2 outline-none transition-colors hover:bg-sidebar-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/40 motion-reduce:transition-none"
    >
      <span
        aria-hidden
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-[15px] leading-none"
      >
        <AgentChatGlyph emoji={chat?.emoji ?? "chat"} />
      </span>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          {chat ? (
            <span className="truncate font-medium text-[14px] text-foreground leading-5">
              {chatTitle(chat)}
            </span>
          ) : (
            <Skeleton className="h-4 w-24" />
          )}
          {chat?.archived ? <AgentArchivedPill /> : null}
        </span>
        <span className="line-clamp-2 break-words text-[12px] text-muted-foreground leading-4">
          {highlightRuns(hit.snippet, hit.ranges).map((r, i) =>
            r.match ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: runs are positional and never reorder
              <span key={i} className="font-semibold text-foreground">
                {r.text}
              </span>
            ) : (
              r.text
            ),
          )}
        </span>
      </span>
    </Link>
  );
}
