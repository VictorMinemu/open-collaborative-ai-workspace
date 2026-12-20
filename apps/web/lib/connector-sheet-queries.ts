"use client";
import { ConnectorSheet, Id } from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { capabilityKeys } from "./capability-queries";
import { connectorKeys } from "./connector-queries";
import { mcpKeys } from "./mcp-queries";

export const connectorUrl = (id: string) => "/api/v1/connectors/" + encodeURIComponent(id);
export function useConnectorSheet(id: string) {
  return useQuery({
    queryKey: [...connectorKeys.list, id],
    enabled: Id.safeParse(id).success,
    queryFn: ({ signal }) => api.get(connectorUrl(id), { signal, schema: ConnectorSheet }),
    refetchInterval: 30000,
    retry: (n, e) => n < 1 && !isApiError(e, 404),
  });
}
export function useRefreshSheet() {
  const qc = useQueryClient();
  return async () => {
    for (const queryKey of [connectorKeys.list, connectorKeys.shares, capabilityKeys.all, mcpKeys.servers])
      await qc.invalidateQueries({ queryKey });
  };
}
