"use client";

import {
  type AgentTurnStoppedEvent,
  type AgentTypingEvent,
  EphemeralTypes,
  EventTypes,
  type MessageCreatedEvent,
  type MessageDeletedEvent,
  type MessageUpdatedEvent,
  type PinUpdatedEvent,
  type ReactionUpdatedEvent,
  type TurnActivityEvent,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { useLiveActivity } from "@/components/browser/bot-activity";
import { capabilityKeys } from "@/lib/capability-queries";
import {
  applyMessage,
  applyMessageDeleted,
  applyMessageUpdate,
  applyPinUpdate,
  applyReactionUpdate,
  applyTurnActivity,
  bumpDmLatest,
  chatKeys,
  finishTurnActivity,
  invalidateQuotes,
  markDmRead,
  useMessages,
} from "@/lib/chat-queries";
import { useTopic } from "@/lib/realtime";
import { agentTyper, useTypers } from "./typing";

/**
 * The realtime side of a private chat (Phase 35 D-02, POS-02): extracted from `DirectChatBody` so the chat and the
 * onboarding stage receive the same frames through one path, never a fork. It owns the messages snapshot and its
 * `conv:` stream (resync, revoke), who is typing, the bot's live activity rows and the read cursor's bump on a new
 * message at the live end.
 *
 * `detached` is a ref because the permalink window that decides it needs the messages this hook returns: the surface
 * sets it on the render after the call, and every frame reads the current value.
 */
export interface DirectChatLiveOptions {
  conversationId: string;
  /** The bot of a private bot chat: its replies refresh the page, its usage and what it remembers. */
  agentId?: string | null | undefined;
  meId: string;
  /** Reading old history (a detached window) never reads the live end (CHAT-09). */
  detached?: { readonly current: boolean } | undefined;
  /** Moves the read cursor (default: the sidebar row's `markDmRead`). */
  markRead?: ((seq: number) => void) | undefined;
  /** A `context_compacted` divider arrived (the body's `/compact` tracking). */
  onCompactDivider?: ((conversationId: string) => void) | undefined;
  /** The stream was revoked (access lost): refresh what lists this conversation. */
  onLost?: (() => void) | undefined;
}

export function useDirectChatLive({
  conversationId,
  agentId,
  meId,
  detached,
  markRead,
  onCompactDivider,
  onLost,
}: DirectChatLiveOptions) {
  const qc = useQueryClient();
  const [lost, setLost] = useState(false);
  const messages = useMessages(conversationId, !lost);
  const { typers, touch, clear, stopTurn } = useTypers();
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;
  const markReadNow = useCallback(
    (seq: number) => (markReadRef.current ? markReadRef.current(seq) : markDmRead(qc, conversationId, seq)),
    [qc, conversationId],
  );
  // 07.8-20: what the bot is doing in its sandbox or browser right now (the live label under the last message).
  const live = useLiveActivity(conversationId, null, messages.data?.messages ?? []);

  const onFrame = (frame: TopicFrame) => {
    if (frame.op === "eph") {
      // 07.8-20 (R2): a bot turn's sandbox and browser activity while it runs (readers of this conversation only).
      if (frame.type === EphemeralTypes.turnActivity) {
        applyTurnActivity(qc, frame.data as TurnActivityEvent);
        return;
      }
      if (frame.type === EphemeralTypes.agentTyping) {
        // Private chats are flat: the typer is at the conversation level whatever the frame says.
        touch({ ...agentTyper(frame.data as AgentTypingEvent), threadRootId: null });
        return;
      }
      // 07.23 D-09: a stopped turn's typing and live activity go at once, for every reader.
      if (frame.type === EphemeralTypes.agentTurnStopped) {
        const d = frame.data as AgentTurnStoppedEvent;
        stopTurn(d.eventId);
        finishTurnActivity(qc, conversationId, d.eventId);
      }
      return;
    }
    if (frame.type === EventTypes.messageUpdated) {
      applyMessageUpdate(qc, (frame.data as MessageUpdatedEvent).message);
      return;
    }
    if (frame.type === EventTypes.messageDeleted) {
      applyMessageDeleted(qc, frame.data as MessageDeletedEvent);
      return;
    }
    if (frame.type === EventTypes.pinUpdated) {
      applyPinUpdate(qc, frame.data as PinUpdatedEvent);
      return;
    }
    if (frame.type === EventTypes.reactionUpdated) {
      applyReactionUpdate(qc, frame.data as ReactionUpdatedEvent, meId);
      return;
    }
    if (frame.type !== EventTypes.messageCreated) return;
    const { message } = frame.data as MessageCreatedEvent;
    applyMessage(qc, message);
    if (message.systemEvent === "context_compacted") onCompactDivider?.(message.conversationId);
    if (message.authorKind !== "system") clear(message.authorKind, message.authorId);
    if (message.authorKind === "agent" && agentId && message.authorId === agentId) {
      // The event is shared. Only a fresh, per-reader page can decorate a reply with the turn's chosen model.
      void qc.invalidateQueries({ queryKey: chatKeys.messages(conversationId) });
      // A bot reply is one more turn today (the usage chip), and may come after the bot saved a note.
      void qc.invalidateQueries({ queryKey: capabilityKeys.bot(agentId) });
      void qc.invalidateQueries({ queryKey: capabilityKeys.memories(agentId) });
    }
    if (!message.threadId) {
      bumpDmLatest(qc, conversationId, message.seq, message.createdAt, message.body);
      // Reading old history (a detached window) never reads the live end (CHAT-09).
      if (!detached?.current && document.visibilityState === "visible") markReadNow(message.seq);
    }
  };
  useTopic(
    messages.data && !lost ? `conv:${conversationId}` : null,
    onFrame,
    messages.data?.lastSeq,
    () => {
      invalidateQuotes(qc, conversationId);
      void qc.invalidateQueries({ queryKey: chatKeys.messages(conversationId) });
    },
    {
      onRevoked: () => {
        invalidateQuotes(qc, conversationId, undefined, true);
        setLost(true);
        void qc.invalidateQueries({ queryKey: chatKeys.dms });
        qc.removeQueries({ queryKey: chatKeys.messages(conversationId) });
        onLost?.();
      },
    },
  );

  return { messages, lost, typers, touch, clear, stopTurn, live, markReadNow };
}
