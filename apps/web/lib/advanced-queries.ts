"use client";
import { AdvancedKeySaveResponse, AdvancedStatusView } from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { api, isApiError } from "./api";
import { inboxKeys } from "./approval-cache";
import { type ConnectHost, refreshConnectCard } from "./connect-queries";

const base = "/api/v1/connectors/advanced";
export const advancedStatusKey = ["connectors", "advanced"] as const;
/** The admin section's anchor on Settings › MCP servers (company-wide advanced connections setup). */
export const ADVANCED_SETTINGS_HREF = "/settings/mcp-servers#advanced" as const;

export function useAdvancedStatus() {
  return useQuery({
    queryKey: advancedStatusKey,
    queryFn: ({ signal }) => api.get(base, { schema: AdvancedStatusView, signal }),
    retry: false,
  });
}

export function useCancelAdvancedWaiter(host: ConnectHost, waiterId: string, requestId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.post(`${base}/waiters/${encodeURIComponent(waiterId)}/cancel`, { body: { requestId } }),
    onSettled: () => refreshConnectCard(qc, host),
  });
}

// Take the value once. Neither mutation variables nor error details can retain a submitted key.
export function useSaveAdvancedKey(host?: ConnectHost) {
  const qc = useQueryClient();
  const slot = useRef<string | null>(null);
  const mutation = useMutation({
    gcTime: 0,
    retry: false,
    networkMode: "always",
    mutationFn: async () => {
      const value = slot.current;
      slot.current = null;
      if (!value) throw new Error("empty_key");
      try {
        await api.put(`${base}/key`, { body: { value }, schema: AdvancedKeySaveResponse });
      } catch (error) {
        throw new Error(isApiError(error, 422) ? "key_rejected" : "save_failed");
      }
    },
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: advancedStatusKey }),
        qc.invalidateQueries({ queryKey: inboxKeys.all }),
        host ? refreshConnectCard(qc, host) : undefined,
      ]),
  });
  return {
    submit: (value: string) => {
      if (!value || slot.current || mutation.isPending) return;
      slot.current = value;
      mutation.mutate();
    },
    isPending: mutation.isPending,
    isSuccess: mutation.isSuccess,
    reset: mutation.reset,
    error: mutation.error,
  };
}
export function useTurnOffAdvanced() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.del(base),
    onSuccess: () => qc.invalidateQueries({ queryKey: advancedStatusKey }),
  });
}
