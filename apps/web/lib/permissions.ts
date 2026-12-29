"use client";

import { EventTypes, MyPermissionsReply, type Permission, topic } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { type QueryClient, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { api, isApiError } from "./api";
import { queryKeys, useMe } from "./queries";
import { onReviewAccessFrame, resetReviewSummaries, useTopic } from "./realtime";
import { oncePerClient, refreshAfterReplay } from "./replay-refresh";

/**
 * The caller's organization-scope permissions, decided by the API resolver (GET /api/v1/me/permissions).
 * UI gating is cosmetic: the API re-decides every action. The browser never re-implements policy.
 */
export const permissionKeys = { mine: ["permissions"] as const };

function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** One query for every reader of the caller's permissions. */
export const permissionsQuery = queryOptions({
  queryKey: permissionKeys.mine,
  queryFn: ({ signal }) => api.get("/api/v1/me/permissions", { schema: MyPermissionsReply, signal }),
  retry: noRetryOn4xx,
  staleTime: 60_000,
});

// Realtime dispatches each parsed frame to every mounted reader. Only the
// first reader replaces the request. A subsequent frame is a new decision.
const firstPermissionDelivery = oncePerClient();
const resyncing = new WeakSet<QueryClient>();

function refresh(qc: QueryClient, queryKey: typeof permissionKeys.mine | typeof queryKeys.me) {
  refreshAfterReplay(qc, { queryKey, exact: true });
}

export function onPermissionFrame(qc: QueryClient, userId: string | null, frame: TopicFrame) {
  if (frame.op !== "ev") return;
  onReviewAccessFrame(qc, frame);
  const data = frame.data as { userId?: string } | null;
  const own = frame.type === EventTypes.memberUpdated && userId !== null && data?.userId === userId;
  if (!own && frame.type !== EventTypes.unitsUpdated && frame.type !== EventTypes.permissionRulesUpdated)
    return;
  if (!firstPermissionDelivery(qc, frame)) return;
  refresh(qc, permissionKeys.mine);
  if (own) refresh(qc, queryKeys.me);
}

export function resyncPermissions(qc: QueryClient) {
  if (resyncing.has(qc)) return;
  resyncing.add(qc);
  queueMicrotask(() => resyncing.delete(qc));
  resetReviewSummaries(qc);
  refresh(qc, permissionKeys.mine);
  refresh(qc, queryKeys.me);
}

export function usePermissions() {
  const qc = useQueryClient();
  const me = useMe({ enabled: false });
  const orgId = me.data?.organization.id ?? null;
  const userId = me.data?.user.id ?? null;

  useTopic(
    orgId ? topic("org", orgId) : null,
    (frame) => onPermissionFrame(qc, userId, frame),
    undefined,
    () => resyncPermissions(qc),
    { onRevoked: () => resyncPermissions(qc) },
  );

  return useQuery({ ...permissionsQuery, enabled: me.data !== undefined });
}

/** `(p) => boolean`; false while loading, so a forbidden entry never flashes. */
export function usePermissionCheck(): (permission: Permission) => boolean {
  const { data } = usePermissions();
  return useCallback((permission: Permission) => data?.permissions.includes(permission) ?? false, [data]);
}

export function useCan(permission: Permission): boolean {
  return usePermissionCheck()(permission);
}
