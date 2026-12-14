"use client";
import { SearchReindexResponse, SearchSettingsView } from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";

export const searchSettingsKey = ["search-settings"] as const;

export function searchSettingsQuery() {
  return {
    queryKey: searchSettingsKey,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.get("/api/v1/search/settings", { schema: SearchSettingsView, signal }),
    refetchInterval: ({
      state,
    }: {
      state: { data?: SearchSettingsView; error?: unknown };
    }): number | false => {
      if (isApiError(state.error, 403)) return false;
      if (state.data?.meaning.state === "not_set_up") return 30_000;
      const backfill = state.data?.backfill;
      return backfill && backfill.done < backfill.total ? 2_000 : 30_000;
    },
    retry: (attempt: number, error: unknown) =>
      attempt < 1 && !(isApiError(error) && error.status >= 400 && error.status < 500),
  };
}

export function useSearchSettings(enabled: boolean) {
  return useQuery({ ...searchSettingsQuery(), enabled });
}

/** A 202 starts the job. Only the following settings read tells us how much has been indexed. */
export function reindexMutation(client: QueryClient) {
  const refresh = () => client.invalidateQueries({ queryKey: searchSettingsKey });
  return {
    mutationFn: () => api.post("/api/v1/search/reindex", { body: {}, schema: SearchReindexResponse }),
    onSuccess: refresh,
    onError: async (error: unknown) => {
      if (isApiError(error, 409) || isApiError(error, 422) || isApiError(error, 403)) await refresh();
    },
  };
}

export function useReindex() {
  return useMutation(reindexMutation(useQueryClient()));
}
