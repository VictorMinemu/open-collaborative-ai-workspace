"use client";

import { type Dispatch, type SetStateAction, useCallback } from "react";
import { create } from "zustand";
import type { PendingMessage } from "@/components/chat/message-list";
import { errorMessage, isUnavailable } from "./api";
import { persistable } from "./work-composer-drafts";

/**
 * The messages of this tab that the API has not confirmed, per conversation. They outlive the view that wrote them, so
 * moving to another chat, a dead connection or a deploy never loses one. A message the server did not answer waits
 * here and goes out by itself, in order (`deliverWaiting`). Its `clientMessageId` never changes, so a message whose
 * answer was lost is not posted twice. A message the API refused stays as "Not sent" for the person to decide.
 */
export interface ChatOutboxState {
  /** Person and organization (`draftScopeKey`) these messages belong to. */
  scope: string | null;
  pending: Readonly<Record<string, PendingMessage[]>>;
}

export const CHAT_OUTBOX_KEY = "ocw.chat.outbox.v1";
const NONE: PendingMessage[] = [];

export const useChatOutbox = create<ChatOutboxState>()(() => ({ scope: null, pending: {} }));

export function updatePending(conversationId: string, change: SetStateAction<PendingMessage[]>): void {
  useChatOutbox.setState(({ pending }) => {
    const { [conversationId]: current = NONE, ...others } = pending;
    const next = typeof change === "function" ? change(current) : change;
    if (next === current) return {};
    return { pending: next.length ? { ...others, [conversationId]: next } : others };
  });
}

/** `useState` for the unconfirmed messages of one conversation, kept in the outbox instead of the view. */
export function useChatPending(
  conversationId: string,
): [PendingMessage[], Dispatch<SetStateAction<PendingMessage[]>>] {
  const pending = useChatOutbox((s) => s.pending[conversationId] ?? NONE);
  const setPending = useCallback(
    (change: SetStateAction<PendingMessage[]>) => updatePending(conversationId, change),
    [conversationId],
  );
  return [pending, setPending];
}

const isWaiting = (p: PendingMessage) => p.waiting === true;
const hasWaiting = (list: readonly PendingMessage[] | undefined) => !!list?.some(isWaiting);

const mark = (conversationId: string, id: string, state: Pick<PendingMessage, "failed" | "waiting">) =>
  updatePending(conversationId, (list) =>
    list.map((p) => (p.clientMessageId === id ? { ...p, waiting: false, ...state } : p)),
  );

/** Something written earlier here still waits: a new message queues behind it instead of overtaking it. */
export function waitsBehind(conversationId: string, p: PendingMessage): boolean {
  const list = useChatOutbox.getState().pending[conversationId] ?? NONE;
  const at = list.findIndex((x) => x.clientMessageId === p.clientMessageId);
  if (!hasWaiting(at < 0 ? list : list.slice(0, at))) return false;
  mark(conversationId, p.clientMessageId, { failed: false, waiting: true });
  return true;
}

/** Keeps a message the server did not answer. False: it was answered (a refusal), so the caller handles it. */
export function holdUnanswered(conversationId: string, p: PendingMessage, err: unknown): boolean {
  if (!isUnavailable(err)) return false;
  mark(conversationId, p.clientMessageId, { failed: false, waiting: true });
  return true;
}

export function discardPending(conversationId: string, clientMessageId: string): void {
  updatePending(conversationId, (list) => list.filter((p) => p.clientMessageId !== clientMessageId));
}

/** What another account left in this tab goes as soon as this one is known. */
export function claimOutbox(scope: string): void {
  if (useChatOutbox.getState().scope === scope) return;
  useChatOutbox.setState((s) => (s.scope === null ? { scope } : { scope, pending: {} }));
}

const NEW_CHAT = "new:";
/** The place of an agent's next chat: its first message waits here until the API opens the chat. */
export const newChatKey = (agentId: string) => `${NEW_CHAT}${agentId}`;
/** The agent whose next chat waits under `key`, or null: `key` is a conversation. */
export const newChatAgent = (key: string) => (key.startsWith(NEW_CHAT) ? key.slice(NEW_CHAT.length) : null);

type Opened = (chatId: string, first: PendingMessage) => void;
const screens = new Map<string, Opened>();

/** The new-chat screen on show hears that its message opened a chat, whoever sent it. */
export function onNewChatOpened(agentId: string, opened: Opened): () => void {
  screens.set(agentId, opened);
  return () => {
    if (screens.get(agentId) === opened) screens.delete(agentId);
  };
}

export function newChatOpened(agentId: string, chatId: string, first: PendingMessage): void {
  screens.get(agentId)?.(chatId, first);
  discardPending(newChatKey(agentId), first.clientMessageId);
}

let delivering = false;

/**
 * Sends what waits, each conversation in the order it was written. False: something still waits, because the server
 * still does not answer or an earlier pass is running. `signedIn` asks the API whose session this is now, since
 * another tab may have changed the account meanwhile: nobody posts under someone else's name.
 */
export async function deliverWaiting(
  scope: string,
  signedIn: () => Promise<string | null>,
  send: (conversationId: string, p: PendingMessage) => Promise<void>,
  onRefused: (reason: string) => void,
): Promise<boolean> {
  if (delivering) return false;
  delivering = true;
  try {
    const blocked = new Set<string>();
    for (;;) {
      if ((await signedIn()) !== scope) return true;
      const state = useChatOutbox.getState();
      if (state.scope !== scope) return true;
      const entry = Object.entries(state.pending).find(([id, list]) => !blocked.has(id) && hasWaiting(list));
      if (!entry) return blocked.size === 0;
      const [conversationId, list] = entry;
      const next = list.find(isWaiting) as PendingMessage;
      try {
        await send(conversationId, next);
        discardPending(conversationId, next.clientMessageId);
      } catch (err) {
        if (isUnavailable(err)) {
          // One conversation's bad luck (a slow post) does not hold the others back.
          blocked.add(conversationId);
          continue;
        }
        mark(conversationId, next.clientMessageId, { failed: true });
        onRefused(errorMessage(err));
      }
    }
  } catch {
    return false; // `/me` did not answer either
  } finally {
    delivering = false;
  }
}

type OutboxStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * What a reload keeps: every unconfirmed message, without its callbacks and never with a secret in the text. One that
 * was still on its way waits afterwards: nobody is left to hear its answer, and the same id never posts it twice.
 */
export function saveOutbox(storage: OutboxStorage, { scope, pending }: ChatOutboxState): void {
  const kept = Object.entries(pending).flatMap(([id, list]) => {
    const rows = list
      .filter((p) => persistable(p.body))
      .map(({ restoreQuote: _callback, ...p }) => (p.failed ? p : { ...p, waiting: true }));
    return rows.length ? [[id, rows] as const] : [];
  });
  if (scope && kept.length)
    storage.setItem(CHAT_OUTBOX_KEY, JSON.stringify({ scope, pending: Object.fromEntries(kept) }));
  else storage.removeItem(CHAT_OUTBOX_KEY);
}

const readable = (p: Partial<PendingMessage> | null): p is PendingMessage =>
  typeof p?.clientMessageId === "string" &&
  typeof p.body === "string" &&
  typeof p.createdAt === "string" &&
  typeof p.failed === "boolean" &&
  (p.threadRootId === null || typeof p.threadRootId === "string");

export function readOutbox(storage: OutboxStorage): ChatOutboxState {
  const empty = { scope: null, pending: {} };
  try {
    const raw = JSON.parse(storage.getItem(CHAT_OUTBOX_KEY) ?? "null") as Partial<ChatOutboxState> | null;
    if (typeof raw?.scope !== "string" || typeof raw.pending !== "object" || !raw.pending) return empty;
    const entries = Object.entries(raw.pending).flatMap(([id, list]) =>
      Array.isArray(list) && list.every(readable) ? [[id, list] as const] : [],
    );
    return { scope: raw.scope, pending: Object.fromEntries(entries) };
  } catch {
    return empty;
  }
}

if (typeof window !== "undefined") {
  try {
    const storage = window.sessionStorage;
    useChatOutbox.setState(readOutbox(storage));
    useChatOutbox.subscribe((state) => {
      try {
        saveOutbox(storage, state);
      } catch {
        // Quota: the messages still wait on this page.
      }
    });
  } catch {
    // Storage is blocked: the messages still wait on this page.
  }
}
