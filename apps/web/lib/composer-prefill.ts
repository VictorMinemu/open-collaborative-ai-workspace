"use client";

import { create } from "zustand";

/**
 * Phase 34 (D-04, UI-SPEC § 3.4 and § 5, W2): one short-lived, in-memory hand-over of text into one chat's composer,
 * for "Create with Alter" and "Ask Alter to suggest work chats" on the WhatsApp page. The text lands in the message box
 * with the caret at the end and is never sent: the member presses Send. It is never put in a URL, storage or a log, it
 * only fills the composer of the same viewer in the named conversation, and it expires after two minutes.
 */
export interface ComposerPrefill {
  viewer: string;
  conversationId: string;
  text: string;
}

export const useComposerPrefill = create<{ pending: ComposerPrefill | null }>(() => ({ pending: null }));

/** Drops the hand-over once its composer took it (or it expired); a newer one is left alone. */
export function takePrefill(prefill: ComposerPrefill) {
  if (useComposerPrefill.getState().pending === prefill) useComposerPrefill.setState({ pending: null });
}

/** Leaves `text` for the viewer's composer in `conversationId` (a later hand-over replaces it). */
export function leavePrefill(prefill: ComposerPrefill) {
  const pending = { ...prefill };
  useComposerPrefill.setState({ pending });
  setTimeout(() => takePrefill(pending), 120_000);
  return pending;
}

/** The composer's draft once the hand-over is put in: the text alone, or after what the person already typed. */
export const withPrefill = (draft: string, text: string) => (draft.trim() ? `${draft}\n${text}` : text);
