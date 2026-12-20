"use client";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { useMe } from "./queries";

/** The epoch lives only in a renderer. Nothing here survives a logout, is
 * serialized as a file, or supplies authority for a later request. */
type Scope = { generation: number; leases: Set<AbortController>; listeners: Set<() => void> };
const scopes = new WeakMap<QueryClient, Scope>();
function state(qc: QueryClient) {
  let value = scopes.get(qc);
  if (!value) {
    value = { generation: 0, leases: new Set(), listeners: new Set() };
    scopes.set(qc, value);
  }
  return value;
}
export const shareEpoch = (qc: QueryClient) => state(qc).generation;
export function readLease(qc: QueryClient) {
  const value = state(qc),
    controller = new AbortController();
  value.leases.add(controller);
  return {
    signal: controller.signal,
    release: () => {
      value.leases.delete(controller);
      controller.abort();
    },
  };
}

function holdsSharedData(key: readonly unknown[]) {
  return (
    (key[0] === "files" && key[1] === "shared") ||
    (key[0] === "search" && (key[1] === "overview" || (key[1] === "kind" && key[2] === "files")))
  );
}
export function purgeSharedViews(qc: QueryClient) {
  const value = state(qc);
  value.generation++;
  const controllers = [...value.leases];
  value.leases.clear();
  for (const controller of controllers) controller.abort();
  // removeQueries cancels the old fetch. Active screens subscribe to the new generation
  // and cannot reuse a prior observer's placeholder or decoded content.
  qc.removeQueries({ predicate: (q) => holdsSharedData(q.queryKey) });
  for (const listener of [...value.listeners]) listener();
}

/** Partition cached data by every part of the live reader identity. */
export function shareScopeKey(organizationId: string, userId: string, sessionId: string, generation: number) {
  return JSON.stringify([organizationId, userId, sessionId, generation]);
}

export function useLiveReader() {
  const who = useMe({ enabled: false });
  const reader = who.isError ? undefined : who.data;
  return reader?.organization?.id && reader.user?.id && reader.sessionId ? reader : null;
}

export function useShareScope({ trackShares = true } = {}) {
  const qc = useQueryClient();
  const reader = useLiveReader();
  const generation = useSyncExternalStore(
    (listener) => {
      const { listeners } = state(qc);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => (trackShares ? shareEpoch(qc) : 0),
    () => 0,
  );
  return reader ? shareScopeKey(reader.organization.id, reader.user.id, reader.sessionId, generation) : null;
}
