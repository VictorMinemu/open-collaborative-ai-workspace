"use client";

import { create } from "zustand";
import type { TextVersion } from "./text-file-adapter";

/**
 * Open text drafts (Phase 07.2, 07.2-12, UI-SPEC "Edit, save and guard"; generalised in 07.25 D-08). A draft lives
 * outside the lazy editor so its host can guard every way out of Edit (tree, breadcrumb, tabs, back controls, browser
 * back) and the text survives the editor unmounting. One draft per store at a time: Edit opens on one file.
 *
 * The Memory page uses `useMemoryDraft` and its shell's dialog. Files uses `useFileDraft` even when editing
 * memory. Its own discard dialog must be able to answer a pending request without mounting the Memory page.
 */

/** Any root's draft: `key` is the file's `refKey`, `baseVersion` the version the edit started from. */
export interface TextDraft {
  key: string;
  /** The version the edit started from; sent with the save (memory: `expectedVersion`). */
  baseVersion: TextVersion;
  /** The content of `baseVersion` (Save stays disabled while the draft equals it). */
  original: string;
  content: string;
  /** Keep the split preview attached to this draft when a viewer changes layout. */
  movePreview?: boolean;
}

export interface MemoryDraft extends TextDraft {
  scopeId: string;
  path: string;
  fileId: string;
  baseVersion: number;
}

export interface DraftPending {
  leave: () => void;
  stay?: () => void;
}

export interface DraftState<D extends TextDraft> {
  draft: D | null;
  /** A pending way out of Edit, held until the Discard dialog answers. */
  pending: DraftPending | null;
  start: (draft: Omit<D, "content"> & { content?: string }) => void;
  update: (content: string) => void;
  setPreview: (key: string, open: boolean) => void;
  /** After a successful save (or Keep mine) the draft rebases on the saved version. */
  rebase: (version: D["baseVersion"], content: string) => void;
  clear: () => void;
  /** Runs `leave` now when nothing is unsaved, else asks first (Discard dialog). */
  guard: (leave: () => void, stay?: () => void) => void;
  answer: (discard: boolean) => void;
}

export const isDirty = (d: TextDraft | null): boolean => !!d && d.content !== d.original;

export function createDraftStore<D extends TextDraft>() {
  return create<DraftState<D>>()((set, get) => ({
    draft: null,
    pending: null,
    start: (d) => set({ draft: { ...d, content: d.content ?? d.original } as D }),
    update: (content) => set((s) => (s.draft ? { draft: { ...s.draft, content } } : s)),
    setPreview: (key, open) =>
      set((s) => (s.draft?.key === key ? { draft: { ...s.draft, movePreview: open } } : s)),
    rebase: (version, content) =>
      set((s) => (s.draft ? { draft: { ...s.draft, baseVersion: version, original: content, content } } : s)),
    clear: () => set({ draft: null, pending: null }),
    guard: (leave, stay) => {
      if (!isDirty(get().draft)) {
        set({ draft: null });
        leave();
        return;
      }
      set({ pending: { leave, ...(stay ? { stay } : {}) } });
    },
    answer: (discard) => {
      const pending = get().pending;
      if (discard) {
        set({ draft: null, pending: null });
        pending?.leave();
      } else {
        set({ pending: null });
        pending?.stay?.();
      }
    },
  }));
}

/** The open memory draft (memory's shell guards it with its own Discard dialog). */
export const useMemoryDraft = createDraftStore<MemoryDraft>();

/** The open draft of every other root (sandbox, Saved, Edit a copy); the editor asks its own discard question. */
export const useFileDraft = createDraftStore<TextDraft>();
