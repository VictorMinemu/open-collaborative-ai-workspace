"use client";

import { type CreateAgentChatRequest, MeResponse } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { createAgentChat } from "@/lib/agent-queries";
import { api } from "@/lib/api";
import { askContextBody } from "@/lib/ask-context-store";
import { claimOutbox, deliverWaiting, newChatAgent, newChatOpened, useChatOutbox } from "@/lib/chat-outbox";
import { applyMessage, markRead, postMessage, setReadHold } from "@/lib/chat-queries";
import { queryKeys, signedInMe, useMe } from "@/lib/queries";
import { useRealtimeStatus } from "@/lib/realtime";
import { draftScopeKey } from "@/lib/work-composer-drafts";
import type { PendingMessage } from "./message-list";
import { quoteFields } from "./quote-preview";

const RETRY_MS = 5_000;

/** The request body of an unconfirmed message: the same one, whichever attempt it is. */
export function pendingPost(p: PendingMessage): Parameters<typeof postMessage>[1] {
  return {
    body: p.body,
    ...(p.learningInput ? { learningInput: p.learningInput } : {}),
    ...quoteFields(p.quotedMessageId),
    clientMessageId: p.clientMessageId,
    ...(p.threadRootId ? { threadRootId: p.threadRootId } : {}),
    ...askContextBody(p.attachedContext ?? []),
    ...(p.attachedFile ? { fileRef: p.attachedFile.ref } : {}),
    ...(p.attachments?.length ? { attachmentIds: p.attachments.map((a) => a.id) } : {}),
  };
}

/** The body that opens an agent's next chat with `p`. One's own agent answers everything: nobody is mentioned. */
export function newChatBody(p: PendingMessage): CreateAgentChatRequest {
  return {
    body: p.body,
    mentions: [],
    clientMessageId: p.clientMessageId,
    ...(p.attachments?.length ? { attachmentIds: p.attachments.map((a) => a.id) } : {}),
    ...askContextBody(p.attachedContext ?? []),
  };
}

/** Sends the messages that wait for the server, from whichever page the person moved to. Renders nothing. */
export function ChatOutboxDelivery() {
  const qc = useQueryClient();
  const scope = draftScopeKey(signedInMe(useMe({ enabled: false })));
  const open = useRealtimeStatus() === "open";
  const waiting = useChatOutbox(({ pending }) =>
    Object.values(pending).some((list) => list.some((p) => p.waiting)),
  );
  useEffect(() => {
    if (scope) claimOutbox(scope);
  }, [scope]);
  // `open` is a trigger, not a condition: the live connection may be blocked where plain requests work.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new connection tries at once
  useEffect(() => {
    if (!scope || !waiting) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const run = async () => {
      const done = await deliverWaiting(
        scope,
        async () => {
          const me = await api.get("/api/v1/me", { schema: MeResponse, signal: AbortSignal.timeout(15_000) });
          const now = draftScopeKey(me);
          // The page still shows the previous account. The fresh answer replaces it everywhere.
          if (now !== scope) qc.setQueryData(queryKeys.me, me);
          return now;
        },
        async (conversationId, p) => {
          const agentId = newChatAgent(conversationId);
          if (agentId) {
            const { chat } = await createAgentChat(qc, agentId, newChatBody(p));
            newChatOpened(agentId, chat.id, p);
            return;
          }
          const message = await postMessage(conversationId, pendingPost(p));
          applyMessage(qc, message);
          if (message.threadId) return;
          setReadHold(conversationId, null);
          markRead(qc, conversationId, message.seq);
        },
        (reason) => toast.error(reason),
      );
      if (!done && live) timer = setTimeout(() => void run(), RETRY_MS);
    };
    void run();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [scope, open, waiting, qc]);
  return null;
}
