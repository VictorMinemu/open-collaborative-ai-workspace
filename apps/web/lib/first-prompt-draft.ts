"use client";

import { create } from "zustand";

/**
 * Phase 07.22 (D-10, UI-SPEC R2): a first prompt whose files did not reach the new session. The New session dialog
 * hands the text and the files over here when an upload or the prompt fails after the session exists; the session
 * composer takes the draft once and puts both back in its message box. Keyed by session id, held only in memory (a
 * `File` cannot be persisted, and nothing here is ever sent anywhere by the store itself).
 */

export interface FirstPromptDraft {
  body: string;
  files: File[];
  /** Why the files did not go (the API's sentence), shown with the restore notice. */
  reason?: string;
}

interface DraftState {
  drafts: Record<string, FirstPromptDraft>;
}

export const useFirstPromptDraft = create<DraftState>()(() => ({ drafts: {} }));

/** Keeps the draft of `sessionId` until its composer takes it (a later hand-over for the same session replaces it). */
export function handOverFirstPrompt({
  sessionId,
  body,
  files,
  reason,
}: FirstPromptDraft & { sessionId: string }): void {
  const draft: FirstPromptDraft = { body, files: [...files], ...(reason ? { reason } : {}) };
  useFirstPromptDraft.setState((s) => ({ drafts: { ...s.drafts, [sessionId]: draft } }));
}

/** The draft handed over for `sessionId`, exactly once: it leaves the store as it is taken. */
export function takeFirstPromptDraft(sessionId: string): FirstPromptDraft | undefined {
  const draft = useFirstPromptDraft.getState().drafts[sessionId];
  if (!draft) return undefined;
  useFirstPromptDraft.setState((s) => {
    const { [sessionId]: _taken, ...rest } = s.drafts;
    return { drafts: rest };
  });
  return draft;
}
