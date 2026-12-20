"use client";

import {
  INTERNAL_SEARCH_LIMITS,
  SearchAiChatsResult,
  SearchCardsResult,
  SearchChannelsResult,
  SearchFilesResult,
  SearchMemoryResult,
  SearchMessagesResult,
  SearchOverview,
  SearchPeopleResult,
  type SearchQuery,
} from "@ocw/contracts";
import {
  infiniteQueryOptions,
  queryOptions,
  skipToken,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, isApiError } from "./api";
import { filtersForKind, hitPath, type SearchKind } from "./search-model";
import { useLiveReader, useShareScope } from "./shared-visibility";

/** Typing debounce for every search box (D-04, T-04-06-05). */
export const SEARCH_DEBOUNCE_MS = 250;

export const searchKeys = {
  all: ["search"] as const,
  overview: (q: string) => ["search", "overview", q] as const,
  messages: (f: SearchFilters) => ["search", "messages", f] as const,
  kind: (kind: SearchKind, filters: SearchFilters) =>
    kind === "messages" ? searchKeys.messages(filters) : (["search", "kind", kind, filters] as const),
  people: (q: string) => ["search", "people", q] as const,
  channels: (q: string) => ["search", "channels", q] as const,
};

/** The results page's filters (everything of SearchQuery except paging). */
export type SearchFilters = Omit<SearchQuery, "cursor" | "limit">;

function retry(failureCount: number, err: unknown): boolean {
  // 4xx (validation, 429 rate limit) never improves by retrying immediately.
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

const qs = (params: Record<string, string | number | undefined | null>) =>
  new URLSearchParams(
    Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]): [string, string] => [k, String(v)]),
  ).toString();

/** `value` once it stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms = SEARCH_DEBOUNCE_MS): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

/** Reuse a previous result only when the same live reader is still typing.
 * Missing identities have a disabled cache key separate from every old result. */
export function searchOverviewOptions(q: string, scope: string | null) {
  const query = q.trim();
  return queryOptions({
    queryKey: [...searchKeys.overview(query), scope] as const,
    queryFn: scope
      ? ({ signal }) => api.get(`/api/v1/search?${qs({ q: query })}`, { schema: SearchOverview, signal })
      : skipToken,
    enabled: !!scope && query.length > 0,
    placeholderData: (prior, previous) => (scope && previous?.queryKey.at(-1) === scope ? prior : undefined),
    staleTime: 15_000,
    retry,
  });
}

export function useSearchOverview(q: string) {
  const scope = useShareScope();
  return useQuery(searchOverviewOptions(q, scope));
}

/** The pickers and the paged People and Channels results share endpoints but have separate cache keys. */
async function kindPage(kind: SearchKind, path: string, signal: AbortSignal) {
  switch (kind) {
    case "messages":
      return { kind, ...(await api.get(path, { signal, schema: SearchMessagesResult })) };
    case "cards":
      return { kind, ...(await api.get(path, { signal, schema: SearchCardsResult })) };
    case "files": {
      const page = await api.get(path, { signal, schema: SearchFilesResult });
      // File destinations depend on the source. A partial reference must never create a blank counted row.
      return { kind, ...page, hits: page.hits.filter((hit) => hitPath({ kind: "file", hit }) !== null) };
    }
    case "memory":
      return { kind, ...(await api.get(path, { signal, schema: SearchMemoryResult })) };
    case "ai_chats":
      return { kind, ...(await api.get(path, { signal, schema: SearchAiChatsResult })) };
    case "people": {
      const { people, ...rest } = await api.get(path, { signal, schema: SearchPeopleResult });
      return { kind, hits: people, ...rest };
    }
    case "channels": {
      const { channels, ...rest } = await api.get(path, { signal, schema: SearchChannelsResult });
      return { kind, hits: channels, ...rest };
    }
  }
}

export type SearchPage = Awaited<ReturnType<typeof kindPage>>;

export function searchKindOptions(kind: SearchKind, filters: SearchFilters, scope: string | null) {
  const f = filtersForKind(kind, { ...filters, q: filters.q.trim() });
  const endpoint = kind === "ai_chats" ? "ai-chats" : kind;
  return infiniteQueryOptions({
    queryKey: [...searchKeys.kind(kind, f), scope] as const,
    queryFn: !scope
      ? skipToken
      : ({ pageParam, signal }) => {
          const params = qs({ ...f, limit: INTERNAL_SEARCH_LIMITS.pageSize, cursor: pageParam });
          return kindPage(kind, `/api/v1/search/${endpoint}?${params}`, signal);
        },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: !!scope && f.q.length > 0,
    staleTime: 15_000,
    retry,
  });
}

/** One observer for the active kind. Its opaque cursor is scoped to this kind and these filters. */
export function useSearchKind(kind: SearchKind, filters: SearchFilters) {
  const scope = useShareScope({ trackShares: kind === "files" });
  return useInfiniteQuery(searchKindOptions(kind, filters, scope));
}

export function useSearchPeople(q: string) {
  const query = q.trim();
  const scope = useShareScope({ trackShares: false });
  return useQuery({
    queryKey: [...searchKeys.people(query), scope] as const,
    queryFn: !scope
      ? skipToken
      : ({ signal }) =>
          api.get(`/api/v1/search/people?${qs({ q: query })}`, { schema: SearchPeopleResult, signal }),
    enabled: !!scope && query.length > 0,
    placeholderData: (prior, previous) => (scope && previous?.queryKey.at(-1) === scope ? prior : undefined),
    staleTime: 15_000,
    retry,
  });
}

export function useSearchChannels(q: string) {
  const query = q.trim();
  const scope = useShareScope({ trackShares: false });
  return useQuery({
    queryKey: [...searchKeys.channels(query), scope] as const,
    queryFn: !scope
      ? skipToken
      : ({ signal }) =>
          api.get(`/api/v1/search/channels?${qs({ q: query })}`, { schema: SearchChannelsResult, signal }),
    enabled: !!scope && query.length > 0,
    placeholderData: (prior, previous) => (scope && previous?.queryKey.at(-1) === scope ? prior : undefined),
    staleTime: 15_000,
    retry,
  });
}

// ---------------------------------------------------------------- recent queries (this browser only)

/** Local history belongs to the signed-in member. Never adopt an unowned legacy
 * list or put a session identifier in persistent storage. */
export function useSearchHistoryOwner() {
  const reader = useLiveReader();
  return reader ? JSON.stringify([reader.organization.id, reader.user.id]) : null;
}

const recentKey = (owner: string) => `ocw.search.recent.v2.${owner}`;
const RECENT_MAX = 5;

export function readRecentSearches(owner: string | null): string[] {
  if (!owner || typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(recentKey(owner)) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX)
      : [];
  } catch {
    return [];
  }
}

export function rememberSearch(q: string, owner: string | null): string[] {
  const query = q.trim();
  if (!owner || !query || typeof window === "undefined") return readRecentSearches(owner);
  const next = [
    query,
    ...readRecentSearches(owner).filter((r) => r.toLowerCase() !== query.toLowerCase()),
  ].slice(0, RECENT_MAX);
  try {
    window.localStorage.setItem(recentKey(owner), JSON.stringify(next));
  } catch {
    // Storage full or disabled: recent searches are a convenience only.
  }
  return next;
}

export function forgetRecentSearches(owner: string | null): void {
  if (!owner || typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(recentKey(owner));
  } catch {
    // Storage may be unavailable.
  }
}

/** Search API error text for the UI (429 gets its own wording). */
export function searchErrorMessage(err: unknown): string {
  if (isApiError(err, 429)) return "Too many searches in a short time. Wait a moment and try again.";
  if (isApiError(err) && err.isNetwork) return "Can't reach the server.";
  return "Search failed. Try again.";
}
