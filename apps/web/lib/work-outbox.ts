"use client";

import { create } from "zustand";
import { ApiRequestError, errorMessage } from "./api";
import { persistable } from "./work-composer-drafts";
import type { PromptIntent } from "./workzone-queries";

/**
 * Work Zone messages sent while the connection is down. Each one stays visible in its session, can be edited or removed,
 * and goes out by itself once the connection is back. Its operation id never changes, so a message whose answer was lost
 * is never queued twice. The API decides access when it arrives.
 *
 * Kept in memory and copied to this tab's sessionStorage, so a reload shows it again. A message that survived a reload
 * waits for the person to send it.
 */
export interface HeldPrompt {
  /** Person and organization (`draftScopeKey`). */
  scope: string;
  sessionId: string;
  intent: PromptIntent;
  state: "waiting" | "sending" | "failed";
  reason?: string;
}

export const OUTBOX_STORAGE_KEY = "ocw.workzone.outbox.v1";
const RELOADED = "The page was reloaded before this was sent.";

export const useWorkOutbox = create<{ held: HeldPrompt[] }>()(() => ({ held: [] }));

const update = (change: (held: HeldPrompt[]) => HeldPrompt[]) =>
  useWorkOutbox.setState(({ held }) => ({ held: change(held) }));

function patch(operationId: string, state: HeldPrompt["state"], reason?: string) {
  update((held) =>
    held.map((item) => {
      if (item.intent.operationId !== operationId) return item;
      const { reason: _reason, ...rest } = item;
      return { ...rest, state, ...(reason ? { reason } : {}) };
    }),
  );
}

export function holdPrompt(scope: string, sessionId: string, intent: PromptIntent) {
  update((held) =>
    held.some((item) => item.intent.operationId === intent.operationId)
      ? held
      : [...held, { scope, sessionId, intent, state: "waiting" }],
  );
}

export function dropHeldPrompt(operationId: string) {
  update((held) => held.filter((item) => item.intent.operationId !== operationId));
}

export function retryHeldPrompt(operationId: string) {
  patch(operationId, "waiting");
}

/** Without a session, everything: the person signed out, or another person or organization signed in. */
export function clearHeldPrompts(sessionId?: string) {
  if (useWorkOutbox.getState().held.length)
    update((held) => (sessionId ? held.filter((item) => item.sessionId !== sessionId) : []));
}

/** What another account left in this tab goes as soon as this one is known. */
export function keepHeldPromptsOf(scope: string) {
  if (useWorkOutbox.getState().held.some((item) => item.scope !== scope))
    update((held) => held.filter((item) => item.scope === scope));
}

/** The request may never have reached the API, or the API could not answer it. The same operation can be sent again. */
export function undelivered(err: unknown) {
  return !(err instanceof ApiRequestError) || err.status === 0 || err.status === 429 || err.status >= 500;
}

let delivering = false;

/** Sends the waiting messages in order. False: something still waits, because the connection failed again or an
 * earlier delivery has not finished. `signedIn` asks the API whose session this is now: another tab can have changed
 * the account during the interruption, and nobody sends under someone else's name. */
export async function deliverHeldPrompts(
  scope: string,
  current: () => boolean,
  signedIn: () => Promise<string | null>,
  send: (item: HeldPrompt) => Promise<unknown>,
): Promise<boolean> {
  if (delivering) return false;
  delivering = true;
  try {
    while (current()) {
      const item = useWorkOutbox.getState().held.find((i) => i.scope === scope && i.state === "waiting");
      if (!item) return true;
      const { operationId } = item.intent;
      patch(operationId, "sending");
      try {
        if ((await signedIn()) !== scope) {
          clearHeldPrompts();
          return true;
        }
        await send(item);
        dropHeldPrompt(operationId);
      } catch (err) {
        if (undelivered(err)) {
          patch(operationId, "waiting");
          return false;
        }
        patch(operationId, "failed", errorMessage(err));
      }
    }
    return true;
  } finally {
    delivering = false;
  }
}

type OutboxStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function saveHeldPrompts(storage: OutboxStorage, held: HeldPrompt[]) {
  const kept = held.filter((item) => persistable(item.intent.body));
  if (kept.length) storage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(kept));
  else storage.removeItem(OUTBOX_STORAGE_KEY);
}

export function readHeldPrompts(storage: OutboxStorage): HeldPrompt[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(OUTBOX_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.flatMap((item: Partial<HeldPrompt> | null) =>
      typeof item?.scope === "string" &&
      typeof item.sessionId === "string" &&
      typeof item.intent?.operationId === "string" &&
      typeof item.intent.body === "string"
        ? [
            {
              scope: item.scope,
              sessionId: item.sessionId,
              intent: item.intent,
              state: "failed" as const,
              reason: item.state === "failed" && item.reason ? item.reason : RELOADED,
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

if (typeof window !== "undefined") {
  try {
    const storage = window.sessionStorage;
    useWorkOutbox.setState({ held: readHeldPrompts(storage) });
    useWorkOutbox.subscribe(({ held }) => {
      try {
        saveHeldPrompts(storage, held);
      } catch {
        // Quota: the messages still wait on this page.
      }
    });
  } catch {
    // Storage is blocked: the messages still wait on this page.
  }
}
