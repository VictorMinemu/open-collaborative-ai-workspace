"use client";

import { type BotChatSettings, BotChatSettingsView } from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "./api";

export const botSettingsKey = (conversationId: string) => ["bot-settings", conversationId] as const;
const path = (id: string) => `/api/v1/conversations/${id}/bot-settings`;

export function useBotChatSettings(id: string, enabled: boolean) {
  const q = useQuery({
    queryKey: botSettingsKey(id),
    enabled,
    retry: false,
    queryFn: ({ signal }) => api.get(path(id), { schema: BotChatSettingsView, signal }),
  });
  return enabled ? q.data : undefined;
}

export function settingsPending(atSave: string | null, running: string | null) {
  return !!atSave && atSave === running;
}
export function useUpdateBotChatSettings(id: string, running: string | null) {
  const qc = useQueryClient();
  const [pendingTurn, setPendingTurn] = useState<string | null>(null);
  const key = botSettingsKey(id);
  const change = useMutation({
    mutationFn: (body: BotChatSettings) => api.put(path(id), { body, schema: BotChatSettingsView }),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: key });
      return running;
    },
    onSuccess: (view, _body, turn) => {
      qc.setQueryData(key, view);
      setPendingTurn(turn ?? null);
    },
    onError: (error) => {
      toast.error(errorMessage(error));
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  return { save: change.mutate, saving: change.isPending, pending: settingsPending(pendingTurn, running) };
}
