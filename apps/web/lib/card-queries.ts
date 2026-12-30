"use client";

import {
  AGENT_CARD_TITLE_MAX,
  type AgentCard,
  type AgentCardDecisionRequest,
  AgentCard as AgentCardSchema,
  AiChatSnapshot,
  EventTypes,
  Id,
  type MeResponse,
  type Message,
  MessageCreatedEvent,
  MessagePage,
  type Notice,
  type NoticeList,
  PersonRequestCardView,
  type PersonRequestDecision,
  type PinnedMessageList,
  type QuestionAnswerRequest,
  QuestionAnswerResponse,
  type SavedList,
  type SessionArtifactItem,
  SessionArtifactList,
  type SkillSuggestionActionRequest,
  SkillSuggestionActionResponse,
  type ThreadList,
  ThreadResponse,
  WorkCardInvalidation,
  type WorkCardProjection,
  WorkLaunchAction,
  WorkLaunchOpen,
  WorkLaunchRefresh,
  WorkSessionFollow,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import {
  type InfiniteData,
  type Query,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { isMiniAppCard, mergeCard, shownCard, withoutAppView } from "./agent-cards";
import { api } from "./api";
import { chatKeys, refreshWindowCards } from "./chat-queries";
import { inboxKeys } from "./inbox-queries";
import { draftLink } from "./mini-app-queries";
import { queryKeys, signedInMe } from "./queries";
import { oncePerClient, refreshAfterReplay } from "./replay-refresh";
import { readSessionArtifact } from "./session-artifacts";
import {
  currentCheckoutViewer,
  resetSessionRights,
  sessionListStale,
  type WorkSessionScope,
  wzKeys,
} from "./workzone-queries";

/**
 * Agent Cards for people (06-15, AGENT-04, P-11, P-13). The server decides everything: who may follow or decide
 * (`viewerCan`), whether a decision was taken and by whom. The page keeps one viewer copy per card
 * (`cardKeys.card`): seeded from a REST snapshot, read from `GET /cards/:id` when the card arrived live (realtime
 * carries no viewer fields, P-04), and written by Follow (optimistic, rolled back on error) and by a decision (only
 * once the server confirmed it). Both also patch the card in the cached channel, thread, DM, pins and Saved copies.
 * AI chats hold their messages in their own reducer: their cards read the same viewer copy.
 */

export const cardKeys = {
  card: (messageId: string) => ["chat", "card", messageId] as const,
};

/** Applies `patch` to the card of `messageId` in every cached conversation copy (windows, threads, pins, Saved). */
function patchCachedCard(qc: QueryClient, messageId: string, patch: (card: AgentCard) => AgentCard) {
  const one = (m: Message): Message => (m.id === messageId && m.card ? { ...m, card: patch(m.card) } : m);
  const has = (list: Message[]) => list.some((m) => m.id === messageId && m.card);
  qc.setQueriesData<MessagePage>({ queryKey: chatKeys.allMessages }, (prev) =>
    prev?.messages && has(prev.messages) ? { ...prev, messages: prev.messages.map(one) } : prev,
  );
  qc.setQueriesData<ThreadResponse>({ queryKey: chatKeys.threads }, (prev) =>
    prev?.root && (has([prev.root]) || has(prev.replies))
      ? { ...prev, root: one(prev.root), replies: prev.replies.map(one) }
      : prev,
  );
  qc.setQueriesData<PinnedMessageList>({ queryKey: ["chat", "pins"] }, (prev) =>
    prev?.pins ? { pins: prev.pins.map((p) => ({ ...p, message: one(p.message) })) } : prev,
  );
  qc.setQueriesData<InfiniteData<SavedList>>({ queryKey: chatKeys.saved }, (prev) =>
    prev?.pages
      ? {
          ...prev,
          pages: prev.pages.map((pg) => ({
            ...pg,
            items: pg.items.map((i) => ({ ...i, message: one(i.message) })),
          })),
        }
      : prev,
  );
}

/**
 * 07.26 (D-34, UI-SPEC § 2.2 "Live", § 9): the card kinds whose body is a per-viewer view composed by the API (plan 07's
 * card view registry) and read only through `GET /cards/:id`; realtime events carry none of them. 07.27 (D-11, R11):
 * the `skill_draft` card's view (its asker's alone) joins them. 07.41 (D-03, T-07.41-08-01): the `connect` card's view
 * (the asker's widget, or the reader's line) joins them, so a realtime frame never carries it. 07.45 (D-25): the
 * `skill_suggestion` card's view (each item's live state for its reader) joins them. ADR-0151: the
 * `person_request` and `person_trust` cards' views (their owner's alone) join them.
 */
export const PER_VIEWER_CARD_KINDS = [
  "profile",
  "connector_offer",
  "connector_setup",
  "skill_draft",
  "mini_app",
  "mini_app_draft",
  "connect",
  "skill_suggestion",
  // Phase 34 (D-05): the owner-only personal WhatsApp card.
  "whatsapp",
  "person_request",
  "person_trust",
  // ADR-0185: the owner's card to connect a computer or choose a folder.
  "computer",
] as const;
type PerViewerKind = (typeof PER_VIEWER_CARD_KINDS)[number];

/** Each per-viewer kind's view field on `AgentCard`. */
const VIEW_FIELD = {
  profile: "profile",
  connector_offer: "connectorOffer",
  connector_setup: "connectorSetup",
  skill_draft: "skillDraft",
  mini_app: "miniApp",
  mini_app_draft: "miniAppDraft",
  connect: "connect",
  skill_suggestion: "skillSuggestion",
  whatsapp: "whatsapp",
  person_request: "personRequest",
  person_trust: "personTrust",
  computer: "computer",
} as const satisfies Record<PerViewerKind, keyof AgentCard>;

const viewFieldOf = (kind: AgentCard["kind"]) =>
  (PER_VIEWER_CARD_KINDS as readonly string[]).includes(kind) ? VIEW_FIELD[kind as PerViewerKind] : null;

/**
 * The shown card with the viewer's own cached view when a live update (no view) replaced it: only the same kind's view,
 * from this viewer's copy of this message, and only while the shown card has none of its own. The server's next read
 * for this viewer replaces it (T-0726-32-I).
 */
export function keepViewerView(shown: AgentCard, viewer: AgentCard | undefined): AgentCard {
  if (isMiniAppCard(shown.kind)) return withoutAppView(shown);
  const field = viewFieldOf(shown.kind);
  if (!field || !viewer || viewer.kind !== shown.kind || shown[field] != null) return shown;
  const view = viewer[field];
  return view == null ? shown : { ...shown, [field]: view };
}

/**
 * Whether this copy is the viewer's own read. mergeMessage retains `viewerCan` on a live update, so a card that changes
 * by itself and lives in its viewer's view (the sign-in widget, a colleague's request) also needs that view, or it
 * would stay as it was.
 */
export function hasViewerCopy(card: AgentCard): boolean {
  if (card.viewerCan === undefined) return false;
  if (card.kind === "connect") return card.connect != null;
  if (card.kind === "computer") return card.computer != null;
  return card.kind !== "person_request" || card.personRequest != null;
}

export type MiniAppCardKind = "mini_app" | "mini_app_draft";
/** Called only from a deliberate gesture. Bypass the shared card cache. */
export function miniAppDestination(kind: MiniAppCardKind, card: AgentCard) {
  if (card.kind !== kind || !card.platformOwned || (card.miniApp && card.miniAppDraft)) return null;
  if (kind === "mini_app_draft") {
    const ref = card.miniAppDraft;
    return ref ? { label: "Review draft" as const, href: draftLink(ref.appId, ref.versionId) } : null;
  }
  const ref = card.miniApp;
  if (!ref) return null;
  return {
    label:
      ref.state === "changed"
        ? ("Review version" as const)
        : ref.form
          ? ("Open form" as const)
          : ("Open app" as const),
    href: "/mini-apps/" + ref.appId,
  };
}
export async function readMiniAppDestination(kind: MiniAppCardKind, messageId: string, signal: AbortSignal) {
  const card = await api.get("/api/v1/cards/" + messageId, { schema: AgentCardSchema, signal });
  return miniAppDestination(kind, card);
}

const at = (c: AgentCard) => Date.parse(c.updatedAt) || 0;

/**
 * The card as this viewer sees it: the conversation's copy (`card`) with the viewer's own copy over it. A card that
 * arrived without viewer fields is read once from `GET /cards/:id`; until then no Follow or Approve is offered.
 * 07.26: a per-viewer kind (`PER_VIEWER_CARD_KINDS`) updated live is read again once per version, and keeps the
 * viewer's view on screen until that read lands; every other kind behaves exactly as before.
 */
export function useAgentCard(messageId: string, card: AgentCard): AgentCard {
  const qc = useQueryClient();
  const passive = isMiniAppCard(card.kind);
  const known = hasViewerCopy(card);
  const viewer = useQuery({
    queryKey: cardKeys.card(messageId),
    queryFn: ({ signal }) => api.get(`/api/v1/cards/${messageId}`, { schema: AgentCardSchema, signal }),
    enabled: !passive && !known,
    ...(!passive && known ? { initialData: card } : {}),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 10 * 60_000,
    retry: false,
  });
  const cached = viewer.data;
  const stale =
    !passive &&
    !known &&
    viewFieldOf(card.kind) !== null &&
    cached !== undefined &&
    (at(card) > at(cached) || card.version > cached.version);
  // Keyed by the live copy's version: one re-read per update, never a loop (the read writes the viewer copy).
  const staleVersion = stale ? card.version : null;
  useEffect(() => {
    if (staleVersion === null) return;
    // A read already on its way (after a decision) may answer with the version before this one: it is not waited for.
    void qc.cancelQueries({ queryKey: cardKeys.card(messageId), exact: true }).then(() => {
      void refreshCard(qc, messageId);
    });
  }, [qc, messageId, staleVersion]);
  const shown = shownCard(card, cached);
  return viewFieldOf(card.kind) ? keepViewerView(shown, cached) : shown;
}

/** The viewer copy to change: the cached one, else the conversation's copy of the card. */
function viewerCopy(
  qc: QueryClient,
  messageId: string,
  fallback: AgentCard | undefined,
): AgentCard | undefined {
  return qc.getQueryData<AgentCard>(cardKeys.card(messageId)) ?? fallback;
}

/**
 * Follow (`on`) or unfollow a card. Optimistic: the button changes at once and goes back if the server refuses.
 * `current` is the card as shown, used when the page holds no viewer copy yet.
 */
export async function followCard(
  qc: QueryClient,
  messageId: string,
  on: boolean,
  current?: AgentCard,
): Promise<void> {
  const before = viewerCopy(qc, messageId, current);
  if (current?.workCard || before?.workCard) unavailable();
  const set = (following: boolean) => {
    if (before) {
      qc.setQueryData<AgentCard>(cardKeys.card(messageId), (prev) => ({ ...(prev ?? before), following }));
    }
    patchCachedCard(qc, messageId, (c) => ({ ...c, following }));
  };
  set(on);
  try {
    await (on ? api.post(`/api/v1/cards/${messageId}/follow`) : api.del(`/api/v1/cards/${messageId}/follow`));
  } catch (err) {
    set(before?.following ?? !on);
    throw err;
  }
}

/**
 * Approves or denies a card once. Not optimistic: the card shows the decision only after the server took it (it may
 * refuse: already decided, not an approver, no permission). Returns the decided card as the viewer sees it.
 *
 * A card that mirrors an approval (07.2-17, D-05, UI-SPEC R4) names the action hash it rendered (the server recomputes
 * it and refuses a changed action) and may carry the decider's note; any other card sends `{ outcome }` only, exactly
 * as before.
 */
export async function decideCard(
  qc: QueryClient,
  messageId: string,
  decision: AgentCardDecisionRequest,
): Promise<AgentCard> {
  const { outcome, actionHash, note } = decision;
  const body: AgentCardDecisionRequest = actionHash
    ? { outcome, actionHash, ...(note ? { note } : {}), ...(decision.scope ? { scope: decision.scope } : {}) }
    : { outcome };
  const decided = await api.post(`/api/v1/cards/${messageId}/decision`, {
    body,
    schema: AgentCardSchema,
  });
  qc.setQueryData<AgentCard>(cardKeys.card(messageId), decided);
  patchCachedCard(qc, messageId, (c) => mergeCard(c, decided));
  return decided;
}

/** After a refused decision (e.g. someone else decided first): read the card again so the page shows the truth. */
export function refreshCard(qc: QueryClient, messageId: string): Promise<void> {
  return qc
    .fetchQuery({
      queryKey: cardKeys.card(messageId),
      queryFn: () => api.get(`/api/v1/cards/${messageId}`, { schema: AgentCardSchema }),
      staleTime: 0,
    })
    .then((fresh) => patchCachedCard(qc, messageId, (c) => mergeCard(c, fresh)))
    .catch(() => {});
}

/**
 * Phase 07.45 (D-25, D-26): the asker's Install / Install pack / Not now on one `skill_suggestion` item. Not optimistic:
 * the card's per-viewer view is read again after every act, refused or not, and the skills lists (`["skills"]`) are
 * read again after an install.
 */
export function useSkillSuggestionAction(messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SkillSuggestionActionRequest) =>
      api.post(`/api/v1/cards/${messageId}/skill-suggestion`, {
        body,
        schema: SkillSuggestionActionResponse,
      }),
    onSuccess: (res) => {
      if (res.installedSkillIds.length > 0) void qc.invalidateQueries({ queryKey: ["skills"] });
    },
    onSettled: () => refreshCard(qc, messageId),
  });
}

/**
 * ADR-0151: the recipient's decision on a colleague's request (do it, always for this person, no, an answer, send or
 * discard). Not optimistic: the card is read again after every act, refused or not, and so is the trust list.
 */
export function usePersonRequestDecision(messageId: string, requestId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: PersonRequestDecision) =>
      api.post(`/api/v1/person-requests/${requestId}/decision`, { body, schema: PersonRequestCardView }),
    onSuccess: (_, d) => {
      if (d.action === "always") void qc.invalidateQueries({ queryKey: ["person-trust"] });
    },
    onSettled: () => refreshCard(qc, messageId),
  });
}

/**
 * Phase 07.24 (D-11, D-12; UI-SPEC § 5.3): answers a question card once, with an option's index or the "Other…" text.
 * Not optimistic, like a decision: the card reads Answered only once the server took the answer (it may refuse: answered
 * first on another device, expired, not the person asked). The server's per-viewer view replaces the card's question in
 * the viewer copy and in every cached conversation copy, and the Approvals inbox is read again (the question leaves it).
 * The answer itself is the person's own message, which reaches the conversation like any other.
 */
export async function answerQuestion(
  qc: QueryClient,
  messageId: string,
  body: QuestionAnswerRequest,
): Promise<QuestionAnswerResponse> {
  try {
    const res = await api.post(`/api/v1/cards/${messageId}/answer`, { body, schema: QuestionAnswerResponse });
    const withAnswer = (c: AgentCard): AgentCard =>
      c.kind === "question" ? { ...c, question: res.question } : c;
    qc.setQueryData<AgentCard>(cardKeys.card(messageId), (prev) => (prev ? withAnswer(prev) : prev));
    patchCachedCard(qc, messageId, withAnswer);
    return res;
  } finally {
    // Answered here or refused (someone answered first, it expired): either way the inbox shows the truth.
    void qc.invalidateQueries({ queryKey: inboxKeys.all });
  }
}

/** `answerQuestion` as a mutation, for the card in a conversation and for the same card inside Approvals. */
export function useAnswerQuestion(messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: QuestionAnswerRequest) => answerQuestion(qc, messageId, body),
  });
}

/**
 * The text of a message the page already holds (a conversation page or a thread), or null. Used for an "Other…" answer,
 * whose words are the person's own message in the card's conversation (D-12): the view carries only its id.
 */
export function cachedMessageBody(qc: QueryClient, messageId: string): string | null {
  for (const [, page] of qc.getQueriesData<MessagePage>({ queryKey: chatKeys.allMessages })) {
    const hit = page?.messages?.find((m) => m.id === messageId);
    if (hit) return hit.deletedAt ? null : hit.body;
  }
  for (const [, thread] of qc.getQueriesData<ThreadResponse>({ queryKey: chatKeys.threads })) {
    const hit =
      thread?.replies?.find((m) => m.id === messageId) ??
      (thread?.root?.id === messageId ? thread.root : null);
    if (hit) return hit.deletedAt ? null : hit.body;
  }
  return null;
}

/** A system notice locates the source. None of its listed fields authorize an action. */
export interface WorkCardSource {
  organizationId: string;
  conversationId: string;
  threadId: string | null;
  messageId: string;
  ai: boolean;
  binding: WorkCardProjection;
  version: number;
}

export function workCardSource(message: Message | undefined, ai = false): WorkCardSource | null {
  if (
    message?.authorKind !== "system" ||
    message.authorId !== null ||
    message.body !== "Work Zone update" ||
    message.status !== "sent" ||
    message.deletedAt ||
    !message.card?.workCard ||
    (ai && message.threadId !== null) ||
    ![
      message.id,
      message.organizationId,
      message.conversationId,
      ...(message.threadId === null ? [] : [message.threadId]),
    ].every((id) => Id.safeParse(id).success)
  )
    return null;
  const card = AgentCardSchema.safeParse(message.card);
  if (!card.success || !card.data.workCard) return null;
  return {
    organizationId: message.organizationId,
    conversationId: message.conversationId,
    threadId: message.threadId,
    messageId: message.id,
    ai,
    binding: card.data.workCard,
    version: card.data.version,
  };
}

function unavailable(): never {
  throw new Error("This Work Zone update is unavailable.");
}

function assertReader(qc: QueryClient, scope: WorkSessionScope, source: WorkCardSource, signal: AbortSignal) {
  const state = qc.getQueryState<MeResponse>(queryKeys.me);
  if (
    signal.aborted ||
    !scope.viewer ||
    !scope.current() ||
    scope.id !== source.binding.sessionId ||
    !state ||
    signedInMe(state)?.organization?.id !== source.organizationId
  )
    unavailable();
}

function matchesCard(source: WorkCardSource, card: AgentCard) {
  const a = source.binding,
    b = card.workCard;
  return (
    card.version === source.version &&
    a.kind === b?.kind &&
    a.initiatorId === b.initiatorId &&
    a.sessionId === b.sessionId &&
    a.generation === b.generation &&
    (a.kind !== "result" ||
      (b.kind === "result" && a.artifactId === b.artifactId && a.artifactVersion === b.artifactVersion))
  );
}

/** Re-read the authoritative source, including its exact root, on every refresh. */
async function readSource(source: WorkCardSource, signal: AbortSignal) {
  const { messageId, conversationId, threadId, ai, organizationId } = source;
  let rows: Message[];
  if (ai) {
    const data = await api.get(`/api/v1/ai-chats/${conversationId}`, { schema: AiChatSnapshot, signal });
    if (data.chat.id !== conversationId || data.chat.archived) unavailable();
    rows = data.messages;
  } else if (threadId) {
    const { root, replies } = await api.get(`/api/v1/messages/${threadId}/thread`, {
      schema: ThreadResponse,
      signal,
    });
    if (
      root.id !== threadId ||
      root.threadId !== null ||
      root.conversationId !== conversationId ||
      root.organizationId !== organizationId ||
      root.deletedAt ||
      (root.status !== "sent" && root.status !== "completed")
    )
      unavailable();
    rows = replies;
  } else {
    const page = await api.get(
      `/api/v1/conversations/${conversationId}/messages?limit=50&around=${messageId}`,
      { schema: MessagePage, signal },
    );
    if (page.anchorId !== messageId || page.threadRootId) unavailable();
    rows = page.messages;
  }
  const message = rows.find((m) => m.id === messageId);
  if (
    !message?.card ||
    !workCardSource(message, ai) ||
    message.organizationId !== organizationId ||
    message.conversationId !== conversationId ||
    message.threadId !== threadId ||
    !matchesCard(source, message.card)
  )
    unavailable();
  return message.card;
}

export const workCardKeys = {
  all: ["chat", "work-card"] as const,
  read: (scope: WorkSessionScope, source: WorkCardSource) =>
    [...workCardKeys.all, scope.viewer, scope.login, scope.generation, source] as const,
};

interface WorkResultSnapshot {
  kind: "result";
  card: AgentCard;
  item: SessionArtifactItem;
}

async function checkedResult(
  source: WorkCardSource,
  card: AgentCard,
  signal: AbortSignal,
): Promise<WorkResultSnapshot> {
  const ref = source.binding;
  if (ref.kind !== "result") unavailable();
  const { items } = SessionArtifactList.parse(
    await api.get(`/api/v1/work-sessions/${ref.sessionId}/artifacts`, { signal }),
  );
  const matches = items.filter((row) => row.artifactId === ref.artifactId);
  const file = matches[0];
  if (
    matches.length !== 1 ||
    !file ||
    file.version !== ref.artifactVersion ||
    Date.parse(file.expiresAt) <= Date.now() ||
    card.title !== (file.filename.trim().slice(0, AGENT_CARD_TITLE_MAX) || "Session artifact") ||
    card.updatedAt !== file.publishedAt ||
    card.status !== "succeeded" ||
    card.actions.length ||
    !card.fields.some((field) => field.label === "Size" && field.value === `${file.sizeBytes} bytes`)
  )
    unavailable();
  // A chat view never needs the recipient list or an AI return destination.
  const { shares: _shares, aiOrigin: _origin, resultPosted: _posted, ...item } = file;
  return { kind: "result", card, item };
}

export function workCardQuery(qc: QueryClient, scope: WorkSessionScope, source: WorkCardSource) {
  watchWorkCardViewer(qc);
  return {
    queryKey: workCardKeys.read(scope, source),
    queryFn: async ({ signal: caller }: { signal: AbortSignal }) => {
      const signal = AbortSignal.any([scope.signal, caller]);
      const check = () => assertReader(qc, scope, source, signal);
      check();
      const card = await readSource(source, signal);
      check();
      if (source.binding.kind === "result") {
        const snapshot = await checkedResult(source, card, signal);
        check();
        return snapshot;
      }
      const data = WorkLaunchRefresh.parse(
        await api.get(`/api/v1/work-sessions/origins/${source.messageId}`, { signal }),
      );
      check();
      if (data.origin.messageId !== source.messageId || !matchesCard(source, data.card)) unavailable();
      return { kind: "launch" as const, ...data };
    },
    retry: false,
    gcTime: 0,
    staleTime: 0,
    structuralSharing: false,
    refetchOnMount: "always" as const,
  };
}

export type LaunchCommand = "open" | "follow" | "unfollow";

/** Never carry a pending command, its target or an optimistic badge into another read. */
export async function launchCommand(
  qc: QueryClient,
  scope: WorkSessionScope,
  source: WorkCardSource,
  snapshot: WorkLaunchRefresh | WorkResultSnapshot,
  command: LaunchCommand,
  signal: AbortSignal,
  navigate: (target: string) => void,
) {
  if (!("origin" in snapshot)) unavailable();
  const key = workCardKeys.read(scope, source);
  const check = () => {
    assertReader(qc, scope, source, signal);
    if (
      qc.getQueryData(key) !== snapshot ||
      source.binding.kind !== "launch" ||
      !matchesCard(source, snapshot.card) ||
      snapshot.origin.messageId !== source.messageId
    )
      unavailable();
  };
  check();
  const { card, origin } = snapshot;
  const body = WorkLaunchAction.parse({ origin });
  const lifetime = AbortSignal.any([scope.signal, signal]);
  if (command === "open") {
    if (!card.actions.some((action) => action.kind === "open" && action.target === `/work-zone/${scope.id}`))
      unavailable();
    const opened = WorkLaunchOpen.parse(
      await api.post(`/api/v1/work-sessions/origins/${source.messageId}/open`, { body, signal: lifetime }),
    );
    check();
    if (opened.sessionId !== scope.id) unavailable();
    navigate(opened.target);
    return;
  }
  const follow = command === "follow";
  if (
    !card.viewerCan?.includes("follow") ||
    !card.actions.some((action) => action.kind === "follow") ||
    card.following !== !follow
  )
    unavailable();
  const change = follow ? api.put : api.del;
  const updated = WorkSessionFollow.parse(
    await change(`/api/v1/work-sessions/${scope.id}/follow`, { body, signal: lifetime }),
  );
  check();
  if (updated.sessionId !== scope.id || updated.following !== follow) unavailable();
  await Promise.all([
    qc.invalidateQueries({ queryKey: wzKeys.session(scope.id), exact: true }),
    qc.resetQueries({ queryKey: key, exact: true }),
  ]);
}

/** Keep every byte and link outside the query cache. A retired read also cancels the in-flight redemption. */
export async function resultCommand(
  qc: QueryClient,
  scope: WorkSessionScope,
  source: WorkCardSource,
  snapshot: WorkResultSnapshot,
  action: "preview" | "download",
  caller: AbortSignal,
) {
  const key = workCardKeys.read(scope, source);
  const lifetime = new AbortController();
  const signal = AbortSignal.any([caller, scope.signal, lifetime.signal]);
  const current = () => {
    const state = qc.getQueryState(key);
    return (
      state?.data === snapshot &&
      !state.isInvalidated &&
      state.status === "success" &&
      state.fetchStatus === "idle"
    );
  };
  const check = () => {
    assertReader(qc, scope, source, signal);
    if (
      !current() ||
      source.binding.kind !== "result" ||
      !matchesCard(source, snapshot.card) ||
      (action === "download" && !snapshot.item.canDownload)
    )
      unavailable();
  };
  check();
  const stop = qc.getQueryCache().subscribe(() => {
    if (!current()) lifetime.abort();
  });
  try {
    const card = await readSource(source, signal);
    check();
    const { item } = await checkedResult(source, card, signal);
    check();
    const text = await readSessionArtifact(scope, item, action, signal, {
      messageId: source.messageId,
      generation: source.binding.generation,
    });
    check();
    // A dismissed save is neutral. The card stays usable after the live check.
    return text ?? undefined;
  } finally {
    stop();
  }
}

function neutralWorkUpdate(message: Message, organizationId: string | undefined) {
  return (
    message.organizationId === organizationId &&
    message.authorKind === "system" &&
    message.authorId === null &&
    message.status === "sent" &&
    message.body === "Work Zone update" &&
    !message.deletedAt &&
    !message.card
  );
}

interface WorkChange {
  conversationId?: string;
  messageId?: string;
  sessionId?: string;
  rootId?: string | null;
  marker?: "created" | "updated";
}
const disconnected = new WeakSet<Query>();
const pendingPages = new WeakMap<Query, symbol>();
const seenFrames = oncePerClient();
const viewers = new WeakSet<QueryClient>();

// A card can be the last listener on a session. Removing it for a fresh
// authorization check closes that subscription. A remount then replays the
// same durable change as a new object. Track the session sequence for card
// invalidation only, leaving delivery to other listeners and live denials intact.
const sessionChanges = new WeakMap<QueryClient, Map<string, number>>();
function firstSessionChange(qc: QueryClient, frame: TopicFrame) {
  if (frame.op !== "ev") return true;
  watchWorkCardViewer(qc);
  let cursors = sessionChanges.get(qc);
  if (!cursors) {
    cursors = new Map();
    sessionChanges.set(qc, cursors);
  }
  if ((cursors.get(frame.topic) ?? 0) >= frame.seq) return false;
  cursors.set(frame.topic, frame.seq);
  return true;
}

/** A second login can use the same account. Discard the first login's requests before any UI commit. */
export function watchWorkCardViewer(qc: QueryClient) {
  if (viewers.has(qc)) return;
  viewers.add(qc);
  let viewer = currentCheckoutViewer(qc);
  qc.getQueryCache().subscribe((event) => {
    if (
      (event.type !== "updated" && event.type !== "removed") ||
      event.query.queryKey.length !== 1 ||
      event.query.queryKey[0] !== queryKeys.me[0]
    )
      return;
    const next = currentCheckoutViewer(qc);
    if (viewer === next) return;
    viewer = next;
    sessionChanges.delete(qc);
    resetWorkCards(qc, {}, "discard");
  });
}

type Reason = "refresh" | "offline" | "discard" | "reconnect";
export function resetWorkCards(qc: QueryClient, change: WorkChange = {}, reason: Reason = "refresh") {
  const cache = qc.getQueryCache();
  const { conversationId, messageId, sessionId } = change;
  const messages = new Set<string>();
  const sessions = new Set<string>();
  const matches = (id: string, conv: string, thread: string | null, ref: WorkCardProjection) =>
    (!messageId || id === messageId || thread === messageId) &&
    (!conversationId || conv === conversationId) &&
    (!sessionId || ref.sessionId === sessionId);
  const mark = (id: string, ref: WorkCardProjection) => {
    messages.add(id);
    sessions.add(ref.sessionId);
  };
  const refresh = (query: Query, requireRead?: () => boolean) => {
    const match = { queryKey: query.queryKey, exact: true };
    if (reason === "refresh" || reason === "reconnect") {
      disconnected.delete(query);
      refreshAfterReplay(qc, match, requireRead);
    } else {
      if (reason === "offline") disconnected.add(query);
      else disconnected.delete(query);
      void qc.invalidateQueries({ ...match, refetchType: "none" });
    }
  };
  // A reset also aborts pending origin commands and link redemption before a refetch can start.
  for (const query of cache.findAll({ queryKey: workCardKeys.all })) {
    const source = query.queryKey[5] as WorkCardSource;
    if (
      !source?.binding ||
      !matches(source.messageId, source.conversationId, source.threadId, source.binding)
    )
      continue;
    mark(source.messageId, source.binding);
    query.reset();
    if (!query.getObserversCount()) cache.remove(query);
    else refresh(query);
  }
  const organizationId = qc.getQueryData<MeResponse>(queryKeys.me)?.organization?.id;
  let changed = false;
  let neutralMatch = false;
  const affected = new Set<string>();
  const strip = (message: Message) => {
    // A concurrent version change can leave only the neutral row in history.
    // A later marker requests a fresh projection, never restores the old card.
    if (
      change.marker === "updated" &&
      message.id === messageId &&
      message.conversationId === conversationId &&
      neutralWorkUpdate(message, organizationId)
    ) {
      neutralMatch = true;
      affected.add(message.id);
    }
    const ref = message.card?.workCard;
    if (!ref || !matches(message.id, message.conversationId, message.threadId, ref)) return message;
    changed = true;
    affected.add(message.id);
    mark(message.id, ref);
    const { card: _card, ...safe } = message;
    return safe;
  };
  // Keep unrelated messages and unsubmitted drafts in place, including detached around-pages.
  function clean<T>(prefix: readonly string[], patch: (data: T) => T) {
    for (const query of cache.findAll({ queryKey: prefix })) {
      const key = query.queryKey;
      const thread = key[1] === "thread",
        local = key[1] === "messages" || key[1] === "pins" || key[0] === "ai";
      if (local && conversationId && key[2] !== conversationId) continue;
      changed = false;
      neutralMatch = false;
      affected.clear();
      const data = query.state.data as T | undefined;
      const next = data && patch(data);
      const inserted =
        change.marker === "created" && ((local && key[1] !== "pins") || (thread && key[2] === change.rootId));
      const pending =
        query.state.fetchStatus !== "idle" && (!messageId || !data || change.marker !== "created");
      const interrupted = reason === "offline" || reason === "discard";
      if (
        !changed &&
        !neutralMatch &&
        !inserted &&
        !pending &&
        !(interrupted && pendingPages.has(query)) &&
        !(reason === "reconnect" && disconnected.has(query))
      )
        continue;
      void qc.cancelQueries({ queryKey: key, exact: true });
      if (changed && next) qc.setQueryData(key, next);
      if (key[1] === "messages" && data) {
        if (inserted && messageId) affected.add(messageId);
        refreshWindowCards(query, reason === "discard" ? null : affected);
      }
      pendingPages.delete(query);
      if (interrupted) {
        refresh(query);
        continue;
      }
      if (reason === "reconnect") disconnected.delete(query);
      const viewer = currentCheckoutViewer(qc);
      if (!viewer || disconnected.has(query)) continue;
      // A neutral insert or a stripped card needs an authoritative read even
      // when another row clears isInvalidated before the replay timer fires.
      const ticket = Symbol();
      pendingPages.set(query, ticket);
      const live = () =>
        pendingPages.get(query) === ticket &&
        currentCheckoutViewer(qc) === viewer &&
        !disconnected.has(query) &&
        cache.find({ queryKey: key, exact: true }) === query;
      const schedule = () => {
        if (live())
          refresh(query, () => {
            if (!live()) return false;
            pendingPages.delete(query);
            return true;
          });
      };
      // Let the ordinary reducer insert the neutral row before cancellation.
      if (inserted) queueMicrotask(schedule);
      else schedule();
    }
  }
  clean<MessagePage>(chatKeys.allMessages, (pg) => ({ ...pg, messages: pg.messages.map(strip) }));
  clean<ThreadResponse>(chatKeys.threads, (t) => ({
    ...t,
    root: strip(t.root),
    replies: t.replies.map(strip),
  }));
  clean<AiChatSnapshot>(["ai", "chat"], (s) => ({ ...s, messages: s.messages.map(strip) }));
  clean<PinnedMessageList>(["chat", "pins"], (s) => ({
    ...s,
    pins: s.pins.map((p) => ({ ...p, message: strip(p.message) })),
  }));
  clean<InfiniteData<SavedList>>(chatKeys.saved, (s) => ({
    ...s,
    pages: s.pages.map((pg) => ({
      ...pg,
      items: pg.items.map((item) => ({ ...item, message: strip(item.message) })),
    })),
  }));
  clean<InfiniteData<ThreadList>>(chatKeys.threadList, (s) => ({
    ...s,
    pages: s.pages.map((pg) => ({
      ...pg,
      threads: pg.threads.map((t) => ({ ...t, root: strip(t.root), lastReplies: t.lastReplies?.map(strip) })),
    })),
  }));
  if (!conversationId) {
    for (const [key, card] of qc.getQueriesData<AgentCard>({ queryKey: ["chat", "card"] })) {
      const id = key[2];
      if (typeof id === "string" && card?.workCard && (!sessionId || sessionId === card.workCard.sessionId))
        mark(id, card.workCard);
    }
  }
  for (const id of messages) qc.removeQueries({ queryKey: cardKeys.card(id), exact: true });
  const linked = (notice: Notice) => {
    const link = notice.link;
    if (link?.kind === "work_session" || link?.kind === "work_approval") return sessions.has(link.sessionId);
    return (
      link?.kind === "message" &&
      (messages.has(link.messageId) || (!messageId && conversationId === link.conversationId))
    );
  };
  for (const query of cache.findAll({ queryKey: ["notices"] })) {
    const data = query.state.data as InfiniteData<NoticeList> | Notice | undefined;
    const affected =
      data && ("pages" in data ? data.pages.some((page) => page.items.some(linked)) : linked(data));
    if (
      !affected &&
      !(reason === "reconnect" && disconnected.has(query)) &&
      !(sessions.size && query.state.fetchStatus !== "idle")
    )
      continue;
    query.reset();
    if (query.getObserversCount()) refresh(query);
    else cache.remove(query);
  }
  for (const id of sessions) {
    const detail = cache.find({ queryKey: wzKeys.session(id), exact: true });
    if (!detail) continue;
    if (!detail.getObserversCount()) {
      cache.remove(detail);
      continue;
    }
    // The independent session surface owns the editor and the policy checks for a private rights frame.
    if (sessionId) resetSessionRights(qc, id, "refresh");
    else if (reason === "refresh") refreshAfterReplay(qc, { queryKey: wzKeys.session(id), exact: true });
  }
}

/** Return true for a marker-only update. Ordinary message reducers require a complete message. */
export function onWorkCardFrame(qc: QueryClient, frame: TopicFrame): boolean {
  const me = qc.getQueryData<MeResponse>(queryKeys.me);
  if (
    frame.op === "eph" &&
    frame.type !== EventTypes.workSessionAccessChanged &&
    frame.type !== EventTypes.permissionDenied
  )
    return false;
  const data = frame.data && typeof frame.data === "object" ? (frame.data as Record<string, unknown>) : null;
  const markerOnly = frame.type === EventTypes.messageUpdated && !!data && "workCard" in data;
  if (!me?.user?.id || !me.organization?.id) return markerOnly;
  const conv = frame.topic.startsWith("conv:") ? Id.safeParse(frame.topic.slice(5)).data : undefined;
  const personal = frame.topic === `user:${me.user.id}`;
  const org = frame.topic === `org:${me.organization.id}`;
  const session = frame.topic.startsWith("ws:") ? Id.safeParse(frame.topic.slice(3)).data : undefined;
  if (!personal && !conv && !session && !org) return markerOnly;
  if (
    conv &&
    frame.op === "ev" &&
    (frame.type === EventTypes.messageUpdated || frame.type === EventTypes.messageCreated) &&
    data &&
    "workCard" in data
  ) {
    const marker = WorkCardInvalidation.safeParse(data.workCard);
    const inserted = frame.type === EventTypes.messageCreated;
    const created = inserted ? MessageCreatedEvent.safeParse(data).data?.message : undefined;
    if (
      !marker.success ||
      (inserted &&
        (created?.id !== marker.data.messageId ||
          created.conversationId !== conv ||
          !neutralWorkUpdate(created, me.organization.id)))
    )
      return true;
    if (seenFrames(qc, frame))
      resetWorkCards(qc, {
        conversationId: conv,
        messageId: marker.data.messageId,
        rootId: created?.threadId,
        marker: inserted ? "created" : "updated",
      });
    return !inserted;
  }
  if (!seenFrames(qc, frame)) return false;
  if (conv && frame.type === EventTypes.messageDeleted && data?.conversationId === conv) {
    const id = Id.safeParse(data.messageId).data;
    if (id) resetWorkCards(qc, { conversationId: conv, messageId: id });
  } else if (
    conv &&
    (frame.type === EventTypes.aiChatAccessChanged ||
      frame.type === EventTypes.conversationMemberRemoved ||
      frame.type === EventTypes.conversationUpdated)
  ) {
    resetWorkCards(qc, { conversationId: conv });
  } else if (
    (personal || session) &&
    (frame.type === EventTypes.workSessionAccessChanged ||
      frame.type === EventTypes.workSessionRemoved ||
      frame.type === EventTypes.permissionDenied ||
      frame.type === EventTypes.sessionFollowed)
  ) {
    const id = Id.safeParse(frame.type === EventTypes.workSessionRemoved ? data?.id : data?.sessionId).data;
    if (id && (personal || (id === session && firstSessionChange(qc, frame))))
      resetWorkCards(qc, { sessionId: id });
  } else if ((personal || org) && sessionListStale(frame, me.user.id)) resetWorkCards(qc);
  return false;
}
