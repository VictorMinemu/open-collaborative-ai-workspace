"use client";

import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { checkChatIntent } from "@/lib/secret-preflight";

/**
 * Unsent text of each Work Zone session's composer, so switching to another session and back (the session view
 * remounts per session id) gives the person their words back, caret included.
 *
 * Kept per signed-in person and organization (the storage key carries both stable ids, so another account in the same
 * browser never reads it) and per session id. Held in memory for this page and copied to this browser's localStorage so
 * a reload keeps it; never sent to the server. A draft holding a secret (`checkChatIntent`) or longer than
 * `DRAFT_MAX_CHARS` stays in memory only. An empty text (a send, a cleared box) forgets the draft. Bounded on every
 * write: drafts untouched for `DRAFT_MAX_AGE_MS` go, then only the `DRAFT_MAX_ENTRIES` most recent stay. Storage writes
 * are batched while typing, merged with what other tabs wrote, and flushed when the page hides.
 */

export const DRAFT_STORAGE_PREFIX = "ocw.workzone.drafts.v1";
export const DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const DRAFT_MAX_ENTRIES = 50;
export const DRAFT_MAX_CHARS = 20_000;
const PERSIST_DELAY_MS = 300;

/** `[selectionStart, selectionEnd]` of the text box. */
export type DraftSelection = readonly [number, number];
export interface ComposerDraft {
  text: string;
  selection: DraftSelection | null;
  /** Epoch milliseconds of the last change. */
  at: number;
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The person and organization a draft belongs to, from `/me`; null when nobody is signed in. */
export function draftScopeKey(
  me: { organization: { id: string }; user: { id: string } } | null | undefined,
): string | null {
  return me ? `${me.organization.id}:${me.user.id}` : null;
}

export function draftStorageKey(scope: string): string {
  return `${DRAFT_STORAGE_PREFIX}:${scope}`;
}

function parseSelection(value: unknown, length: number): DraftSelection | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [start, end] = value;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  return start >= 0 && start <= end && end <= length ? [start, end] : null;
}

function parseDrafts(raw: string | null): Map<string, ComposerDraft> {
  const out = new Map<string, ComposerDraft>();
  if (!raw) return out;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
    for (const [id, entry] of Object.entries(value)) {
      if (typeof entry !== "object" || entry === null) continue;
      const { text, at, selection } = entry as Record<string, unknown>;
      if (typeof text !== "string" || !text || typeof at !== "number" || !Number.isFinite(at)) continue;
      out.set(id, { text, at, selection: parseSelection(selection, text.length) });
    }
  } catch {
    // Corrupt JSON reads as no drafts.
  }
  return out;
}

/** Drops drafts older than the maximum age, then keeps the most recent ones. */
function prune(drafts: Map<string, ComposerDraft>, now: number): Map<string, ComposerDraft> {
  const kept = [...drafts]
    .filter(([, d]) => now - d.at <= DRAFT_MAX_AGE_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, DRAFT_MAX_ENTRIES);
  return new Map(kept);
}

/** A text holding a secret or too long stays out of browser storage. */
export function persistable(text: string): boolean {
  return text.length <= DRAFT_MAX_CHARS && checkChatIntent(text);
}

export interface ComposerDraftStore {
  read(scope: string, sessionId: string): ComposerDraft | null;
  /** Records the text of the session's composer; an empty text forgets the draft. */
  write(scope: string, sessionId: string, text: string, selection: DraftSelection | null): void;
  /** Writes pending changes to storage now. */
  flush(): void;
}

export function createComposerDraftStore({
  storage,
  clock = Date.now,
  persistDelayMs = PERSIST_DELAY_MS,
}: {
  storage: () => DraftStorage | null;
  clock?: () => number;
  /** 0 writes storage at once. */
  persistDelayMs?: number;
}): ComposerDraftStore {
  const memory = new Map<string, Map<string, ComposerDraft>>();
  /** Per scope, the storage changes still to write: a draft, or null to remove it. */
  const dirty = new Map<string, Map<string, ComposerDraft | null>>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stored = (scope: string) => {
    try {
      return parseDrafts(storage()?.getItem(draftStorageKey(scope)) ?? null);
    } catch {
      return new Map<string, ComposerDraft>();
    }
  };
  const drafts = (scope: string) => {
    let map = memory.get(scope);
    if (!map) {
      map = prune(stored(scope), clock());
      memory.set(scope, map);
    }
    return map;
  };

  function flush() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    for (const [scope, changes] of dirty) {
      // Merge into what is stored now, so drafts another tab wrote stay.
      const merged = stored(scope);
      for (const [id, draft] of changes) {
        if (draft) merged.set(id, draft);
        else merged.delete(id);
      }
      const kept = prune(merged, clock());
      try {
        const key = draftStorageKey(scope);
        if (kept.size === 0) storage()?.removeItem(key);
        else storage()?.setItem(key, JSON.stringify(Object.fromEntries(kept)));
      } catch {
        // Private mode or quota: the drafts still apply on this page.
      }
    }
    dirty.clear();
  }

  return {
    read(scope, sessionId) {
      const draft = drafts(scope).get(sessionId);
      if (!draft) return null;
      if (clock() - draft.at > DRAFT_MAX_AGE_MS) {
        drafts(scope).delete(sessionId);
        return null;
      }
      return draft;
    },
    write(scope, sessionId, text, selection) {
      const map = drafts(scope);
      const changes = dirty.get(scope) ?? new Map<string, ComposerDraft | null>();
      dirty.set(scope, changes);
      if (!text) {
        if (!map.has(sessionId)) return;
        map.delete(sessionId);
        changes.set(sessionId, null);
      } else {
        const draft: ComposerDraft = { text, selection: parseSelection(selection, text.length), at: clock() };
        map.set(sessionId, draft);
        memory.set(scope, prune(map, draft.at));
        changes.set(sessionId, persistable(text) ? draft : null);
      }
      if (persistDelayMs <= 0) flush();
      else timer ??= setTimeout(flush, persistDelayMs);
    },
    flush,
  };
}

function browserStorage(): DraftStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export const composerDrafts = createComposerDraftStore({ storage: browserStorage });

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => composerDrafts.flush());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") composerDrafts.flush();
  });
}

function selectionOf(el: HTMLTextAreaElement | null): DraftSelection | null {
  return el ? [el.selectionStart, el.selectionEnd] : null;
}

/**
 * The composer text of one session, starting from its saved draft and saved as it changes (and, with the caret, when
 * the composer unmounts). The scope and session it mounted with own the draft: without a signed-in scope nothing is
 * read or written, and once the scope changes under it nothing more is written.
 */
export function useSessionDraft(
  scope: string | null,
  sessionId: string,
  ref: RefObject<HTMLTextAreaElement | null>,
  store: ComposerDraftStore = composerDrafts,
) {
  const [owner] = useState(() => (scope ? { scope, sessionId } : null));
  const [initial] = useState(() => (owner ? store.read(owner.scope, owner.sessionId) : null));
  const [text, setText] = useState(initial?.text ?? "");
  const live = owner && owner.scope === scope && owner.sessionId === sessionId ? owner : null;
  const latest = useRef({ text, live });
  useLayoutEffect(() => {
    latest.current = { text, live };
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: the caret of the restored draft, once, before paint
  useLayoutEffect(() => {
    const el = ref.current;
    const selection = initial?.selection;
    if (el && selection && el.value === initial.text) el.setSelectionRange(selection[0], selection[1]);
  }, []);

  useEffect(() => {
    if (live) store.write(live.scope, live.sessionId, text, selectionOf(ref.current));
  }, [text, live, store, ref]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: on unmount only, with the latest text and caret
  useEffect(() => {
    const el = ref.current;
    return () => {
      const { text: last, live: owned } = latest.current;
      if (owned) store.write(owned.scope, owned.sessionId, last, selectionOf(el));
    };
  }, []);

  return [text, setText] as const;
}
