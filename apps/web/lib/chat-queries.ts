"use client";

import {
  AgentList,
  type BotTurnActivity,
  type ChannelList,
  ChannelList as ChannelListSchema,
  ChannelMemberList,
  ChannelSummary,
  type ConversationNotificationSettings,
  ConversationNotificationSettings as ConversationNotificationSettingsSchema,
  type ConversationReadEvent,
  type CreateChannelRequest,
  type CreateDmRequest,
  type DmAgentCounterpart,
  type DmGroupCounterpart,
  type DmList,
  DmList as DmListSchema,
  type DmParticipant,
  type DmSummary,
  DmSummary as DmSummarySchema,
  type DmUserCounterpart,
  IanaTimeZone,
  type LearningInput,
  type MarkUnreadRequest,
  MENTION_KINDS,
  type Message,
  type MessageContextRefView,
  type MessageDeletedEvent,
  type MessageInvokedSkill,
  type MessagePage,
  MessagePage as MessagePageSchema,
  Message as MessageSchema,
  Ok,
  PinnedMessageList,
  type PinUpdatedEvent,
  type PostMessageRequest,
  type ReactionSummary,
  type ReactionUpdatedEvent,
  SavedList,
  type SaveUpdatedEvent,
  ThreadList,
  type ThreadReadEvent,
  type ThreadResponse,
  ThreadResponse as ThreadResponseSchema,
  type ThreadUpdatedEvent,
  type TurnActivityEvent,
  UNREAD_CAP,
  type UpdateChannelRequest,
  type UpdateConversationNotificationSettingsRequest,
} from "@ocw/contracts";
import {
  type InfiniteData,
  type Query,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { mergeCard } from "./agent-cards";
import { api, isApiError } from "./api";
import { boardKeys } from "./board-queries";
import { reactionFromEvent, startReactionEdit } from "./chat-reaction-edits";
import { requireSafeChatIntent } from "./secret-preflight";

export const chatKeys = {
  channels: ["chat", "channels"] as const,
  channel: (id: string) => ["chat", "channel", id] as const,
  members: (id: string) => ["chat", "members", id] as const,
  messages: (id: string) => ["chat", "messages", id] as const,
  /** A detached window around a permalink target; shares the `messages` prefix so updates reach both. */
  around: (id: string, anchorId: string) => ["chat", "messages", id, "around", anchorId] as const,
  thread: (rootId: string) => ["chat", "thread", rootId] as const,
  threads: ["chat", "thread"] as const,
  pins: (convId: string) => ["chat", "pins", convId] as const,
  quote: (conversationId: string, messageId: string) => ["chat", "quote", conversationId, messageId] as const,
  allMessages: ["chat", "messages"] as const,
  saved: ["chat", "saved"] as const,
  /** The Threads view (CHAT-02); not under the `thread` prefix of single threads. */
  threadList: ["chat", "thread-list"] as const,
  agents: ["chat", "agents"] as const,
  dms: ["chat", "dms"] as const,
  /** 07.8-20: the running bot turns of a conversation (ephemeral `turn.activity`); not under `messages`. */
  turnActivity: (convId: string) => ["chat", "turn-activity", convId] as const,
};

function retryUnlessClientError(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 2;
}

// ---------------------------------------------------------------- channels

export function useChannels() {
  return useQuery({
    queryKey: chatKeys.channels,
    queryFn: ({ signal }) => api.get("/api/v1/channels", { schema: ChannelListSchema, signal }),
    retry: retryUnlessClientError,
    staleTime: 30_000,
  });
}

export function useCreateChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateChannelRequest) =>
      api.post("/api/v1/channels", { body, schema: ChannelSummary }),
    onSuccess: (channel) => {
      qc.setQueryData<ChannelList>(chatKeys.channels, (prev) =>
        prev
          ? {
              ...prev,
              channels: [...prev.channels.filter((c) => c.id !== channel.id), channel].sort((a, b) =>
                (a.name ?? "").localeCompare(b.name ?? ""),
              ),
            }
          : prev,
      );
      void qc.invalidateQueries({ queryKey: chatKeys.channels });
    },
  });
}

/** Drop the old label even if the next list request fails. A response that
 * started before revocation must not put the entry back in the sidebar. */
export function removeRevokedChannel(qc: QueryClient, id: string) {
  void qc.cancelQueries({ queryKey: chatKeys.channels });
  qc.setQueryData<ChannelList>(chatKeys.channels, (list) =>
    list ? { ...list, channels: list.channels.filter((item) => item.id !== id) } : list,
  );
  for (const key of [
    chatKeys.channel(id),
    chatKeys.members(id),
    chatKeys.messages(id),
    chatKeys.pins(id),
    chatKeys.turnActivity(id),
    boardKeys.board(id),
  ]) {
    qc.removeQueries({ queryKey: key });
  }
  for (const [queryKey, thread] of qc.getQueriesData<ThreadResponse>({ queryKey: chatKeys.threads })) {
    if (thread?.root.conversationId === id) qc.removeQueries({ queryKey, exact: true });
  }
  invalidateQuotes(qc, id, undefined, true);
  void qc.invalidateQueries({ queryKey: chatKeys.channels });
}

function patchChannel(qc: QueryClient, id: string, patch: Partial<ChannelSummary>) {
  qc.setQueryData<ChannelList>(chatKeys.channels, (prev) =>
    prev ? { ...prev, channels: prev.channels.map((c) => (c.id === id ? { ...c, ...patch } : c)) } : prev,
  );
}

/** CHAT-02: move a channel to another unit (or the organization) and/or change its topic (owner or admin). */
export function useUpdateChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateChannelRequest }) =>
      api.patch(`/api/v1/channels/${id}`, { body, schema: ChannelSummary }),
    onSuccess: (channel) => {
      patchChannel(qc, channel.id, channel);
      qc.setQueryData(chatKeys.channel(channel.id), channel);
      void qc.invalidateQueries({ queryKey: chatKeys.channels });
    },
  });
}

export function useChannelAction(action: "join" | "leave" | "archive") {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post(`/api/v1/channels/${id}/${action}`, { body: {} }),
    onSuccess: (_res, id) => {
      if (action === "join") patchChannel(qc, id, { isMember: true });
      void qc.invalidateQueries({ queryKey: chatKeys.channels });
      void qc.invalidateQueries({ queryKey: chatKeys.members(id) });
    },
  });
}

/** Moves the caller's channel read cursor forward (server keeps the max); see `markConversationRead`. */
export function markRead(qc: QueryClient, id: string, seq: number) {
  markConversationRead(qc, id, seq);
}

/** A new top-level message arrived on a channel the user is not looking at. */
/** The list preview of a message body, like the API's `lastMessagePreview` (one line, ≤ 140 chars). */
export function previewOf(body: string): string | null {
  return body.replace(/\s+/g, " ").trim().slice(0, 140) || null;
}

export function bumpLatest(qc: QueryClient, id: string, seq: number, createdAt: string, body?: string) {
  const list = qc.getQueryData<ChannelList>(chatKeys.channels);
  const ch = list?.channels.find((c) => c.id === id);
  if (!ch || ch.latestMessageSeq >= seq) return;
  patchChannel(qc, id, {
    latestMessageSeq: seq,
    lastMessageAt: createdAt,
    ...(body !== undefined ? { lastMessagePreview: previewOf(body) } : {}),
  });
}

// ---------------------------------------------------------------- direct conversations (D-03)

export type BotDm = DmSummary & { counterpart: DmAgentCounterpart };

/** A DM with a bot (Phase 3.1); human and group DMs carry another counterpart kind. */
export function isBotDm(d: DmSummary): d is BotDm {
  return d.counterpart.kind === "agent";
}

export type HumanDm = DmSummary & { counterpart: DmUserCounterpart };
export type GroupDm = DmSummary & { counterpart: DmGroupCounterpart };

export function isHumanDm(d: DmSummary): d is HumanDm {
  return d.counterpart.kind === "user";
}

export function isGroupDm(d: DmSummary): d is GroupDm {
  return d.counterpart.kind === "group";
}

/**
 * Opens (or finds) the direct conversation with `participants` (the caller is implied): one person or bot → a
 * DM, two or more → a group DM (CHAT-04). The result lands in the sidebar's list right away.
 */
export async function createDm(qc: QueryClient, participants: DmParticipant[]): Promise<DmSummary> {
  const body: CreateDmRequest = { participants };
  const dm = await api.post("/api/v1/dms", { body, schema: DmSummarySchema });
  qc.setQueryData<DmList>(chatKeys.dms, (prev) =>
    prev ? { ...prev, dms: [dm, ...prev.dms.filter((d) => d.id !== dm.id)] } : prev,
  );
  void qc.invalidateQueries({ queryKey: chatKeys.dms });
  return dm;
}

/** The caller's direct conversations: bots (personal and team), people and groups, for the sidebar. */
export function useDms() {
  return useQuery({
    queryKey: chatKeys.dms,
    queryFn: ({ signal }) => api.get("/api/v1/dms", { schema: DmListSchema, signal }),
    retry: retryUnlessClientError,
    staleTime: 30_000,
  });
}

function patchDm(qc: QueryClient, id: string, patch: Partial<DmList["dms"][number]>) {
  qc.setQueryData<DmList>(chatKeys.dms, (prev) =>
    prev ? { ...prev, dms: prev.dms.map((d) => (d.id === id ? { ...d, ...patch } : d)) } : prev,
  );
}

/** Moves the caller's DM read cursor forward (server keeps the max); see `markConversationRead`. */
export function markDmRead(qc: QueryClient, id: string, seq: number) {
  markConversationRead(qc, id, seq);
}

/** `markConversationRead` as a hook, for components that only hold the conversation id. */
export function useMarkConversationRead() {
  const qc = useQueryClient();
  return (id: string, seq: number) => markConversationRead(qc, id, seq);
}

/** A new top-level message arrived in a DM (sidebar unread dot). */
export function bumpDmLatest(qc: QueryClient, id: string, seq: number, createdAt: string, body?: string) {
  const dm = qc.getQueryData<DmList>(chatKeys.dms)?.dms.find((d) => d.id === id);
  if (!dm || dm.latestMessageSeq >= seq) return;
  patchDm(qc, id, {
    latestMessageSeq: seq,
    lastMessageAt: createdAt,
    ...(body !== undefined ? { lastMessagePreview: previewOf(body) } : {}),
  });
}

// ---------------------------------------------------------------- members & agents

export function useChannelMembers(id: string | null) {
  return useQuery({
    enabled: !!id,
    queryKey: chatKeys.members(id ?? ""),
    queryFn: ({ signal }) => api.get(`/api/v1/channels/${id}/members`, { schema: ChannelMemberList, signal }),
    retry: retryUnlessClientError,
  });
}

export function useAddChannelMember(channelId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { kind: "user" | "agent"; id: string }) =>
      api.post(`/api/v1/channels/${channelId}/members`, { body, schema: ChannelMemberList }),
    onSuccess: (members) => {
      qc.setQueryData(chatKeys.members(channelId), members);
      patchChannel(qc, channelId, { memberCount: members.members.length });
    },
  });
}

/** Bots of the org. Tolerates a missing agents API (404) so chat works before the bots module ships. */
export function useAgents() {
  return useQuery({
    queryKey: chatKeys.agents,
    queryFn: async ({ signal }) => {
      try {
        return await api.get("/api/v1/agents", { schema: AgentList, signal });
      } catch (err) {
        if (isApiError(err, 404)) return { agents: [] };
        throw err;
      }
    },
    retry: retryUnlessClientError,
    staleTime: 60_000,
  });
}

// ---------------------------------------------------------------- messages

// A Work Zone marker changes a viewer-specific card, not the surrounding
// history. Keep the affected IDs across coalesced events and cancelled reads.
const pendingCards = new WeakMap<Query, Set<string>>();
export function refreshWindowCards(query: Query, ids: Set<string> | null) {
  if (!ids) pendingCards.delete(query);
  else if (ids.size) pendingCards.set(query, new Set([...(pendingCards.get(query) ?? []), ...ids]));
}

async function readWindow(qc: QueryClient, convId: string, signal: AbortSignal, anchorId?: string | null) {
  const key = windowKey(convId, anchorId);
  const query = qc.getQueryCache().find({ queryKey: key, exact: true });
  const pending = query && pendingCards.get(query);
  const get = (around?: string | null) =>
    api.get(
      `/api/v1/conversations/${convId}/messages?limit=50${around ? `&around=${encodeURIComponent(around)}` : ""}`,
      { schema: MessagePageSchema, signal },
    );
  const before = qc.getQueryData<MessagePage>(key);
  if (!query || !pending || !before) return get(anchorId);
  const ids = new Set(before.messages.filter((m) => pending.has(m.id)).map((m) => m.id));
  const fresh = new Map<string, Message>();
  for (const id of ids) {
    // One window can cover several nearby markers. A detached window never
    // grows to include a new arrival outside its current bounds.
    const page = await get(id);
    signal.throwIfAborted();
    if (page.anchorId !== id || page.threadRootId) continue;
    for (const row of page.messages) {
      if (!ids.delete(row.id)) continue;
      if (
        row.conversationId === convId &&
        row.threadId === null &&
        !row.deletedAt &&
        row.authorKind === "system" &&
        row.authorId === null &&
        row.status === "sent" &&
        row.body === "Work Zone update" &&
        row.card?.workCard
      )
        fresh.set(row.id, row);
    }
  }
  signal.throwIfAborted();
  if (pendingCards.get(query) === pending) pendingCards.delete(query);
  // Paging, reactions and live inserts may have run during the read.
  const current = qc.getQueryData<MessagePage>(key) ?? before;
  return {
    ...current,
    messages: current.messages.map((message) => {
      const updated = fresh.get(message.id);
      if (
        !updated ||
        message.card ||
        message.deletedAt ||
        message.threadId !== null ||
        message.organizationId !== updated.organizationId ||
        message.conversationId !== convId ||
        message.seq !== updated.seq ||
        message.authorKind !== "system" ||
        message.authorId !== null ||
        message.status !== "sent" ||
        message.body !== updated.body
      )
        return message;
      return { ...message, card: updated.card };
    }),
  };
}

export function useMessages(channelId: string, enabled: boolean) {
  const qc = useQueryClient();
  return useQuery({
    enabled,
    queryKey: chatKeys.messages(channelId),
    queryFn: ({ signal }) => readWindow(qc, channelId, signal),
    retry: retryUnlessClientError,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 5 * 60_000,
  });
}

/** The cache key of the window a view shows: the live tail, or the detached window around `anchorId`. */
const windowKey = (convId: string, anchorId?: string | null) =>
  anchorId ? chatKeys.around(convId, anchorId) : chatKeys.messages(convId);

/**
 * The page around a permalink target (CHAT-14): older and newer neighbours of the anchor (a thread reply
 * resolves to its root, `threadRootId`). Detached from the live tail: live messages never grow it at the bottom.
 */
export function useMessagesAround(convId: string, anchorId: string | null) {
  const qc = useQueryClient();
  return useQuery({
    enabled: !!anchorId,
    queryKey: chatKeys.around(convId, anchorId ?? ""),
    queryFn: ({ signal }) => readWindow(qc, convId, signal, anchorId),
    retry: retryUnlessClientError,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
  });
}

/** Prepends the previous page to the shown window (the tail, or the detached window when `anchorId` is set). */
export async function loadOlder(
  qc: QueryClient,
  channelId: string,
  anchorId?: string | null,
): Promise<boolean> {
  const key = windowKey(channelId, anchorId);
  const page = qc.getQueryData<MessagePage>(key);
  if (!page?.nextBefore) return false;
  const older = await api.get(
    `/api/v1/conversations/${channelId}/messages?limit=50&before=${page.nextBefore}`,
    { schema: MessagePageSchema },
  );
  qc.setQueryData<MessagePage>(key, (prev) => {
    if (!prev) return prev;
    const known = new Set(prev.messages.map((m) => m.id));
    return {
      ...prev,
      messages: [...older.messages.filter((m) => !known.has(m.id)), ...prev.messages],
      nextBefore: older.nextBefore,
    };
  });
  return older.nextBefore !== null;
}

/** Appends the next page (`after=<nextAfter>`) to a detached window; false once it reached the live end. */
export async function loadNewer(qc: QueryClient, convId: string, anchorId: string): Promise<boolean> {
  const key = chatKeys.around(convId, anchorId);
  const page = qc.getQueryData<MessagePage>(key);
  if (!page?.nextAfter) return false;
  const newer = await api.get(`/api/v1/conversations/${convId}/messages?limit=50&after=${page.nextAfter}`, {
    schema: MessagePageSchema,
  });
  qc.setQueryData<MessagePage>(key, (prev) => {
    if (!prev) return prev;
    const known = new Set(prev.messages.map((m) => m.id));
    return {
      ...prev,
      messages: [...prev.messages, ...newer.messages.filter((m) => !known.has(m.id))],
      nextAfter: newer.nextAfter ?? null,
    };
  });
  return (newer.nextAfter ?? null) !== null;
}

/**
 * A detached window that reached the live end folds into the tail page (same rows, so the scroll position holds)
 * and the view is live again. The tail keeps its live updates; the window adds the older history.
 */
export function rejoinTail(qc: QueryClient, convId: string, anchorId: string): boolean {
  const win = qc.getQueryData<MessagePage>(chatKeys.around(convId, anchorId));
  const tail = qc.getQueryData<MessagePage>(chatKeys.messages(convId));
  if (!win || win.nextAfter || !tail) return false;
  const byId = new Map<string, Message>();
  for (const m of win.messages) byId.set(m.id, m);
  for (const m of tail.messages) byId.set(m.id, m);
  const messages = [...byId.values()].sort((a, b) => a.seq - b.seq);
  const winFirst = win.messages[0]?.seq ?? Number.POSITIVE_INFINITY;
  const tailFirst = tail.messages[0]?.seq ?? Number.POSITIVE_INFINITY;
  qc.setQueryData<MessagePage>(chatKeys.messages(convId), {
    ...tail,
    messages,
    nextBefore: winFirst <= tailFirst ? win.nextBefore : tail.nextBefore,
  });
  return true;
}

export function useThread(rootId: string | null) {
  return useQuery({
    enabled: !!rootId,
    queryKey: chatKeys.thread(rootId ?? ""),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/messages/${rootId}/thread`, { schema: ThreadResponseSchema, signal }),
    retry: retryUnlessClientError,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * The browser's IANA time zone, so a bot can answer with the poster's local date and time (D-12). Checked
 * against the same contract the API enforces (e.g. Chrome's `Etc/Unknown` is dropped), so a zone can never
 * make a post fail: without one the bot simply gets UTC.
 */
function browserTimeZone(): string | undefined {
  try {
    const parsed = IanaTimeZone.safeParse(Intl.DateTimeFormat().resolvedOptions().timeZone);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function postMessage(
  channelId: string,
  body: Pick<
    PostMessageRequest,
    | "body"
    | "quotedMessageId"
    | "threadRootId"
    | "fileRef"
    | "contextRefs"
    | "attachmentIds"
    | "learningInput"
  > & {
    clientMessageId: string;
  },
): Promise<Message> {
  requireSafeChatIntent(body.body);
  const clientTimeZone = browserTimeZone();
  return api.post(`/api/v1/conversations/${channelId}/messages`, {
    body: clientTimeZone ? { ...body, clientTimeZone } : body,
    schema: MessageSchema,
    // No answer by then counts as undelivered. Sending it again is safe: the API knows the `clientMessageId`.
    signal: AbortSignal.timeout(30_000),
  });
}

/**
 * Applies a message (from the POST response or a `message.created` event) to the caches, idempotently. A
 * top-level message joins the live tail only: a detached permalink window never grows at the bottom by itself.
 */
export function applyMessage(qc: QueryClient, message: Message) {
  // 07.8-20: the reply that carries a turn's activity ends that turn's live label.
  if (message.activity) finishTurnActivity(qc, message.conversationId, message.activity.eventId);
  // 07.25 (D-30): only the poster's response carries a question's `fileRef` (realtime frames never do), so when the
  // frame put the message first, the response still adds the chip to it.
  const { fileRef, contextRefs, turnModel, botQueue, quote } = message;
  if (message.hasQuote && !quote) {
    const queryKey = message.threadId
      ? chatKeys.thread(message.threadId)
      : chatKeys.messages(message.conversationId);
    void qc.invalidateQueries({ queryKey });
  }
  const hasRefs = !!(quote || fileRef || contextRefs || turnModel || botQueue);
  const hydrateActivity = message.activity && message.activity.filesChanged === undefined;

  const withRef = (m: Message): Message =>
    m.id === message.id
      ? {
          ...m,
          ...(fileRef ? { fileRef } : {}),
          ...(quote ? { quote } : {}),
          ...(contextRefs ? { contextRefs } : {}),
          ...(turnModel ? { turnModel } : {}),
          ...(botQueue ? { botQueue } : {}),
        }
      : m;
  if (message.threadId) {
    qc.setQueryData<ThreadResponse>(chatKeys.thread(message.threadId), (prev) => {
      if (!prev) return prev;
      if (prev.replies.some((r) => r.id === message.id))
        return hasRefs ? { ...prev, replies: prev.replies.map(withRef) } : prev;
      const replies = [...prev.replies, message].sort((a, b) => a.seq - b.seq);
      const participants = prev.participants.some(
        (p) => p.kind === message.author?.kind && p.id === message.author?.id,
      )
        ? prev.participants
        : message.author
          ? [...prev.participants, message.author]
          : prev.participants;
      return { ...prev, replies, participants };
    });
    if (hydrateActivity) void qc.invalidateQueries({ queryKey: chatKeys.thread(message.threadId) });
    return;
  }
  qc.setQueryData<MessagePage>(chatKeys.messages(message.conversationId), (prev) => {
    if (!prev) return prev;
    if (prev.messages.some((m) => m.id === message.id))
      return hasRefs ? { ...prev, messages: prev.messages.map(withRef) } : prev;
    return { ...prev, messages: [...prev.messages, message].sort((a, b) => a.seq - b.seq) };
  });
  if (hydrateActivity) void qc.invalidateQueries({ queryKey: chatKeys.messages(message.conversationId) });
}

/**
 * Patches every message window of a conversation: the live tail and any detached permalink window (they share
 * the `chatKeys.messages` prefix). Only creation is tail-only (`applyMessage`).
 */
function patchWindows(qc: QueryClient, convId: string, patch: (m: Message) => Message) {
  qc.setQueriesData<MessagePage>({ queryKey: chatKeys.messages(convId) }, (prev) =>
    prev ? { ...prev, messages: prev.messages.map(patch) } : prev,
  );
}

export function applyThreadUpdate(qc: QueryClient, channelId: string, ev: ThreadUpdatedEvent) {
  const patch = (m: Message): Message =>
    m.id === ev.rootId
      ? {
          ...m,
          replyCount: ev.replyCount,
          lastReplyAt: ev.lastReplyAt,
          replyParticipants: ev.replyParticipants,
        }
      : m;
  patchWindows(qc, channelId, patch);
  qc.setQueryData<ThreadResponse>(chatKeys.thread(ev.rootId), (prev) =>
    prev ? { ...prev, root: patch(prev.root) } : prev,
  );
}

// ---------------------------------------------------------------- edit (CHAT-06)

export function editMessage(id: string, body: string, learningInput?: LearningInput): Promise<Message> {
  requireSafeChatIntent(body);
  return api.patch(`/api/v1/messages/${id}`, {
    body: { body, ...(learningInput ? { learningInput } : {}) },
    schema: MessageSchema,
  });
}

/**
 * Merges a changed message into a cached one. Realtime payloads omit viewer-specific fields (P-04), so the
 * cached `reactions`, `pinned`, `saved`, `attachments`, the root's `replyParticipants` and a card's viewer fields
 * survive the update.
 */
function mergeMessage(prev: Message, next: Message): Message {
  return {
    ...prev,
    ...next,
    reactions: next.reactions ?? prev.reactions,
    pinned: next.pinned ?? prev.pinned,
    saved: next.saved ?? prev.saved,
    attachments: next.attachments ?? prev.attachments,
    replyParticipants: next.replyParticipants ?? prev.replyParticipants,
    // Agent Cards (06-15): the viewer's `following` / `viewerCan` survive a realtime copy of the card.
    ...(next.card ? { card: mergeCard(prev.card, next.card) } : {}),
  };
}

/** Strip the preview synchronously before starting new viewer-authorized reads. */
export function invalidateQuotes(
  qc: QueryClient,
  conversationId: string,
  sourceId?: string,
  revoked = false,
) {
  const draftKey = sourceId ? chatKeys.quote(conversationId, sourceId) : ["chat", "quote", conversationId];
  if (revoked) qc.removeQueries({ queryKey: draftKey });
  else if (!sourceId || qc.getQueryState(draftKey)) void qc.invalidateQueries({ queryKey: draftKey });
  const changedKeys = new Set<readonly unknown[]>();
  const matchesQuote = (m: Message) =>
    m.conversationId === conversationId &&
    m.quote?.state === "available" &&
    (!sourceId || m.quote.id === sourceId);
  // An agent reply in another conversation may display the same channel
  // or one of its threads. Never match by display name or an ID prefix.
  const channelPath = `/chat/${conversationId}`;
  const matchesContext = (ref: MessageContextRefView) =>
    revoked && ref.kind !== "work_session" && ref.readable && ref.href?.split("?", 1)[0] === channelPath;
  const matches = (m: Message) => matchesQuote(m) || !!m.contextRefs?.some(matchesContext);
  const patch = (m: Message): Message => {
    const updated: Message = matchesQuote(m) ? { ...m, quote: { state: "unavailable" } } : m;
    if (!updated.contextRefs?.some(matchesContext)) return updated;
    return {
      ...updated,
      contextRefs: updated.contextRefs.map((item) =>
        matchesContext(item) ? { ...item, readable: false, label: null, href: null } : item,
      ),
    };
  };
  const refresh = <T>(key: readonly unknown[], change: (prev: T) => T) => {
    for (const [queryKey, prev] of qc.getQueriesData<T>({ queryKey: key })) {
      // A response started before revocation can introduce a reference for the
      // first time. Cancel even a first load and let active readers fetch again.
      const pending = revoked && qc.getQueryState(queryKey)?.fetchStatus !== "idle";
      const updated = prev && change(prev);
      if (prev === updated && !pending) continue;
      void qc.cancelQueries({ queryKey, exact: true });
      if (prev !== updated) qc.setQueryData(queryKey, updated);
      changedKeys.add(queryKey);
    }
  };
  refresh<MessagePage>(revoked ? chatKeys.allMessages : chatKeys.messages(conversationId), (pg) =>
    pg.messages.some(matches) ? { ...pg, messages: pg.messages.map(patch) } : pg,
  );
  refresh<ThreadResponse>(chatKeys.threads, (t) =>
    matches(t.root) || t.replies.some(matches)
      ? { ...t, root: patch(t.root), replies: t.replies.map(patch) }
      : t,
  );
  refresh<PinnedMessageList>(revoked ? ["chat", "pins"] : chatKeys.pins(conversationId), (p) =>
    p.pins.some((item) => matches(item.message))
      ? { ...p, pins: p.pins.map((item) => ({ ...item, message: patch(item.message) })) }
      : p,
  );
  const removed = (m: Message) => revoked && m.conversationId === conversationId;
  refresh<InfiniteData<SavedList>>(chatKeys.saved, (d) =>
    d.pages.some((pg) => pg.items.some((item) => removed(item.message) || matches(item.message)))
      ? {
          ...d,
          pages: d.pages.map((pg) => ({
            ...pg,
            items: pg.items
              .filter((item) => !removed(item.message))
              .map((item) => ({ ...item, message: patch(item.message) })),
          })),
        }
      : d,
  );
  refresh<InfiniteData<ThreadList>>(chatKeys.threadList, (d) => {
    let affected = false;
    let unreadRemoved = 0;
    for (const page of d.pages) {
      for (const t of page.threads) {
        if (removed(t.root)) {
          affected = true;
          if (t.unreadReplies > 0) unreadRemoved++;
        } else if (matches(t.root) || t.lastReplies?.some(matches)) {
          affected = true;
        }
      }
    }
    if (!affected) return d;
    return {
      ...d,
      pages: d.pages.map((pg, index) => ({
        ...pg,
        ...(index === 0 && unreadRemoved && pg.unreadThreads !== undefined
          ? { unreadThreads: Math.max(0, pg.unreadThreads - unreadRemoved) }
          : {}),
        threads: pg.threads
          .filter((t) => !removed(t.root))
          .map((t) => ({
            ...t,
            root: patch(t.root),
            lastReplies: t.lastReplies?.map(patch),
          })),
      })),
    };
  });
  for (const queryKey of changedKeys) void qc.invalidateQueries({ queryKey, exact: true });
}

/** Applies an edited message (PATCH response or `message.updated`) to the page and thread caches. */
export function applyMessageUpdate(qc: QueryClient, message: Message) {
  invalidateQuotes(qc, message.conversationId, message.id);
  if (message.activity) finishTurnActivity(qc, message.conversationId, message.activity.eventId);
  // 07.27-40: a realtime frame carries a `/name` invocation as stored (no `readable`, the manifest hash as version);
  // the viewer's title and version label come only from the REST read. A copy already resolved keeps them; a first
  // arrival refetches the page so the read resolves it.
  let unresolved = message.invokedSkill !== undefined && message.invokedSkill.readable === undefined;
  const patch = (m: Message) => {
    if (m.id !== message.id) return m;
    const prev = m.invokedSkill;
    const next = message.invokedSkill;
    if (next && next.readable === undefined && prev?.readable !== undefined && sameInvocation(prev, next)) {
      unresolved = false;
      return mergeMessage(m, { ...message, invokedSkill: prev });
    }
    return mergeMessage(m, message);
  };
  if (message.threadId) {
    qc.setQueryData<ThreadResponse>(chatKeys.thread(message.threadId), (prev) =>
      prev ? { ...prev, replies: prev.replies.map(patch) } : prev,
    );
    if (unresolved) void qc.invalidateQueries({ queryKey: chatKeys.thread(message.threadId) });
    return;
  }
  patchWindows(qc, message.conversationId, patch);
  qc.setQueryData<ThreadResponse>(chatKeys.thread(message.id), (prev) =>
    prev ? { ...prev, root: patch(prev.root) } : prev,
  );
  if (unresolved) void qc.invalidateQueries({ queryKey: chatKeys.messages(message.conversationId) });
}

/** The same `/name` invocation (the stored part): a viewer's resolved copy of it stays valid. */
function sameInvocation(a: MessageInvokedSkill, b: MessageInvokedSkill): boolean {
  return a.skillId === b.skillId && a.name === b.name && a.state === b.state;
}

// ---------------------------------------------------------------- delete (CHAT-06, P-05)

export function deleteMessage(id: string): Promise<{ ok: true }> {
  return api.del(`/api/v1/messages/${id}`, { schema: Ok });
}

/**
 * Applies a delete (DELETE response or `message.deleted`) to the page and thread caches: the message becomes a
 * tombstone (empty body, no reactions or attachments). The list hides it unless it still has replies.
 */
export function applyMessageDeleted(qc: QueryClient, ev: MessageDeletedEvent) {
  invalidateQuotes(qc, ev.conversationId, ev.messageId);
  const tomb = (m: Message): Message =>
    m.id === ev.messageId
      ? {
          ...m,
          body: "",
          mentions: [],
          deletedAt: ev.deletedAt,
          quote: undefined,
          hasQuote: undefined,
          replyCount: ev.replyCount,
          reactions: [],
          attachments: [],
          pinned: false,
          card: undefined,
        }
      : m;
  if (ev.threadId) {
    qc.setQueryData<ThreadResponse>(chatKeys.thread(ev.threadId), (prev) =>
      prev ? { ...prev, replies: prev.replies.map(tomb) } : prev,
    );
    return;
  }
  patchWindows(qc, ev.conversationId, tomb);
  qc.setQueryData<ThreadResponse>(chatKeys.thread(ev.messageId), (prev) =>
    prev ? { ...prev, root: tomb(prev.root) } : prev,
  );
}

// ---------------------------------------------------------------- reactions (CHAT-07)

/**
 * Applies `patch` to one message wherever it is cached: a reply in its thread, a top-level message in every window
 * of its conversation and as the root of its thread.
 */
function patchMessage(
  qc: QueryClient,
  at: { messageId: string; conversationId: string; threadId: string | null },
  patch: (m: Message) => Message,
) {
  const one = (m: Message) => (m.id === at.messageId ? patch(m) : m);
  if (at.threadId) {
    qc.setQueryData<ThreadResponse>(chatKeys.thread(at.threadId), (prev) =>
      prev ? { ...prev, replies: prev.replies.map(one) } : prev,
    );
    return;
  }
  patchWindows(qc, at.conversationId, one);
  qc.setQueryData<ThreadResponse>(chatKeys.thread(at.messageId), (prev) =>
    prev ? { ...prev, root: one(prev.root) } : prev,
  );
}

/** One emoji's chip set to `next` (removed when null or at count 0); a new emoji goes last (first-reaction order). */
function withReaction(m: Message, emoji: string, next: ReactionSummary | null): Message {
  if (m.deletedAt) return m;
  const list = m.reactions ?? [];
  const i = list.findIndex((r) => r.emoji === emoji);
  if (!next || next.count <= 0) return i < 0 ? m : { ...m, reactions: list.filter((r) => r.emoji !== emoji) };
  if (i < 0) return { ...m, reactions: [...list, next] };
  return { ...m, reactions: list.map((r, j) => (j === i ? next : r)) };
}

/**
 * Applies the absolute count and first reactors from `reaction.updated` (P-04).
 * A partial list alone cannot rule out the viewer's own reaction.
 */
export function applyReactionUpdate(qc: QueryClient, ev: ReactionUpdatedEvent, meId: string) {
  // A queue change or a reconnect can have started a page read before this
  // event. An older snapshot must not undo the live count. Restart only
  // overlapping reads so the viewer still gets fresh queue and thread data.
  const pending: (readonly unknown[])[] = [];
  const restart = (queryKey: readonly unknown[]) => {
    const state = qc.getQueryState(queryKey);
    if (!state || state.fetchStatus === "idle") return;
    void qc.cancelQueries({ queryKey, exact: true });
    pending.push(queryKey);
  };
  restart(chatKeys.thread(ev.threadId ?? ev.messageId));
  if (!ev.threadId) {
    for (const { queryKey } of qc
      .getQueryCache()
      .findAll({ queryKey: chatKeys.messages(ev.conversationId) })) {
      restart(queryKey);
    }
  }
  const confirmed = reactionFromEvent(qc, ev, meId);
  patchMessage(qc, ev, (m) => {
    const prev = m.reactions?.find((r) => r.emoji === ev.emoji);
    const mine = confirmed ?? prev?.mine ?? false;
    return withReaction(m, ev.emoji, { emoji: ev.emoji, count: ev.count, mine, members: ev.members });
  });
  for (const queryKey of pending) void qc.invalidateQueries({ queryKey, exact: true });
}

/**
 * Update all cached copies immediately. A failed request only reverts its own pending change.
 * The caller still gets the error for its toast.
 */
export async function toggleReaction(qc: QueryClient, message: Message, emoji: string, meId: string) {
  const before = message.reactions?.find((r) => r.emoji === emoji) ?? null;
  const adding = !before?.mine;
  const me = { kind: "user" as const, id: meId };
  const others = (before?.members ?? []).filter((x) => !(x.kind === "user" && x.id === meId));
  const optimistic: ReactionSummary = {
    emoji,
    count: (before?.count ?? 0) + (adding ? 1 : -1),
    mine: adding,
    members: adding ? [...others, me].slice(0, 20) : others,
  };
  const at = { messageId: message.id, conversationId: message.conversationId, threadId: message.threadId };
  const finish = startReactionEdit(qc, meId, message.id, before, optimistic);
  patchMessage(qc, at, (m) => withReaction(m, emoji, optimistic));
  const path = `/api/v1/messages/${message.id}/reactions/${encodeURIComponent(emoji)}`;
  try {
    if (adding) await api.put(path, { body: {}, schema: Ok });
    else await api.del(path, { schema: Ok });
    finish(true);
  } catch (err) {
    const rollback = finish(false);
    if (rollback)
      patchMessage(qc, at, (m) => {
        const next = rollback(m.reactions?.find((r) => r.emoji === emoji));
        return next === undefined ? m : withReaction(m, emoji, next);
      });
    throw err;
  }
}

// ---------------------------------------------------------------- pins (CHAT-13)

/** The pinned messages of a conversation, newest pin first. */
export function usePins(convId: string, enabled = true) {
  return useQuery({
    enabled: enabled && !!convId,
    queryKey: chatKeys.pins(convId),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/conversations/${convId}/pins`, { schema: PinnedMessageList, signal }),
    retry: retryUnlessClientError,
    staleTime: 60_000,
  });
}

export function pinMessage(convId: string, messageId: string): Promise<{ ok: true }> {
  return api.put(`/api/v1/conversations/${convId}/pins/${messageId}`, { body: {}, schema: Ok });
}

export function unpinMessage(convId: string, messageId: string): Promise<{ ok: true }> {
  return api.del(`/api/v1/conversations/${convId}/pins/${messageId}`, { schema: Ok });
}

/** Patches one message by id in every window of `convId` and in every cached thread (as root or reply). */
function patchById(qc: QueryClient, convId: string, messageId: string, patch: (m: Message) => Message) {
  const one = (m: Message) => (m.id === messageId ? patch(m) : m);
  patchWindows(qc, convId, one);
  qc.setQueriesData<ThreadResponse>({ queryKey: chatKeys.threads }, (prev) =>
    prev && (prev.root.id === messageId || prev.replies.some((r) => r.id === messageId))
      ? { ...prev, root: one(prev.root), replies: prev.replies.map(one) }
      : prev,
  );
}

/** Applies `pin.updated` (or a local pin/unpin): the message's `pinned` flag everywhere, then the pins list. */
export function applyPinUpdate(
  qc: QueryClient,
  ev: Pick<PinUpdatedEvent, "conversationId" | "messageId" | "pinned">,
) {
  patchById(qc, ev.conversationId, ev.messageId, (m) => ({ ...m, pinned: ev.pinned }));
  if (!ev.pinned) {
    qc.setQueryData<PinnedMessageList>(chatKeys.pins(ev.conversationId), (prev) =>
      prev ? { pins: prev.pins.filter((p) => p.message.id !== ev.messageId) } : prev,
    );
  }
  void qc.invalidateQueries({ queryKey: chatKeys.pins(ev.conversationId) });
}

// ---------------------------------------------------------------- personal saves (CHAT-13)

/** The member's Saved list, newest first, paged on `nextCursor`. */
export function useSaved() {
  return useInfiniteQuery({
    queryKey: chatKeys.saved,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.get(`/api/v1/saved?limit=30${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, {
        schema: SavedList,
        signal,
      }),
    getNextPageParam: (last) => last.nextCursor,
    retry: retryUnlessClientError,
    staleTime: 30_000,
  });
}

export function saveMessage(messageId: string): Promise<{ ok: true }> {
  return api.put(`/api/v1/messages/${messageId}/save`, { body: {}, schema: Ok });
}

export function unsaveMessage(messageId: string): Promise<{ ok: true }> {
  return api.del(`/api/v1/messages/${messageId}/save`, { schema: Ok });
}

/**
 * Applies `save.updated` (the member's own `user:` stream, any device) or a local save/unsave: the message's
 * `saved` flag in every cached window, thread and pins list, then the Saved list (removed at once, refetched).
 */
export function applySaveUpdate(qc: QueryClient, ev: SaveUpdatedEvent) {
  const one = (m: Message) => (m.id === ev.messageId ? { ...m, saved: ev.saved } : m);
  qc.setQueriesData<MessagePage>({ queryKey: chatKeys.allMessages }, (prev) =>
    prev?.messages.some((m) => m.id === ev.messageId) ? { ...prev, messages: prev.messages.map(one) } : prev,
  );
  qc.setQueriesData<ThreadResponse>({ queryKey: chatKeys.threads }, (prev) =>
    prev && (prev.root.id === ev.messageId || prev.replies.some((r) => r.id === ev.messageId))
      ? { ...prev, root: one(prev.root), replies: prev.replies.map(one) }
      : prev,
  );
  qc.setQueriesData<PinnedMessageList>({ queryKey: ["chat", "pins"] }, (prev) =>
    prev ? { pins: prev.pins.map((p) => ({ ...p, message: one(p.message) })) } : prev,
  );
  if (!ev.saved) {
    qc.setQueryData<InfiniteData<SavedList>>(chatKeys.saved, (prev) =>
      prev
        ? {
            ...prev,
            pages: prev.pages.map((pg) => ({
              ...pg,
              items: pg.items.filter((i) => i.message.id !== ev.messageId),
            })),
          }
        : prev,
    );
  }
  void qc.invalidateQueries({ queryKey: chatKeys.saved });
}

// ---------------------------------------------------------------- the Threads view (CHAT-02)

/** Threads the member started, replied to or was mentioned in, newest reply first, paged on `nextCursor`. */
export function useThreadList() {
  return useInfiniteQuery({
    queryKey: chatKeys.threadList,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.get(`/api/v1/threads?limit=30${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, {
        schema: ThreadList,
        signal,
      }),
    getNextPageParam: (last) => last.nextCursor,
    retry: retryUnlessClientError,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}

/** True when `rootId` is in the cached Threads list (the sidebar refreshes it only for those, Pitfall 13). */
export function isListedThread(qc: QueryClient, rootId: string): boolean {
  const data = qc.getQueryData<InfiniteData<ThreadList>>(chatKeys.threadList);
  return data?.pages.some((p) => p.threads.some((t) => t.root.id === rootId)) ?? false;
}

function zeroUnread(qc: QueryClient, rootId: string) {
  qc.setQueryData<InfiniteData<ThreadList>>(chatKeys.threadList, (prev) => {
    if (!prev) return prev;
    const wasUnread = prev.pages.some((p) =>
      p.threads.some((t) => t.root.id === rootId && t.unreadReplies > 0),
    );
    return {
      ...prev,
      pages: prev.pages.map((p, i) => ({
        ...p,
        threads: p.threads.map((t) => (t.root.id === rootId ? { ...t, unreadReplies: 0 } : t)),
        // The total (first page) drops with it; the refetch that follows brings the exact number.
        ...(i === 0 && wasUnread && p.unreadThreads !== undefined
          ? { unreadThreads: Math.max(0, p.unreadThreads - 1) }
          : {}),
      })),
    };
  });
}

/** The highest seq this tab already sent per thread, so re-renders never repeat the POST. */
const markedThreads = new Map<string, number>();

/** Marks a thread read up to `seq` (the server keeps the greatest); the Threads list updates at once. */
export function markThreadRead(qc: QueryClient, rootId: string, seq: number) {
  if ((markedThreads.get(rootId) ?? -1) >= seq) return;
  markedThreads.set(rootId, seq);
  zeroUnread(qc, rootId);
  void api.post(`/api/v1/threads/${rootId}/read`, { body: { seq }, schema: Ok }).catch(() => {
    markedThreads.delete(rootId);
  });
}

/** `thread.read` from the member's own `user:` stream (another tab or device read it). */
export function applyThreadRead(qc: QueryClient, ev: ThreadReadEvent) {
  zeroUnread(qc, ev.rootId);
  void qc.invalidateQueries({ queryKey: chatKeys.threadList });
}

// ---------------------------------------------------------------- unread and mention badges (CHAT-09)

/** A conversation row of the sidebar caches: a channel (`chatKeys.channels`) or a DM (`chatKeys.dms`). */
type BadgeRow = Pick<
  ChannelSummary,
  "id" | "lastReadSeq" | "latestMessageSeq" | "unreadCount" | "mentionCount" | "muted" | "notifyLevel"
> & { isMember?: boolean };

/** The cached row of a channel or DM (joined channels and the member's DMs only). */
export function badgeRowOf(qc: QueryClient, id: string): BadgeRow | undefined {
  const ch = qc.getQueryData<ChannelList>(chatKeys.channels)?.channels.find((c) => c.id === id);
  if (ch) return ch.isMember ? ch : undefined;
  return qc.getQueryData<DmList>(chatKeys.dms)?.dms.find((d) => d.id === id);
}

function patchBadges(qc: QueryClient, id: string, patch: (row: BadgeRow) => Partial<BadgeRow>) {
  qc.setQueryData<ChannelList>(chatKeys.channels, (prev) =>
    prev?.channels.some((c) => c.id === id && c.isMember)
      ? { ...prev, channels: prev.channels.map((c) => (c.id === id ? { ...c, ...patch(c) } : c)) }
      : prev,
  );
  qc.setQueryData<DmList>(chatKeys.dms, (prev) =>
    prev?.dms.some((d) => d.id === id)
      ? { ...prev, dms: prev.dms.map((d) => (d.id === id ? { ...d, ...patch(d) } : d)) }
      : prev,
  );
}

/** A joined channel or DM with something to read: counted messages or mentions (P-07), else the seq fallback. */
export function hasUnread(row: BadgeRow): boolean {
  if (row.isMember === false) return false;
  if (row.unreadCount !== undefined || row.mentionCount !== undefined) {
    return (row.unreadCount ?? 0) > 0 || (row.mentionCount ?? 0) > 0;
  }
  return row.latestMessageSeq > row.lastReadSeq;
}

let countsTimer: ReturnType<typeof setTimeout> | null = null;
/** The authoritative counts come back from the snapshot (`GET /channels`, `GET /dms`) shortly. */
export function refreshCountsSoon(qc: QueryClient) {
  if (countsTimer) clearTimeout(countsTimer);
  countsTimer = setTimeout(() => {
    countsTimer = null;
    void qc.invalidateQueries({ queryKey: chatKeys.channels });
    void qc.invalidateQueries({ queryKey: chatKeys.dms });
  }, 400);
}

/**
 * Marks a channel or DM read up to `seq` (the server keeps the greatest and clears the mentions it covers). Runs
 * when the cursor moves, and also when mentions are pending on what is already read (an edit that mentions the
 * member later). Paused while the member holds the conversation unread (`markConversationUnread`).
 */
export function markConversationRead(
  qc: QueryClient,
  id: string,
  seq: number,
  opts: { force?: boolean } = {},
) {
  const row = badgeRowOf(qc, id);
  if (!row) return;
  if (!opts.force && readHoldOf(id) !== null) return;
  if (row.lastReadSeq >= seq && (row.mentionCount ?? 0) === 0) return;
  const caughtUp = seq >= row.latestMessageSeq;
  patchBadges(qc, id, (r) => ({
    lastReadSeq: Math.max(r.lastReadSeq, seq),
    ...(caughtUp ? { unreadCount: 0, mentionCount: 0 } : {}),
  }));
  void api.post(`/api/v1/conversations/${id}/read`, { body: { seq }, schema: Ok }).catch(() => {});
}

/**
 * Marks a channel or DM unread from `messageId` (that message and everything after it, Pitfall 2). This tab holds it
 * unread: the views stop marking it read until the member reaches the bottom, sends, or marks it read.
 */
export async function markConversationUnread(qc: QueryClient, id: string, messageId: string): Promise<void> {
  const cached = qc
    .getQueriesData<MessagePage>({ queryKey: chatKeys.messages(id) })
    .flatMap(([, page]) => page?.messages ?? [])
    .find((m) => m.id === messageId);
  setReadHold(id, cached ? cached.seq - 1 : (badgeRowOf(qc, id)?.lastReadSeq ?? 0));
  const body: MarkUnreadRequest = { messageId };
  try {
    await api.post(`/api/v1/conversations/${id}/unread`, { body, schema: Ok });
    if (cached) patchBadges(qc, id, () => ({ lastReadSeq: cached.seq - 1 }));
    refreshCountsSoon(qc);
  } catch (err) {
    setReadHold(id, null);
    throw err;
  }
}

/** One more unread top-level message from someone else (a live `message.created`), capped like the server. */
export function bumpUnread(qc: QueryClient, id: string) {
  patchBadges(qc, id, (r) => ({ unreadCount: Math.min(UNREAD_CAP, (r.unreadCount ?? 0) + 1) }));
}

const MENTION_KIND_SET = new Set<string>(MENTION_KINDS);
const bumpedMentions = new Set<string>();

/**
 * A live `notification.created`: a mention-like notification of a top-level message counts toward its
 * conversation's mention badge once per notification id (replays and upgrades never double count).
 */
export function bumpMention(
  qc: QueryClient,
  n: {
    id: string;
    kind: string;
    threadRootId: string | null;
    readAt: string | null;
    conversation: { id: string };
  },
) {
  if (!MENTION_KIND_SET.has(n.kind) || n.threadRootId !== null || n.readAt !== null) return;
  if (bumpedMentions.has(n.id) || !badgeRowOf(qc, n.conversation.id)) return;
  bumpedMentions.add(n.id);
  patchBadges(qc, n.conversation.id, (r) => ({
    mentionCount: Math.min(UNREAD_CAP, (r.mentionCount ?? 0) + 1),
  }));
}

/**
 * `conversation.read` from any of the member's tabs or devices (read or mark unread): the cursor and counts as the
 * server computed them. A message this tab already holds beyond what the counts saw refetches the snapshot.
 */
export function applyConversationRead(qc: QueryClient, ev: ConversationReadEvent) {
  const row = badgeRowOf(qc, ev.conversationId);
  if (!row) return;
  // Read past this tab's "marked unread" point somewhere else: the hold here is over.
  const hold = readHoldOf(ev.conversationId);
  if (hold !== null && ev.lastReadSeq > hold) setReadHold(ev.conversationId, null);
  patchBadges(qc, ev.conversationId, () => ({
    lastReadSeq: ev.lastReadSeq,
    unreadCount: ev.unreadCount,
    mentionCount: ev.mentionCount,
  }));
  if (ev.latestMessageSeq !== undefined && row.latestMessageSeq > ev.latestMessageSeq) refreshCountsSoon(qc);
}

/**
 * One conversation's notification level and mute (CHAT-10), from this tab's change or a `notification_prefs.updated`
 * frame of another tab or device: the sidebar row (dimmed when muted) and the header menu follow at once.
 */
export function applyConversationSettings(
  qc: QueryClient,
  id: string,
  settings: ConversationNotificationSettings,
) {
  patchBadges(qc, id, () => ({ notifyLevel: settings.level, muted: settings.muted }));
  qc.setQueryData<ChannelSummary>(chatKeys.channel(id), (prev) =>
    prev ? { ...prev, notifyLevel: settings.level, muted: settings.muted } : prev,
  );
}

/** The level and mute of a joined channel or DM as the sidebar caches hold them (defaults until loaded). */
export function useConversationSettings(id: string): ConversationNotificationSettings {
  const channels = useChannels();
  const dms = useDms();
  const row =
    channels.data?.channels.find((c) => c.id === id && c.isMember) ?? dms.data?.dms.find((d) => d.id === id);
  return { level: row?.notifyLevel ?? "default", muted: row?.muted ?? false };
}

/** Changes a conversation's level or mute: applied at once, rolled back if the server refuses. */
export async function updateConversationSettings(
  qc: QueryClient,
  id: string,
  patch: UpdateConversationNotificationSettingsRequest,
  current: ConversationNotificationSettings,
): Promise<void> {
  applyConversationSettings(qc, id, { ...current, ...patch });
  try {
    const saved = await api.put(`/api/v1/conversations/${id}/notification-settings`, {
      body: patch,
      schema: ConversationNotificationSettingsSchema,
    });
    applyConversationSettings(qc, id, saved);
  } catch (err) {
    applyConversationSettings(qc, id, current);
    throw err;
  }
}

// The per-tab hold of a conversation marked unread: conversation id → the cursor it was set to. Kept in
// sessionStorage, so it is per tab and survives a reload of that tab.
const HOLDS_KEY = "ocw.chat.readHolds";
let readHolds: Map<string, number> | null = null;
const holdListeners = new Set<() => void>();

function holds(): Map<string, number> {
  if (readHolds) return readHolds;
  readHolds = new Map();
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(HOLDS_KEY) ?? "{}");
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) if (typeof v === "number") readHolds.set(k, v);
    }
  } catch {
    // No storage (or a corrupt value): holds live for this page only.
  }
  return readHolds;
}

export function readHoldOf(id: string): number | null {
  if (typeof window === "undefined") return null;
  return holds().get(id) ?? null;
}

/** Sets (a cursor) or clears (null) the hold of a conversation in this tab. */
export function setReadHold(id: string, cursor: number | null) {
  const map = holds();
  if (cursor === null) {
    if (!map.delete(id)) return;
  } else {
    map.set(id, cursor);
  }
  try {
    window.sessionStorage.setItem(HOLDS_KEY, JSON.stringify(Object.fromEntries(map)));
  } catch {
    // Private mode / quota: the hold still applies for this page.
  }
  for (const l of holdListeners) l();
}

/** The hold of a conversation as React state (null = not held). */
export function useReadHold(id: string): number | null {
  return useSyncExternalStore(
    (l) => {
      holdListeners.add(l);
      return () => holdListeners.delete(l);
    },
    () => readHoldOf(id),
    () => null,
  );
}

// ---------------------------------------------------------------- running bot turns (07.8-20, R2, UI-SPEC Surface 5)

/**
 * How long a running turn's live label stays without a new `turn.activity`. The API keeps
 * `bot_turn_activity.running` true for a turn that never replies (a crashed cell, a model that stopped), and nothing
 * sweeps it (WINDOWS #245), so the browser stops showing "{bot} is …" after this much silence. A confined call answers
 * within about 30 s (an exec yields at 25 s), so two minutes without a step means the turn is gone.
 */
export const LIVE_ACTIVITY_TIMEOUT_MS = 120_000;
/** Finished turns are remembered this long, so a late `turn.activity` never brings a label back. */
const FINISHED_KEEP_MS = 10 * 60_000;

export interface LiveTurn {
  eventId: string;
  agentId: string;
  threadRootMessageId: string | null;
  activity: BotTurnActivity;
  /** The last live phrase the server sent for this turn, kept between two calls (`current` is null there). */
  phrase: string | null;
  startedAt: number;
  updatedAt: number;
}

type TurnEntry = LiveTurn | { finished: true; at: number };
export type LiveTurns = Record<string, TurnEntry>;

const isLive = (e: TurnEntry | undefined): e is LiveTurn => !!e && !("finished" in e);

function pruneTurns(map: LiveTurns, now: number): LiveTurns {
  const out: LiveTurns = {};
  for (const [id, e] of Object.entries(map)) {
    if (isLive(e) ? now - e.updatedAt < FINISHED_KEEP_MS : now - e.at < FINISHED_KEEP_MS) out[id] = e;
  }
  return out;
}

/** Pure: the turns map after one `turn.activity` event. A finished turn stays finished. */
export function nextTurns(prev: LiveTurns | undefined, ev: TurnActivityEvent, now: number): LiveTurns {
  const map = pruneTurns(prev ?? {}, now);
  const id = ev.activity.eventId;
  const cur = map[id];
  if (cur && !isLive(cur)) return map;
  if (!ev.activity.running) {
    map[id] = { finished: true, at: now };
    return map;
  }
  map[id] = {
    eventId: id,
    agentId: ev.agentId,
    threadRootMessageId: ev.threadRootMessageId,
    activity: ev.activity,
    phrase: ev.activity.current ?? cur?.phrase ?? null,
    startedAt: cur?.startedAt ?? now,
    updatedAt: now,
  };
  return map;
}

/** Applies an ephemeral `turn.activity` frame of `conv:<id>` (readers of the conversation only). */
export function applyTurnActivity(qc: QueryClient, ev: TurnActivityEvent, now: number = Date.now()) {
  qc.setQueryData<LiveTurns>(chatKeys.turnActivity(ev.conversationId), (prev) => nextTurns(prev, ev, now));
}

/** The reply with this turn's activity arrived: its label goes, and stays gone. */
export function finishTurnActivity(
  qc: QueryClient,
  convId: string,
  eventId: string,
  now: number = Date.now(),
) {
  const key = chatKeys.turnActivity(convId);
  qc.setQueryData<LiveTurns>(key, (p) => ({
    ...pruneTurns(p ?? {}, now),
    [eventId]: { finished: true, at: now },
  }));
}

/** Pure: the turns still running in one place (`threadRootId` null = the conversation's main list), oldest first. */
export function liveTurnsOf(
  map: LiveTurns | undefined,
  threadRootId: string | null,
  now: number,
): LiveTurn[] {
  return Object.values(map ?? {})
    .filter(isLive)
    .filter(
      (t) =>
        t.threadRootMessageId === threadRootId &&
        t.activity.running &&
        now - t.updatedAt < LIVE_ACTIVITY_TIMEOUT_MS,
    )
    .sort((a, b) => a.startedAt - b.startedAt);
}

/** The running turns of a conversation (or one of its threads) as React state; a silent turn expires on its own. */
export function useLiveTurns(convId: string, threadRootId: string | null): LiveTurn[] {
  const { data } = useQuery({
    queryKey: chatKeys.turnActivity(convId),
    queryFn: () => ({}) as LiveTurns,
    enabled: false,
    initialData: {} as LiveTurns,
    staleTime: Number.POSITIVE_INFINITY,
  });
  // Re-renders when the oldest live turn times out, so its label goes without any new event.
  const [, setTick] = useState(0);
  const live = liveTurnsOf(data, threadRootId, Date.now());
  const next = live.length > 0 ? Math.min(...live.map((t) => t.updatedAt)) + LIVE_ACTIVITY_TIMEOUT_MS : null;
  useEffect(() => {
    if (next === null) return;
    const t = window.setTimeout(() => setTick((n) => n + 1), Math.max(0, next - Date.now()) + 50);
    return () => window.clearTimeout(t);
  }, [next]);
  return live;
}
