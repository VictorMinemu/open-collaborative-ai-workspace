"use client";

import {
  type AgentChatListResponse,
  AgentChatListResponse as AgentChatListResponseSchema,
  AgentChatSearchResponse,
  type AgentChatSummary,
  AgentChatSummary as AgentChatSummarySchema,
  type AgentChatUpdatedEvent,
  AgentTurnStopResponse,
  type ConversationReadEvent,
  type CreateAgentChatRequest,
  CreateAgentChatResponse,
  EventTypes,
  type MeResponse,
  Ok,
  ORIGINS_LOOKUP_MAX,
  OriginsResponse,
  PersonalAgentsResponse,
  topic,
  type UpdateAgentChatRequest,
} from "@ocw/contracts";
import {
  type InfiniteData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { api, isApiError } from "./api";
import { applyMessage, badgeRowOf, markConversationRead, useReadHold } from "./chat-queries";
import { queryKeys, useMe } from "./queries";
import { useTopic } from "./realtime";

/**
 * The Agent section's query layer (07.23, D-01, D-02, D-05; UI-SPEC § Routes, § 4, § 5). Every shape comes from
 * `@ocw/contracts`, so the later web plans render these hooks and add none. Realtime is ids only (Pitfall 10): an
 * `agent_chat.updated` on the person's `user:` topic refetches the agent's lists, the chat, the switcher data and `/me`
 * (the nav badge), never patches names from a frame. The web never decides access: an unknown or foreign id is the API's
 * 404, which the section shows as one identical "isn't available" state (T-07.23-18-01).
 */

export const agentKeys = {
  /** `GET /agents/personal`: the switcher, the nav badge and the section's agent resolution. */
  personal: ["agents", "personal"] as const,
  /** Every cache of one agent's chats (lists and searches): one prefix to invalidate. */
  chats: (agentId: string) => ["agent-chats", agentId] as const,
  list: (agentId: string, archived: boolean) =>
    ["agent-chats", agentId, "list", archived ? "archived" : "active"] as const,
  search: (agentId: string, q: string, archived: boolean) =>
    ["agent-chats", agentId, "search", q, archived] as const,
  /** One chat as its list row (`GET /agent-chats/:id`): the header and the `/agent/c/<id>` route. */
  chat: (chatId: string) => ["agent-chat", chatId] as const,
  origins: (ids: readonly string[]) => ["origins", ...ids] as const,
};

const allChats = ["agent-chats"] as const;

function retryUnlessClientError(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 2;
}

// ---------------------------------------------------------------- personal agents (R1, R2)

/**
 * The viewer's personal agents, the organization's cap and whether one more fits (`GET /agents/personal`). With the
 * Bots module off the API answers 403; callers fall back to `me.personalAgents`.
 */
export function usePersonalAgents({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    enabled,
    queryKey: agentKeys.personal,
    queryFn: ({ signal }) => api.get("/api/v1/agents/personal", { schema: PersonalAgentsResponse, signal }),
    retry: retryUnlessClientError,
    staleTime: 30_000,
  });
}

/**
 * The nav badge (07.23 U-9): the person's agent chats with something unread, live from their `user:` topic. Mounted
 * only where the Agent entry shows.
 */
export function useAgentUnreadChats(enabled: boolean): number {
  const me = useMe({ enabled: false });
  const agents = usePersonalAgents({ enabled });
  useAgentChatsLive({ enabled });
  return enabled ? agentUnreadChats(agents.data, me.data) : 0;
}

/** Chats with something unread across the viewer's agents: the switcher data when loaded, else `/me` (UI-SPEC R1). */
export function agentUnreadChats(
  agents: { bots: { unreadChats: number }[] } | undefined,
  me: Pick<MeResponse, "personalAgents"> | undefined,
): number {
  if (agents) return agents.bots.reduce((n, b) => n + b.unreadChats, 0);
  return me?.personalAgents?.unreadChats ?? 0;
}

// ---------------------------------------------------------------- the chat list (R3)

type ListData = InfiniteData<AgentChatListResponse, string | null>;

/**
 * One agent's chats, newest activity first (`GET /agents/:id/chats`): pinned rows come in full on the first page, the
 * rest pages by `nextCursor` (50 a page); `archived` lists only the archived ones.
 */
export function useAgentChats(
  agentId: string | null,
  { archived = false, enabled = true }: { archived?: boolean; enabled?: boolean } = {},
) {
  return useInfiniteQuery({
    enabled: enabled && !!agentId,
    queryKey: agentKeys.list(agentId ?? "", archived),
    queryFn: ({ pageParam, signal }) => {
      const p = new URLSearchParams({ archived: String(archived) });
      if (pageParam) p.set("cursor", pageParam);
      return api.get(`/api/v1/agents/${agentId}/chats?${p.toString()}`, {
        schema: AgentChatListResponseSchema,
        signal,
      });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: retryUnlessClientError,
    staleTime: 30_000,
  });
}

/** The loaded pages as one list: the first page's pinned rows, then every page's rows (an id once). */
export function flattenAgentChats(data: { pages: readonly AgentChatListResponse[] } | undefined): {
  pinned: AgentChatSummary[];
  chats: AgentChatSummary[];
} {
  if (!data) return { pinned: [], chats: [] };
  const pinned = data.pages[0]?.pinned ?? [];
  const seen = new Set(pinned.map((c) => c.id));
  const chats: AgentChatSummary[] = [];
  for (const page of data.pages) {
    for (const c of page.chats) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      chats.push(c);
    }
  }
  return { pinned, chats };
}

/** `useAgentChats` with its rows flattened. */
export function useAgentChatRows(
  agentId: string | null,
  opts: { archived?: boolean; enabled?: boolean } = {},
) {
  const query = useAgentChats(agentId, opts);
  const rows = useMemo(() => flattenAgentChats(query.data), [query.data]);
  return { query, ...rows };
}

/** One chat as its list row (`GET /agent-chats/:id`, owner only; anything else is a 404). */
export function useAgentChat(chatId: string | null) {
  return useQuery({
    enabled: !!chatId,
    queryKey: agentKeys.chat(chatId ?? ""),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/agent-chats/${chatId}`, { schema: AgentChatSummarySchema, signal }),
    retry: retryUnlessClientError,
    staleTime: 30_000,
  });
}

/** The cached row of an agent chat (any list or the chat itself), or undefined. */
export function cachedAgentChat(qc: QueryClient, chatId: string): AgentChatSummary | undefined {
  const one = qc.getQueryData<AgentChatSummary>(agentKeys.chat(chatId));
  if (one) return one;
  for (const [, data] of qc.getQueriesData<ListData>({ queryKey: allChats })) {
    if (!data || !("pages" in data)) continue;
    for (const page of data.pages) {
      const row = page.pinned.find((c) => c.id === chatId) ?? page.chats.find((c) => c.id === chatId);
      if (row) return row;
    }
  }
  return undefined;
}

/** Rewrites one row wherever it is cached (lists and the chat itself). */
function patchCachedChat(qc: QueryClient, chatId: string, patch: (c: AgentChatSummary) => AgentChatSummary) {
  qc.setQueryData<AgentChatSummary>(agentKeys.chat(chatId), (prev) => (prev ? patch(prev) : prev));
  qc.setQueriesData<ListData>({ queryKey: allChats }, (prev) =>
    prev && "pages" in prev
      ? {
          ...prev,
          pages: prev.pages.map((p) => ({
            ...p,
            pinned: p.pinned.map((c) => (c.id === chatId ? patch(c) : c)),
            chats: p.chats.map((c) => (c.id === chatId ? patch(c) : c)),
          })),
        }
      : prev,
  );
}

/** What the list, the switcher and the nav show about one agent changed: refetch them (ids only, Pitfall 10). */
function refreshAgent(qc: QueryClient, agentId: string | null) {
  if (agentId) void qc.invalidateQueries({ queryKey: agentKeys.chats(agentId) }, { cancelRefetch: false });
  void qc.invalidateQueries({ queryKey: agentKeys.personal }, { cancelRefetch: false });
  void qc.invalidateQueries({ queryKey: queryKeys.me }, { cancelRefetch: false });
}

// ---------------------------------------------------------------- create, update, read (UI-SPEC § 4, § 5.8)

/**
 * New chat (UI-SPEC § 5.8): the chat is created by its first message (`POST /agents/:id/chats`, no empty chats), and
 * that message is delivered to the agent exactly like a DM message (D-02). The new row goes into the caches at once.
 */
export function useCreateAgentChat(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateAgentChatRequest) =>
      api.post(`/api/v1/agents/${agentId}/chats`, { body, schema: CreateAgentChatResponse }),
    onSuccess: ({ chat, message }) => {
      qc.setQueryData(agentKeys.chat(chat.id), chat);
      applyMessage(qc, message);
      refreshAgent(qc, agentId);
    },
  });
}

/** The row as a PATCH will leave it (UI-SPEC § 4.4): the optimistic half of `useUpdateAgentChat`. */
export function patchedChat(
  chat: AgentChatSummary,
  patch: UpdateAgentChatRequest,
  now: string = new Date().toISOString(),
): AgentChatSummary {
  return {
    ...chat,
    ...(patch.title !== undefined ? { title: patch.title.trim(), titleSource: "user" as const } : {}),
    ...(patch.emoji !== undefined ? { emoji: patch.emoji } : {}),
    ...(patch.pinned !== undefined ? { pinnedAt: patch.pinned ? (chat.pinnedAt ?? now) : null } : {}),
    ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
  };
}

/**
 * Rename, emoji, pin and archive (`PATCH /agent-chats/:id`), optimistic: the row changes at once and every cache rolls
 * back when the API refuses; then the lists refetch, so a pinned or archived row lands in its own place.
 */
export function useUpdateAgentChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ chatId, patch }: { chatId: string; agentId: string; patch: UpdateAgentChatRequest }) =>
      api.patch(`/api/v1/agent-chats/${chatId}`, { body: patch, schema: AgentChatSummarySchema }),
    onMutate: async ({ chatId, agentId, patch }) => {
      await qc.cancelQueries({ queryKey: agentKeys.chats(agentId) });
      await qc.cancelQueries({ queryKey: agentKeys.chat(chatId) });
      const lists = qc.getQueriesData<ListData>({ queryKey: agentKeys.chats(agentId) });
      const one = qc.getQueryData<AgentChatSummary>(agentKeys.chat(chatId));
      patchCachedChat(qc, chatId, (c) => patchedChat(c, patch));
      return { lists, one };
    },
    onError: (_err, { chatId }, snapshot) => {
      for (const [key, data] of snapshot?.lists ?? []) qc.setQueryData(key, data);
      qc.setQueryData(agentKeys.chat(chatId), snapshot?.one);
    },
    onSuccess: (chat) => {
      qc.setQueryData(agentKeys.chat(chat.id), chat);
    },
    onSettled: (_data, _err, { agentId }) => refreshAgent(qc, agentId),
  });
}

/** Mark all as read for one agent (`POST /agents/:id/chats/read-all`): the dots clear at once. */
export function useReadAllAgentChats(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post(`/api/v1/agents/${agentId}/chats/read-all`, { schema: Ok }),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: agentKeys.chats(agentId) });
      const lists = qc.getQueriesData<ListData>({ queryKey: agentKeys.chats(agentId) });
      qc.setQueriesData<ListData>({ queryKey: agentKeys.chats(agentId) }, (prev) =>
        prev && "pages" in prev
          ? {
              ...prev,
              pages: prev.pages.map((p) => ({
                ...p,
                pinned: p.pinned.map((c) => ({ ...c, unread: false })),
                chats: p.chats.map((c) => ({ ...c, unread: false })),
              })),
            }
          : prev,
      );
      return { lists };
    },
    onError: (_err, _vars, snapshot) => {
      for (const [key, data] of snapshot?.lists ?? []) qc.setQueryData(key, data);
    },
    onSettled: () => refreshAgent(qc, agentId),
  });
}

/** The highest seq this tab already reported read, per agent chat (one POST per new message, never a repeat). */
const reportedRead = new Map<string, number>();

/**
 * The read cursor of an open agent chat (CHAT-09 through `useReadCursor`). The agent's first chat (its DM) is a badge
 * row of the DM cache and goes through `markConversationRead`; the other chats have no badge row, so this posts the
 * cursor itself (`POST /conversations/:id/read`) and clears the row's dot. The API's `conversation.read` then refreshes
 * the list and the nav badge (`useAgentChatsLive`).
 */
export function markAgentChatRead(qc: QueryClient, chatId: string, seq: number): void {
  if (seq <= 0) return;
  if (badgeRowOf(qc, chatId)) {
    markConversationRead(qc, chatId, seq);
  } else if ((reportedRead.get(chatId) ?? 0) < seq) {
    reportedRead.set(chatId, seq);
    void api.post(`/api/v1/conversations/${chatId}/read`, { body: { seq }, schema: Ok }).catch(() => {
      reportedRead.delete(chatId);
    });
  } else {
    return;
  }
  if (cachedAgentChat(qc, chatId)?.unread) patchCachedChat(qc, chatId, (c) => ({ ...c, unread: false }));
}

/**
 * Marking an agent chat unread (a message's "Mark unread") moves the server cursor back and holds it: the next read of
 * the same message must be reported again, so the hold clears what this tab remembered as reported.
 */
export function useForgetReportedReadOnHold(chatId: string): void {
  const hold = useReadHold(chatId);
  useEffect(() => {
    if (hold !== null) reportedRead.delete(chatId);
  }, [hold, chatId]);
}

// ---------------------------------------------------------------- search (R15), stop (R7), origins (R8)

/** Titles and content of the viewer's chats with one agent (`GET /agents/:id/chats/search`), archived on request. */
export function useAgentChatSearch(agentId: string | null, q: string, archived: boolean) {
  const query = q.trim();
  return useQuery({
    enabled: !!agentId && query.length > 0,
    queryKey: agentKeys.search(agentId ?? "", query, archived),
    queryFn: ({ signal }) => {
      const p = new URLSearchParams({ q: query, archived: String(archived) });
      return api.get(`/api/v1/agents/${agentId}/chats/search?${p.toString()}`, {
        schema: AgentChatSearchResponse,
        signal,
      });
    },
    retry: retryUnlessClientError,
    staleTime: 15_000,
  });
}

/**
 * Stop a running bot turn (`POST /agent-turns/:eventId/stop`, D-09). One POST per press, no optimistic clear: the
 * server decides who may stop and answers 409 `turn_done` when the turn already finished.
 */
export function useStopTurn() {
  return useMutation({
    mutationFn: (eventId: string) =>
      api.post(`/api/v1/agent-turns/${eventId}/stop`, { body: {}, schema: AgentTurnStopResponse }),
  });
}

/**
 * Origin names for live messages (`GET /origins?ids=`, R8): a message that arrived on realtime carries only the kind,
 * so its chip asks here (batched, 50 ids a call) for the name the viewer may read. Unreadable ones answer no name.
 */
export function useOrigins(messageIds: readonly string[]) {
  const ids = useMemo(() => [...new Set(messageIds)].sort(), [messageIds]);
  return useQuery({
    enabled: ids.length > 0,
    queryKey: agentKeys.origins(ids),
    queryFn: async ({ signal }) => {
      const origins: OriginsResponse["origins"] = {};
      for (let i = 0; i < ids.length; i += ORIGINS_LOOKUP_MAX) {
        const batch = ids.slice(i, i + ORIGINS_LOOKUP_MAX);
        const p = new URLSearchParams({ ids: batch.join(",") });
        const res = await api.get(`/api/v1/origins?${p.toString()}`, { schema: OriginsResponse, signal });
        Object.assign(origins, res.origins);
      }
      return origins;
    },
    retry: retryUnlessClientError,
    staleTime: 60_000,
  });
}

// ---------------------------------------------------------------- live (D-05, Pitfall 10)

/**
 * Keeps the agent lists, the open chat's row, the switcher data and the nav badge live from the person's own `user:`
 * topic: `agent_chat.updated { conversationId, agentId }` (a new chat, a title, a pin, an archive, a new message, the
 * running state) and `conversation.read` of a cached agent chat (read in another tab). Ids only: everything refetches.
 */
export function useAgentChatsLive({ enabled = true }: { enabled?: boolean } = {}): void {
  const qc = useQueryClient();
  const me = useMe({ enabled: false });
  const userId = enabled ? (me.data?.user.id ?? null) : null;
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    if (frame.op !== "ev") return;
    if (frame.type === EventTypes.agentChatUpdated) {
      const ev = frame.data as AgentChatUpdatedEvent;
      void qc.invalidateQueries({ queryKey: agentKeys.chat(ev.conversationId) }, { cancelRefetch: false });
      refreshAgent(qc, ev.agentId);
      return;
    }
    if (frame.type === EventTypes.conversationRead) {
      const ev = frame.data as ConversationReadEvent;
      const row = cachedAgentChat(qc, ev.conversationId);
      if (row) refreshAgent(qc, row.agentId);
    }
  });
}
