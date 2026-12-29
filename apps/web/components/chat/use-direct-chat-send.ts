"use client";

import type { Attachment, LearningInput } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, type SetStateAction, useCallback, useRef } from "react";
import { toast } from "sonner";
import { errorMessage, isApiError } from "@/lib/api";
import { appendContext, askContextBody } from "@/lib/ask-context-store";
import type { useBotQueue } from "@/lib/bot-queue-queries";
import { holdUnanswered, useChatPending, waitsBehind } from "@/lib/chat-outbox";
import { applyMessage, chatKeys, postMessage, setReadHold } from "@/lib/chat-queries";
import type { AskContext } from "@/lib/open-context";
import { checkChatIntent } from "@/lib/secret-preflight";
import type { ComposerApi } from "./composer";
import type { AskFile } from "./context-tray";
import type { PendingMessage } from "./message-list";
import { type QuoteSubmission, quoteFields } from "./quote-preview";

/**
 * The send path of a private chat (Phase 35 D-02, D-03, POS-02): extracted from `DirectChatBody` so the chat and the
 * onboarding stage send, queue, retry and refuse through one path, never a fork. It owns the optimistic rows, the post,
 * the queue hand-off, the read cursor's bump and what a refusal restores.
 */

type BotQueue = ReturnType<typeof useBotQueue>;
export type SendShortcut = BotQueue["shortcut"];

/** What a refused message gives back (one rule, unit-tested; `deliver` only applies it). */
export type SendRefusal =
  | { kind: "restore-quote"; full: boolean; unreadable: boolean }
  | { kind: "restore-draft"; full: boolean; unreadable: boolean; refresh: boolean }
  | { kind: "failed" };

/**
 * A refused quoted reply (a 4xx other than 429) restores its quote; a full queue, an unreadable linked source or a
 * missing file restores the draft (an unreadable source also refreshes the page); anything else marks the row failed.
 */
export function sendRefusal(err: unknown, { hasQuote }: { hasQuote: boolean }): SendRefusal {
  if (!isApiError(err)) return { kind: "failed" };
  const full = err.code === "queue_full";
  const unreadable = err.code === "context_unreadable" || err.code === "file_not_found";
  if (hasQuote && err.status >= 400 && err.status < 500 && err.status !== 429) {
    return { kind: "restore-quote", full, unreadable };
  }
  if (full || unreadable) {
    return { kind: "restore-draft", full, unreadable, refresh: err.code === "context_unreadable" };
  }
  return { kind: "failed" };
}

/** The context tray of the surface (the chat's suggested pages and file); absent on a surface without one. */
export interface DirectChatSendContext {
  enabled: boolean;
  attached: AskContext[];
  setAttached: (next: SetStateAction<AskContext[]>) => void;
  file: AskFile | null;
  setFile: (file: AskFile | null) => void;
  setUnreadable: (unreadable: boolean) => void;
}

export interface DirectChatSendOptions {
  conversationId: string;
  composerApi: RefObject<ComposerApi | null>;
  markReadNow: (seq: number) => void;
  /** From the caller's `useBotQueue`. */
  queue: Pick<BotQueue, "afterPost" | "setFull">;
  /** Runs as a message is sent (the chat returns to the live tail and scrolls to the bottom). */
  beforeSend?: () => void;
  /** Only `DirectChatBody` passes them: the quote draft and the context tray. */
  extras?: {
    takeQuote?: (body: string, attachments: Attachment[]) => QuoteSubmission;
    context?: DirectChatSendContext;
  };
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function useDirectChatSend({
  conversationId,
  composerApi,
  markReadNow,
  queue,
  beforeSend,
  extras,
}: DirectChatSendOptions) {
  const qc = useQueryClient();
  const { afterPost, setFull } = queue;
  // The tab's outbox: a message the server never answered waits there and goes again by itself.
  const [pending, setPending] = useChatPending(conversationId);
  // Read when a message is sent: the surface may define its scroll step and quote after this call (its scroll depends
  // on `pending`), and a send always sees the values of the latest render.
  const latest = useRef({ beforeSend, extras });
  latest.current = { beforeSend, extras };

  const deliver = useCallback(
    async (p: PendingMessage, shortcut: SendShortcut = null) => {
      if (waitsBehind(conversationId, p)) return;
      try {
        const msg = await postMessage(conversationId, {
          body: p.body,
          ...(p.learningInput ? { learningInput: p.learningInput } : {}),
          ...quoteFields(p.quotedMessageId),
          clientMessageId: p.clientMessageId,
          ...askContextBody(p.attachedContext ?? []),
          ...(p.attachedFile ? { fileRef: p.attachedFile.ref } : {}),
          ...(p.attachments?.length ? { attachmentIds: p.attachments.map((a) => a.id) } : {}),
        });
        applyMessage(qc, msg);
        afterPost(msg.id, shortcut, !!(p.attachments?.length || p.attachedContext?.length || p.attachedFile));
        setPending((prev) => prev.filter((x) => x.clientMessageId !== p.clientMessageId));
        // Sending ends a "marked unread" hold: the member is reading here (CHAT-09).
        setReadHold(conversationId, null);
        markReadNow(msg.seq);
      } catch (err) {
        if (holdUnanswered(conversationId, p, err)) return;
        const context = latest.current.extras?.context;
        const refusal = sendRefusal(err, { hasQuote: !!p.restoreQuote });
        if (refusal.kind === "restore-quote") {
          if (p.attachedContext) context?.setAttached((prev) => appendContext(p.attachedContext ?? [], prev));
          if (p.attachedFile) context?.setFile(p.attachedFile);
          if (refusal.full) setFull(true);
          if (refusal.unreadable) context?.setUnreadable(true);
          p.restoreQuote?.();
          setPending((prev) => prev.filter((x) => x.clientMessageId !== p.clientMessageId));
          toast.error("Your reply was not sent. Check the original message or remove the quote.");
          return;
        }
        if (refusal.kind === "restore-draft") {
          // The refusal may mean a linked source on an older message is no longer readable.
          // Refresh the visible tail and any open permalink without dropping the unsent draft.
          if (refusal.refresh) void qc.invalidateQueries({ queryKey: chatKeys.messages(conversationId) });
          setFull(refusal.full);
          context?.setUnreadable(refusal.unreadable);
          if (p.attachedContext) context?.setAttached((prev) => appendContext(p.attachedContext ?? [], prev));
          if (p.attachedFile) context?.setFile(p.attachedFile);
          setPending((prev) => prev.filter((x) => x.clientMessageId !== p.clientMessageId));
          if (p.body) composerApi.current?.restoreDraft?.(p.body);
          for (const file of p.attachments ?? []) composerApi.current?.addServerAttachment(file);
          return;
        }
        setPending((prev) =>
          prev.map((x) => (x.clientMessageId === p.clientMessageId ? { ...x, failed: true } : x)),
        );
        toast.error(errorMessage(err));
      }
    },
    [conversationId, qc, markReadNow, afterPost, setFull, composerApi, setPending],
  );

  const send = useCallback(
    (
      body: string,
      attachments: Attachment[] = [],
      learningInput: LearningInput = { kind: "excluded" },
      shortcut: SendShortcut = null,
    ) => {
      if (!checkChatIntent(body)) return;
      const { beforeSend: before, extras: ex } = latest.current;
      const context = ex?.context;
      const contextEnabled = context?.enabled === true;
      const attached = contextEnabled ? context.attached : [];
      const attachedFile = contextEnabled ? context.file : null;
      const submission = ex?.takeQuote ? ex.takeQuote(body, attachments) : {};
      const p: PendingMessage = {
        clientMessageId: newId(),
        ...submission,
        learningInput:
          submission.quotedMessageId || attached.length || attachedFile
            ? { kind: "excluded" }
            : learningInput,
        body,
        threadRootId: null,
        failed: false,
        createdAt: new Date().toISOString(),
        ...(attachments.length ? { attachments } : {}),
        ...(attached.length ? { attachedContext: attached } : {}),
        ...(attachedFile ? { attachedFile } : {}),
      };
      context?.setAttached([]);
      context?.setFile(null);
      context?.setUnreadable(false);
      before?.();
      setPending((prev) => [...prev, p]);
      void deliver(p, shortcut);
    },
    [deliver, setPending],
  );

  const retry = useCallback(
    (p: PendingMessage) => {
      if (!checkChatIntent(p.body)) return;
      setPending((prev) =>
        prev.map((x) => (x.clientMessageId === p.clientMessageId ? { ...x, failed: false } : x)),
      );
      void deliver({ ...p, failed: false });
    },
    [deliver, setPending],
  );

  return { pending, send, retry };
}
