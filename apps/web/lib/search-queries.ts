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
  keepPreviousData,
  queryOptions,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, isApiError } from "./api";
import { filtersForKind, hitPath, type SearchKind } from "./search-model";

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

/** Keep the previous overview on screen while the next debounced query loads. */
export function searchOverviewOptions(q: string) {
  const query = q.trim();
  return queryOptions({
    queryKey: searchKeys.overview(query),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/search?${qs({ q: query })}`, { schema: SearchOverview, signal }),
    enabled: query.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    retry,
  });
}

export function useSearchOverview(q: string) {
  return useQuery(searchOverviewOptions(q));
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

export function searchKindOptions(kind: SearchKind, filters: SearchFilters) {
  const f = filtersForKind(kind, { ...filters, q: filters.q.trim() });
  const endpoint = kind === "ai_chats" ? "ai-chats" : kind;
  return infiniteQueryOptions({
    queryKey: searchKeys.kind(kind, f),
    queryFn: ({ pageParam, signal }) => {
      const params = qs({ ...f, limit: INTERNAL_SEARCH_LIMITS.pageSize, cursor: pageParam });
      return kindPage(kind, `/api/v1/search/${endpoint}?${params}`, signal);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: f.q.length > 0,
    staleTime: 15_000,
    retry,
  });
}

/** One observer for the active kind. Its opaque cursor is scoped to this kind and these filters. */
export function useSearchKind(kind: SearchKind, filters: SearchFilters) {
  return useInfiniteQuery(searchKindOptions(kind, filters));
}

export function useSearchPeople(q: string) {
  const query = q.trim();
  return useQuery({
    queryKey: searchKeys.people(query),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/search/people?${qs({ q: query })}`, { schema: SearchPeopleResult, signal }),
    enabled: query.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    retry,
  });
}

export function useSearchChannels(q: string) {
  const query = q.trim();
  return useQuery({
    queryKey: searchKeys.channels(query),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/search/channels?${qs({ q: query })}`, { schema: SearchChannelsResult, signal }),
    enabled: query.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    retry,
  });
}

// ---------------------------------------------------------------- recent queries (this browser only)

const RECENT_KEY = "ocw.search.recent";
const RECENT_MAX = 5;

export function readRecentSearches(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX)
      : [];
  } catch {
    return [];
  }
}

export function rememberSearch(q: string): string[] {
  const query = q.trim();
  if (!query || typeof window === "undefined") return readRecentSearches();
  const next = [query, ...readRecentSearches().filter((r) => r.toLowerCase() !== query.toLowerCase())].slice(
    0,
    RECENT_MAX,
  );
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage full or disabled: recent searches are a convenience only.
  }
  return next;
}

export function forgetRecentSearches(): void {
  try {
    window.localStorage.removeItem(RECENT_KEY);
  } catch {
    // ignore
  }
}

/** Search API error text for the UI (429 gets its own wording). */
export function searchErrorMessage(err: unknown): string {
  if (isApiError(err, 429)) return "Too many searches in a short time. Wait a moment and try again.";
  if (isApiError(err) && err.isNetwork) return "Can't reach the server.";
  return "Search failed. Try again.";
}
