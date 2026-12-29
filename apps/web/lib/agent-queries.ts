"use client";

import {
  type AgentChatListResponse,
  AgentChatListResponse as AgentChatListResponseSchema,
  AgentChatSearchResponse,
  type AgentChatSummary,
  AgentChatSummary as AgentChatSummarySchema,
  type AgentChatUpdatedEvent,
  type AgentTurnStopResponse,
  AgentTurnStopResponse as AgentTurnStopResponseSchema,
  type ConversationReadEvent,
  type CreateAgentChatRequest,
  CreateAgentChatResponse,
  EventTypes,
  type MeResponse,
  Ok,
  ORIGINS_LOOKUP_MAX,
  OriginsResponse,
  PersonalAgentsResponse,
  SIDEBAR_IDS_MAX,
  topic,
  type UpdateAgentChatRequest,
} from "@ocw/contracts";
import {
  type InfiniteData,
  keepPreviousData,
  type QueryClient,
  type UseMutationOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { api, isApiError } from "./api";
import { inboxKeys } from "./approval-cache";
import { applyMessage, badgeRowOf, markConversationRead, useReadHold } from "./chat-queries";
import { queryKeys, useMe } from "./queries";
import { useTopic } from "./realtime";
import { refreshAfterReplay } from "./replay-refresh";
import { inChunks } from "./utils";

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
  /** This browser's Stop presses on bot turns (eventId → entry); client state only, never fetched. */
  turnStops: ["agent-turn-stops"] as const,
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

/**
 * An agent's chats of `ids`, whatever their age (ADR-0159: a group's chats may be older than the loaded pages); an
 * archived or missing one is absent. Cached under the agent's prefix in a list's shape, so every live update reaches it.
 */
export function useAgentChatsById(agentId: string, ids: readonly string[]) {
  const sorted = [...ids].sort();
  return useQuery({
    enabled: sorted.length > 0,
    queryKey: [...agentKeys.chats(agentId), "by-id", ...sorted],
    queryFn: async ({ signal }): Promise<ListData> => ({
      pages: await Promise.all(
        inChunks(sorted, SIDEBAR_IDS_MAX).map((part) =>
          api.get(`/api/v1/agents/${agentId}/chats?archived=false&ids=${part.join(",")}`, {
            schema: AgentChatListResponseSchema,
            signal,
          }),
        ),
      ),
      pageParams: [],
    }),
    placeholderData: keepPreviousData,
    retry: retryUnlessClientError,
    staleTime: 30_000,
  });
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

/**
 * What the list, the switcher and the nav show about one agent changed: refetch them (ids only, Pitfall 10).
 * `restart` (a realtime event) cancels a read already in flight and starts a new one: that read began before the
 * change, and keeping it would show its older answer (an automatic title that never appeared, CI 468/470).
 */
function refreshAgent(qc: QueryClient, agentId: string | null, restart = false) {
  const opts = { cancelRefetch: restart };
  if (agentId) void qc.invalidateQueries({ queryKey: agentKeys.chats(agentId) }, opts);
  void qc.invalidateQueries({ queryKey: agentKeys.personal }, { cancelRefetch: false });
  void qc.invalidateQueries({ queryKey: queryKeys.me }, { cancelRefetch: false });
}

// ---------------------------------------------------------------- create, update, read (UI-SPEC § 4, § 5.8)

/**
 * New chat (UI-SPEC § 5.8): the chat is created by its first message (`POST /agents/:id/chats`, no empty chats), and
 * that message is delivered to the agent exactly like a DM message (D-02). The new row goes into the caches at once.
 */
export async function createAgentChat(
  qc: QueryClient,
  agentId: string,
  body: CreateAgentChatRequest,
): Promise<CreateAgentChatResponse> {
  const created = await api.post(`/api/v1/agents/${agentId}/chats`, {
    body,
    schema: CreateAgentChatResponse,
    signal: AbortSignal.timeout(30_000),
  });
  qc.setQueryData(agentKeys.chat(created.chat.id), created.chat);
  applyMessage(qc, created.message);
  refreshAgent(qc, agentId);
  return created;
}

export function useCreateAgentChat(agentId: string) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (body: CreateAgentChatRequest) => createAgentChat(qc, agentId, body) });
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
    onSettled: (_data, _err, { agentId, patch }) => {
      refreshAgent(qc, agentId);
      // What waited in the chat leaves the inbox with it, and comes back with it (ADR-0156).
      if (patch.archived !== undefined) void qc.invalidateQueries({ queryKey: inboxKeys.all });
    },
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

/** `POST /api/v1/agent-turns/:eventId/stop` (D-09): the server decides who may stop; 409 `turn_done` = already over. */
export function stopAgentTurn(eventId: string): Promise<AgentTurnStopResponse> {
  return api.post(`/api/v1/agent-turns/${encodeURIComponent(eventId)}/stop`, {
    body: {},
    schema: AgentTurnStopResponseSchema,
  });
}

/** The turn a Stop targets, and the agent's name for its words ("Stop Nova", "Nova stopped."). */
export interface TurnStopTarget {
  eventId: string;
  conversationId: string;
  /** null = the conversation's main list. */
  threadRootId: string | null;
  agentName: string;
}

/** `pending` while the POST runs, `stopped` once it answered, `done` when the turn had already finished (409). */
export type TurnStopPhase = "pending" | "stopped" | "done";
export interface TurnStopEntry extends TurnStopTarget {
  phase: TurnStopPhase;
  at: number;
}
export type TurnStops = Readonly<Record<string, TurnStopEntry>>;

/** How long "Stopped" stays in the line after a stop (UI-SPEC § 5.3). */
export const TURN_STOPPED_SHOWN_MS = 3_000;
/** A stopped or finished turn stays hidden this long, so a late typing ping or activity frame never brings it back. */
const TURN_STOP_KEEP_MS = 10 * 60_000;

/** Pure: whether a turn's typing and live row must hide (it stopped, or it had already finished). */
export const turnEnded = (stops: TurnStops | undefined, eventId: string | null | undefined): boolean => {
  const phase = eventId ? stops?.[eventId]?.phase : undefined;
  return phase === "stopped" || phase === "done";
};

/** Pure: whether a stop entry still shows (Stopping…, or Stopped for its 3 s). */
export const turnStopShown = (e: TurnStopEntry, now: number): boolean =>
  e.phase === "pending" || (e.phase === "stopped" && now - e.at < TURN_STOPPED_SHOWN_MS);

/** Writes (or removes) one turn's stop state; old entries are pruned on the way. */
export function putTurnStop(
  qc: QueryClient,
  entry: TurnStopEntry | { eventId: string; remove: true },
  now: number = Date.now(),
): void {
  qc.setQueryData<TurnStops>(agentKeys.turnStops, (prev) => {
    const next: Record<string, TurnStopEntry> = {};
    for (const [id, e] of Object.entries(prev ?? {})) {
      if (e.phase === "pending" || now - e.at < TURN_STOP_KEEP_MS) next[id] = e;
    }
    if ("remove" in entry) delete next[entry.eventId];
    else next[entry.eventId] = entry;
    return next;
  });
}

/**
 * Stop's mutation (D-09, A3; UI-SPEC § 5.3) with its state in the query cache and its callbacks in the mutation's own
 * options: the server's `agent.turn_stopped` can remove the typer (and the button) before the HTTP answer, and callbacks
 * passed to `mutate()` are dropped once their observer unmounts (the task Stop's 07.17.1.1.2-10 rule). One POST per
 * press and no optimistic clear: `pending` only disables the button; 200 = stopped (also when someone else stopped it
 * first); 409 = it had already finished, cleared silently (N2); anything else toasts and the button returns.
 */
export function turnStopMutation(
  qc: QueryClient,
  target: TurnStopTarget,
  notify: (text: string) => void = (text) => toast.error(text),
  stop: (eventId: string) => Promise<AgentTurnStopResponse> = stopAgentTurn,
): UseMutationOptions<AgentTurnStopResponse, unknown, void> {
  return {
    mutationKey: ["agent-turns", target.eventId, "stop"],
    mutationFn: () => stop(target.eventId),
    onMutate: () => putTurnStop(qc, { ...target, phase: "pending", at: Date.now() }),
    onSuccess: () => putTurnStop(qc, { ...target, phase: "stopped", at: Date.now() }),
    onError: (err) => {
      if (isApiError(err, 409)) {
        putTurnStop(qc, { ...target, phase: "done", at: Date.now() });
        return;
      }
      putTurnStop(qc, { eventId: target.eventId, remove: true });
      notify(`Couldn't stop ${target.agentName}. Try again.`);
    },
  };
}

/** Stop one running turn (`turnStopMutation`). */
export function useStopTurn(target: TurnStopTarget) {
  const qc = useQueryClient();
  return useMutation(turnStopMutation(qc, target));
}

/**
 * This browser's stop presses as React state. Re-renders when a "Stopped" passes its 3 s, so the line goes without any
 * new event.
 */
export function useTurnStops(): TurnStops {
  const { data } = useQuery({
    queryKey: agentKeys.turnStops,
    queryFn: () => ({}) as TurnStops,
    enabled: false,
    initialData: {} as TurnStops,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [, setTick] = useState(0);
  const now = Date.now();
  let next: number | null = null;
  for (const e of Object.values(data)) {
    if (e.phase !== "stopped") continue;
    const end = e.at + TURN_STOPPED_SHOWN_MS;
    if (end > now && (next === null || end < next)) next = end;
  }
  useEffect(() => {
    if (next === null) return;
    const t = window.setTimeout(() => setTick((n) => n + 1), Math.max(0, next - Date.now()) + 50);
    return () => window.clearTimeout(t);
  }, [next]);
  return data;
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
    // A new live message changes the id set: the names already known stay on screen while the next lookup runs.
    placeholderData: (prev) => prev,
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
  useTopic(
    userId ? topic("user", userId) : null,
    (frame) => onAgentChatFrame(qc, frame),
    undefined,
    () => refreshPersonalAgents(qc),
  );
}

function refreshPersonalAgents(qc: QueryClient) {
  refreshAfterReplay(qc, { queryKey: agentKeys.personal, exact: true });
}

/** `useAgentChatsLive`'s frame handler (exported for its test). */
export function onAgentChatFrame(
  qc: QueryClient,
  frame: { op: string; type?: string; data?: unknown },
): void {
  if (frame.op !== "ev") return;
  // The nav may have loaded an empty roster before another window created the
  // first personal agent. Only the owner's list can supply its DM and counts.
  if (frame.type === EventTypes.agentCreated) {
    const data = frame.data;
    if (data && typeof data === "object" && "scope" in data && data.scope === "personal") {
      refreshPersonalAgents(qc);
    }
    return;
  }
  if (frame.type === EventTypes.agentChatUpdated) {
    const ev = frame.data as AgentChatUpdatedEvent;
    // Archived on another device, or brought back by something new: what waits in the chat goes or returns with it,
    // and the ids say neither.
    void qc.invalidateQueries({ queryKey: inboxKeys.all });
    // A read in flight began before this change: restart it rather than keep its older answer.
    void qc.invalidateQueries({ queryKey: agentKeys.chat(ev.conversationId) });
    refreshAgent(qc, ev.agentId, true);
    return;
  }
  if (frame.type === EventTypes.conversationRead) {
    const ev = frame.data as ConversationReadEvent;
    const row = cachedAgentChat(qc, ev.conversationId);
    if (row) refreshAgent(qc, row.agentId);
  }
}
