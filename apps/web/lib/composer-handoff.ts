"use client";

import type { Attachment } from "@ocw/contracts";
import { create } from "zustand";

/**
 * The composer handoff (07.25-12, D-22, UI-SPEC § 11.8): Send to a chat makes a server copy of a file for one
 * conversation (plan 28) and leaves it here; that conversation's composer takes it into its tray as an uploaded file
 * the next time it can attach (usually right after the navigation that brought the person there). Nothing is posted:
 * the copy is sent with the message when the person presses Send, through the existing send path. Copies never sent are
 * swept by the server (D-33). Keyed by the lowercase conversation id; an attachment id is pending at most once.
 */

interface HandoffState {
  pending: Record<string, Attachment[]>;
}

export const useHandoffStore = create<HandoffState>(() => ({ pending: {} }));

const keyOf = (conversationId: string) => conversationId.toLowerCase();

/** Leaves `attachment` for the composer of `conversationId` (once per attachment id). */
export function handOffAttachment(conversationId: string, attachment: Attachment): void {
  const key = keyOf(conversationId);
  useHandoffStore.setState((s) => {
    const list = s.pending[key] ?? [];
    if (list.some((a) => a.id === attachment.id)) return s;
    return { pending: { ...s.pending, [key]: [...list, attachment] } };
  });
}

/** Returns and forgets what was left for `conversationId`. */
export function takeHandoff(conversationId: string): Attachment[] {
  const key = keyOf(conversationId);
  const list = useHandoffStore.getState().pending[key] ?? [];
  if (list.length === 0) return [];
  useHandoffStore.setState((s) => {
    const { [key]: _taken, ...rest } = s.pending;
    return { pending: rest };
  });
  return list;
}

/** How many attachments wait for `conversationId`'s composer (the composer's effect watches it). */
export function useHandoffCount(conversationId: string | undefined): number {
  return useHandoffStore((s) => (conversationId ? (s.pending[keyOf(conversationId)]?.length ?? 0) : 0));
}
