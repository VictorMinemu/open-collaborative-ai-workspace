"use client";

import {
  BOT_QUEUE_MAX,
  BotChatQueueChangedEvent,
  type BotQueueItem,
  BotQueueView,
  BotSteerRefusal,
  EventTypes,
  type Message,
  topic,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, errorMessage, isApiError } from "./api";
import { botSettingsKey } from "./bot-settings-queries";
import {
  botChatDisplayOrder,
  botQueueActions,
  CONTEXT_WAITS,
  liveQueueState,
  queueRefusalText,
  silentBotSteerFailure,
  skipSteerConfirm,
} from "./bot-steer";
import { chatKeys } from "./chat-queries";
import { useTopic } from "./realtime";

export const botQueueKey = (id: string) => ["bot-queue", id] as const;
const base = (id: string) => `/api/v1/conversations/${id}/bot-queue`;
export function refreshQueue(qc: QueryClient, id: string) {
  void qc.invalidateQueries({ queryKey: botQueueKey(id) });
  // The message page contains the viewer's display positions, context references and model lines.
  void qc.invalidateQueries({ queryKey: chatKeys.messages(id) });
}
export function applyQueueFrame(qc: QueryClient, id: string, frame: TopicFrame) {
  if (frame.op !== "ev" || frame.type !== EventTypes.botChatQueueChanged) return false;
  const event = BotChatQueueChangedEvent.safeParse(frame.data);
  if (!event.success || event.data.conversationId !== id) return false;
  refreshQueue(qc, id);
  // The next turn may have a different policy or a newly available cost average.
  void qc.invalidateQueries({ queryKey: botSettingsKey(id) });
  return true;
}
export function resolveQueueItems(messages: readonly Message[], items: readonly BotQueueItem[]) {
  const byMessage = new Map(items.map((q) => [q.messageId, q]));
  return botChatDisplayOrder(
    messages.map((m) => {
      const item = byMessage.get(m.id);
      if (!item) return m;
      const { state, position, hasContext } = item;
      return { ...m, botQueue: { state, position, hasContext } };
    }),
  );
}

export function useBotQueue(id: string, userId: string, enabled: boolean, typing: boolean) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: botQueueKey(id),
    queryFn: ({ signal }) => api.get(base(id), { schema: BotQueueView, signal }),
    enabled,
    retry: false,
    // Active cells can disconnect or lose the ability to join. Keep the fallback accurate if that happens.
    refetchInterval: (query) => (query.state.data?.running ? 15_000 : false),
  });
  useTopic(
    enabled && userId ? topic("user", userId) : null,
    (frame) => {
      applyQueueFrame(qc, id, frame);
    },
    undefined,
    () => refreshQueue(qc, id),
  );
  const view = enabled ? q.data : undefined;
  const waiting = view?.items.filter((i) => liveQueueState(i.state)) ?? [];
  const count = waiting.length;
  const { running, mode, canSteer, shortcut } = botQueueActions(view, count, typing);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [note, setNote] = useState("");
  const previous = useRef(view);
  useEffect(() => {
    const before = previous.current;
    previous.current = view;
    if (!view) return;
    if (
      before?.items.some(
        (i) =>
          i.state === "steering" &&
          view.items.some((j) => j.messageId === i.messageId && j.state === "queued"),
      )
    )
      setNote("Your message runs next.");
    if (count < BOT_QUEUE_MAX) setFull(false);
  }, [view, count]);
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(""), 6000);
    return () => window.clearTimeout(timer);
  }, [note]);
  const act = useCallback(
    async (messageId: string, action: "remove" | "run-next" | "steer") => {
      try {
        const path = `${base(id)}/${messageId}/${action}`;
        if (action === "steer") await api.post(path);
        else {
          const next = await api.post(path, { schema: BotQueueView });
          qc.setQueryData(botQueueKey(id), next);
          if (action === "remove") toast.success("Removed from the queue.");
        }
      } catch (error) {
        const code = isApiError(error) ? BotSteerRefusal.safeParse(error.code).data : undefined;
        if (!code) toast.error(errorMessage(error));
        else if (!silentBotSteerFailure(code)) toast.error(queueRefusalText(action, code));
      } finally {
        refreshQueue(qc, id);
      }
    },
    [id, qc],
  );
  const [retrying, setRetrying] = useState(false);
  const lostEventId = view?.lostTurn?.eventId;
  const retryLost = useCallback(async () => {
    if (!lostEventId) return;
    setRetrying(true);
    try {
      const next = await api.post(`/api/v1/agent-turns/${lostEventId}/retry`, { schema: BotQueueView });
      qc.setQueryData(botQueueKey(id), next);
    } catch (error) {
      toast.error(errorMessage(error));
      refreshQueue(qc, id);
    } finally {
      setRetrying(false);
    }
  }, [id, lostEventId, qc]);
  const afterPost = useCallback(
    (messageId: string, action: typeof shortcut, hasContext: boolean) => {
      if (!enabled) return;
      refreshQueue(qc, id);
      setFull(false);
      if (!action) return;
      if (hasContext) {
        setNote(CONTEXT_WAITS);
        return;
      }
      if (action === "run_next") {
        void act(messageId, "run-next");
        return;
      }
      if (skipSteerConfirm()) void act(messageId, "steer");
      else setConfirm(messageId);
    },
    [enabled, act, id, qc],
  );
  return {
    mode,
    shortcut,
    canSteer,
    view,
    count,
    running,
    first: waiting[0]?.messageId,
    confirm,
    setConfirm,
    full,
    setFull,
    note,
    act,
    afterPost,
    retrying,
    retryLost,
  } as const;
}
export type BotQueueController = ReturnType<typeof useBotQueue>;
