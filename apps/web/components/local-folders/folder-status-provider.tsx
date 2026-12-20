"use client";

import { type Device, EventTypes, type FolderSessionStatus as Status, topic } from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo } from "react";
import { isApiError } from "@/lib/api";
import { useMe } from "@/lib/queries";
import { useRealtimeStatus, useTopic } from "@/lib/realtime";
import { useDevices } from "@/lib/workzone-queries";
import { getSnapshots, mergeStatuses, snapshotKey, sourceHeld } from "./snapshot-api";

interface FolderIndex {
  sessions: Status[];
  bySession: Map<string, Status>;
  devices: Map<string, Device>;
  refresh: () => Promise<unknown>;
  refreshing: boolean;
  ready: boolean;
  ownerId?: string;
  organizationId?: string;
}
const empty: FolderIndex = {
  sessions: [],
  bySession: new Map(),
  devices: new Map(),
  refresh: async () => {},
  refreshing: false,
  ready: false,
};
const Context = createContext(empty);
export function useFolderStatus() {
  return useContext(Context);
}

/** An ordinary peer sees no local rows. Refresh the viewer's own projection
 * on invalidation instead of accepting state or names from a session stream. */
function OwnerStatus({
  children,
  ownerId,
  organizationId,
}: {
  children: ReactNode;
  ownerId: string;
  organizationId: string;
}) {
  const qc = useQueryClient(),
    realtime = useRealtimeStatus();
  const queryKey = useMemo(() => snapshotKey(organizationId, ownerId), [organizationId, ownerId]);
  const devices = useDevices();
  const result = useQuery({
    queryKey,
    queryFn: ({ signal }) => getSnapshots(signal),
    structuralSharing: mergeStatuses,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: (q) =>
      q.state.data?.some(sourceHeld)
        ? 10_000
        : q.state.data?.some((row) => row.disposition === "pending")
          ? 60_000
          : false,
  });
  const reload = () => void qc.invalidateQueries({ queryKey });
  useTopic(
    topic("user", ownerId),
    (frame) => {
      if (frame.type === EventTypes.localFolderUpdated) reload();
    },
    undefined,
    reload,
    { onRevoked: () => qc.setQueryData(queryKey, []) },
  );
  useEffect(() => {
    if (realtime === "open") void qc.invalidateQueries({ queryKey });
  }, [realtime, qc, queryKey]);
  const { refetch, isFetching, isError } = result;
  const data = [401, 403, 404].some((code) => isApiError(result.error, code)) ? undefined : result.data;
  const value = useMemo(() => {
    const sessions = data ?? [];
    const bySession = new Map<string, Status>();
    for (const row of sessions) if (row.sessionId) bySession.set(row.sessionId, row);
    return {
      organizationId,
      ownerId,
      sessions,
      bySession,
      refresh: refetch,
      refreshing: isFetching,
      ready: !!data && !isError,
      devices: new Map((devices.data ?? []).map((d) => [d.id, d])),
    };
  }, [data, refetch, isFetching, isError, devices.data, ownerId, organizationId]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export function FolderStatusProvider({ children }: { children: ReactNode }) {
  const { data: me } = useMe({ enabled: false });
  const parent = useFolderStatus();
  if (!me || (parent.ownerId === me.user.id && parent.organizationId === me.organization.id)) return children;
  return (
    <OwnerStatus
      key={me.organization.id + "." + me.user.id}
      organizationId={me.organization.id}
      ownerId={me.user.id}
    >
      {children}
    </OwnerStatus>
  );
}

export function useSessionFolderLabel(id: string) {
  const row = useFolderStatus().bySession.get(id);
  if (!row) return null;
  if (row.phase !== "released" || !row.releasedAt) return "In use on server";
  if (row.disposition === "pending" && row.expiresAt && Date.parse(row.expiresAt) > Date.now())
    return "Changes ready";
  return null;
}
