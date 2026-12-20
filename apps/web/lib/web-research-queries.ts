"use client";

import {
  WebEvalLatest,
  WebEvalStartResponse,
  WebResearchSettingsPatch,
  WebResearchSettingsView,
} from "@ocw/contracts";
import {
  type QueryClient,
  queryOptions,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api, isApiError } from "./api";

const base = "/api/v1/web-research";
export const webResearchKeys = {
  settings: ["web-research", "settings"] as const,
  update: ["web-research", "update"] as const,
  latest: ["web-research", "eval", "latest"] as const,
};

function retry(failures: number, error: unknown) {
  return failures < 1 && !(isApiError(error) && error.status >= 400 && error.status < 500);
}

export function webResearchSettingsQuery() {
  return queryOptions({
    queryKey: webResearchKeys.settings,
    queryFn: ({ signal }) => api.get(`${base}/settings`, { signal, schema: WebResearchSettingsView }),
    refetchInterval: 60_000,
    refetchOnWindowFocus: "always",
    retry,
  });
}

export function useWebResearchSettings(enabled: boolean) {
  return useQuery({ ...webResearchSettingsQuery(), enabled });
}

/** A click carries the version the person actually saw. Only a saved view may move the controls. */
export function patchWebResearchMutation(client: QueryClient) {
  const settings = { queryKey: webResearchKeys.settings };
  return {
    mutationKey: webResearchKeys.update,
    mutationFn: async (patch: WebResearchSettingsPatch) => {
      const answer = await api.patch<unknown>(`${base}/settings`, {
        body: WebResearchSettingsPatch.parse(patch),
      });
      // A server may acknowledge a PATCH with no view. Never merge its untyped response into the settings.
      const saved = WebResearchSettingsView.safeParse(answer);
      return saved.success ? saved.data : null;
    },
    onSuccess: async (next: WebResearchSettingsView | null) => {
      if (!next) return client.invalidateQueries(settings);
      await client.cancelQueries(settings);
      client.setQueryData<WebResearchSettingsView>(webResearchKeys.settings, (current) =>
        current && current.version < next.version ? next : current,
      );
    },
    onError: async (error: unknown) => {
      if (isApiError(error, 409) || isApiError(error, 403)) await client.invalidateQueries(settings);
    },
  };
}

export function usePatchWebResearchSettings() {
  const client = useQueryClient();
  const update = useMutation(patchWebResearchMutation(client));
  const rows = useMutationState({
    filters: { mutationKey: webResearchKeys.update, status: "pending" },
    select: (m) => {
      const parsed = WebResearchSettingsPatch.safeParse(m.state.variables);
      if (!parsed.success) return [];
      const { providers, firstEngine, researchLimits } = parsed.data;
      return [
        ...Object.keys(providers ?? {}),
        ...(firstEngine ? ["firstEngine"] : []),
        ...(researchLimits ? ["researchLimits"] : []),
      ];
    },
  });
  return { update, pending: new Set(rows.flat()) };
}

export function spanishCheckQuery() {
  return {
    queryKey: webResearchKeys.latest,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.get(`${base}/eval/latest`, { signal, schema: WebEvalLatest }),
    refetchInterval: (query: { state: { data?: WebEvalLatest; error?: unknown } }) =>
      query.state.data?.state === "running" && !isApiError(query.state.error, 403) ? 2000 : (false as const),
    retry,
  };
}

export function useSpanishCheck() {
  return useQuery(spanishCheckQuery());
}

export function startSpanishCheckMutation(client: QueryClient) {
  const reload = () => client.invalidateQueries({ queryKey: webResearchKeys.latest });
  return {
    mutationFn: () => api.post(`${base}/eval`, { schema: WebEvalStartResponse }),
    onSuccess: reload,
    onError: async (error: unknown) => {
      if (isApiError(error, 409)) await reload();
      if (isApiError(error, 403)) await client.invalidateQueries({ queryKey: webResearchKeys.settings });
    },
  };
}

export function useStartSpanishCheck() {
  return useMutation(startSpanishCheckMutation(useQueryClient()));
}
