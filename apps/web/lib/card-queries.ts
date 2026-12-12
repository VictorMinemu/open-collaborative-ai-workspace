"use client";

import {
  type AgentCard,
  type AgentCardDecisionRequest,
  AgentCard as AgentCardSchema,
  type Message,
  type MessagePage,
  type PinnedMessageList,
  type QuestionAnswerRequest,
  QuestionAnswerResponse,
  type SavedList,
  type ThreadResponse,
} from "@ocw/contracts";
import {
  type InfiniteData,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { mergeCard, shownCard } from "./agent-cards";
import { api } from "./api";
import { chatKeys } from "./chat-queries";
import { inboxKeys } from "./inbox-queries";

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
 * the `skill_draft` card's view (its asker's alone) joins them.
 */
export const PER_VIEWER_CARD_KINDS = [
  "profile",
  "connector_offer",
  "connector_setup",
  "skill_draft",
] as const;
type PerViewerKind = (typeof PER_VIEWER_CARD_KINDS)[number];

/** Each per-viewer kind's view field on `AgentCard`. */
const VIEW_FIELD = {
  profile: "profile",
  connector_offer: "connectorOffer",
  connector_setup: "connectorSetup",
  skill_draft: "skillDraft",
} as const satisfies Record<PerViewerKind, keyof AgentCard>;

const viewFieldOf = (kind: AgentCard["kind"]) =>
  (PER_VIEWER_CARD_KINDS as readonly string[]).includes(kind) ? VIEW_FIELD[kind as PerViewerKind] : null;

/**
 * The shown card with the viewer's own cached view when a live update (no view) replaced it: only the same kind's view,
 * from this viewer's copy of this message, and only while the shown card has none of its own. The server's next read
 * for this viewer replaces it (T-0726-32-I).
 */
export function keepViewerView(shown: AgentCard, viewer: AgentCard | undefined): AgentCard {
  const field = viewFieldOf(shown.kind);
  if (!field || !viewer || viewer.kind !== shown.kind || shown[field] != null) return shown;
  const view = viewer[field];
  return view == null ? shown : { ...shown, [field]: view };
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
  const known = card.viewerCan !== undefined;
  const viewer = useQuery({
    queryKey: cardKeys.card(messageId),
    queryFn: ({ signal }) => api.get(`/api/v1/cards/${messageId}`, { schema: AgentCardSchema, signal }),
    enabled: !known,
    ...(known ? { initialData: card } : {}),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 10 * 60_000,
    retry: false,
  });
  const cached = viewer.data;
  const stale =
    !known &&
    viewFieldOf(card.kind) !== null &&
    cached !== undefined &&
    (at(card) > at(cached) || card.version > cached.version);
  // Keyed by the live copy's version: one re-read per update, never a loop (the read writes the viewer copy).
  const staleVersion = stale ? card.version : null;
  useEffect(() => {
    if (staleVersion !== null) void refreshCard(qc, messageId);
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
  decision: { outcome: "approved" | "denied"; actionHash?: string | undefined; note?: string | undefined },
): Promise<AgentCard> {
  const { outcome, actionHash, note } = decision;
  const body: AgentCardDecisionRequest = actionHash
    ? { outcome, actionHash, ...(note ? { note } : {}) }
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
