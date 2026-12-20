"use client";
import { EventTypes, type KeyUseDecision, KeyUses, Ok, topic } from "@ocw/contracts";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { privateRequest } from "./private-actions";
import { useMe } from "./queries";
import { useTopic } from "./realtime";

export const keyUseKeys = (tenant: string, person: string, session: string) =>
  ["keychain", "uses", tenant, person, session] as const;
const path = "/api/v1/keychain/uses";
export function useKeyUses() {
  const { data } = useMe({ enabled: false });
  const id = data?.user.id ?? "";
  const key = keyUseKeys(data?.organization.id ?? "", id, data?.sessionId ?? "");
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: key });
  useTopic(id ? topic("user", id) : null, (frame) => {
    if (frame.op === "ev" && frame.type === EventTypes.keyUseUpdated) void refresh();
  });
  const query = useInfiniteQuery({
    queryKey: key,
    enabled: !!data,
    gcTime: 0,
    retry: false,
    staleTime: 0,
    refetchOnReconnect: "always",
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      privateRequest(`${path}${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`, KeyUses, {
        method: "GET",
        signal,
      }),
    getNextPageParam: (last) => last.nextCursor,
  });
  return { query, refresh, identity: key.join("/") };
}
export async function submitUse(
  id: string,
  decision: KeyUseDecision | "revoke",
  refresh: () => Promise<unknown>,
  proof?: string,
  signal?: AbortSignal,
) {
  try {
    const revoke = decision === "revoke";
    await privateRequest(revoke ? `${path}/grants/${id}/revoke` : `${path}/${id}/decision`, Ok, {
      body: revoke ? {} : decision,
      ...(proof ? { proof } : {}),
      signal,
    });
  } finally {
    await refresh();
  }
}
