"use client";
import { GrowthHistory, GrowthRunDetail, GrowthSettingsUpdate, MemoryGrowthSettings } from "@ocw/contracts";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";

export const growthKey = (org: string, owner: string, scope: string, agent: string) =>
  ["memory-growth", org, owner, scope, agent] as const;
export type GrowthKey = ReturnType<typeof growthKey>;
export const growthPath = (key: GrowthKey) => `/api/v1/me/agents/${encodeURIComponent(key[4])}/memory-review`;
export type GrowthUpdate = GrowthSettingsUpdate | { clear: true; expectedVersion: number };

export const historyKey = (key: GrowthKey, id?: string) =>
  id ? ([...key, "run", id] as const) : ([...key, "history"] as const);

const current = {
  retry: false,
  gcTime: 0,
  staleTime: 0,
  refetchOnMount: "always",
  refetchOnWindowFocus: "always",
} as const;
export function useGrowthHistory(key: GrowthKey) {
  return useInfiniteQuery({
    ...current,
    queryKey: historyKey(key),
    enabled: key.every(Boolean),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.get(`${growthPath(key)}/runs${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`, {
        schema: GrowthHistory,
        signal,
      }),
    getNextPageParam: (last) => last.cursor,
    refetchInterval: (query) =>
      query.state.data?.pages[0]?.runs.some((r) => r.state === "running" || r.state === "queued")
        ? 5000
        : false,
  });
}

export function useGrowthRun(key: GrowthKey, id: string) {
  return useQuery({
    ...current,
    queryKey: historyKey(key, id),
    enabled: !!id && key.every(Boolean),
    queryFn: ({ signal }) =>
      api.get(`${growthPath(key)}/runs/${encodeURIComponent(id)}`, { schema: GrowthRunDetail, signal }),
    refetchInterval: (query) => {
      const run = query.state.data;
      return run?.state === "running" || run?.state === "queued" ? 5000 : false;
    },
  });
}

export function useGrowthSettings(key: GrowthKey) {
  const cache = useQueryClient();
  const path = growthPath(key);
  const query = useQuery<MemoryGrowthSettings>({
    queryKey: key,
    enabled: key.every(Boolean),
    gcTime: 0,
    retry: false,
    refetchInterval: (q) => (q.state.data?.latest?.state === "running" ? 5000 : false),
    queryFn: ({ signal }) => api.get(path, { schema: MemoryGrowthSettings, signal }),
  });
  const save = useMutation({
    mutationFn: (body: GrowthUpdate) =>
      "clear" in body
        ? api.del(`${path}?expectedVersion=${body.expectedVersion}`, { schema: MemoryGrowthSettings })
        : api.patch(path, { body: GrowthSettingsUpdate.parse(body), schema: MemoryGrowthSettings }),
    onSuccess: async (settings) => {
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, settings);
      void cache.resetQueries({ queryKey: [...key, "run"] });
      void cache.invalidateQueries({ queryKey: [...key, "history"] });
      void cache.invalidateQueries({ queryKey: ["approvals"] });
    },
  });
  return { query, save };
}
