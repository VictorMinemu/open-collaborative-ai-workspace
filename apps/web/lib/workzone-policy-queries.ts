"use client";

import {
  type MeResponse,
  type MyPermissions,
  type UpdateWorkZonePolicyRequest,
  WorkZonePolicyView,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { ApiRequestError, api, isApiError } from "./api";
import { permissionKeys } from "./permissions";
import { queryKeys } from "./queries";

/**
 * The organization Work Zone policy (03.2-04 routes, `GET/PUT /api/v1/work-zone-policy`). The web only edits
 * what the API stores and enforces; every check (modes, models, effort, fast mode, Full access) is server-side.
 */
export const workZonePolicyKeys = { policy: ["wz", "policy"] as const };

function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

const policyQuery = {
  queryKey: workZonePolicyKeys.policy,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get("/api/v1/work-zone-policy", { schema: WorkZonePolicyView, signal }),
  retry: noRetryOn4xx,
};

export function useWorkZonePolicy(enabled: boolean) {
  return useQuery({ ...policyQuery, enabled });
}

function manager(qc: QueryClient) {
  const me = qc.getQueryState<MeResponse>(queryKeys.me);
  const permissions = qc.getQueryState<MyPermissions>(permissionKeys.mine);
  if (
    me?.status !== "success" ||
    me.isInvalidated ||
    !me.data ||
    permissions?.status !== "success" ||
    permissions.isInvalidated ||
    !permissions.data?.permissions.includes("work_zone.manage")
  )
    return null;
  return JSON.stringify([me.data.sessionId, me.data.organization.id, me.data.user.id]);
}

function forgetPolicy(qc: QueryClient) {
  void qc.cancelQueries({ queryKey: workZonePolicyKeys.policy });
  qc.removeQueries({ queryKey: workZonePolicyKeys.policy });
}

/** Observe the loss synchronously. A later grant cannot make the old request current. */
function watchManager(qc: QueryClient, owner: string, onLoss: () => void) {
  const unsubscribe = qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" && event.type !== "removed") return;
    if (manager(qc) === owner) return;
    unsubscribe();
    onLoss();
    forgetPolicy(qc);
  });
  return unsubscribe;
}

export function usePolicyManager() {
  const qc = useQueryClient();
  const read = () => manager(qc);
  const owner = useSyncExternalStore((notify) => qc.getQueryCache().subscribe(notify), read, read);
  useLayoutEffect(() => {
    if (!owner) {
      forgetPolicy(qc);
      return;
    }
    return watchManager(qc, owner, () => {});
  }, [qc, owner]);
  return owner;
}

export function updatePolicyMutation(qc: QueryClient) {
  const owner = manager(qc);
  return {
    mutationFn: async (body: UpdateWorkZonePolicyRequest) => {
      if (!owner || manager(qc) !== owner) throw new DOMException("Policy access changed", "AbortError");
      const abort = new AbortController();
      const signal = abort.signal;
      const unsubscribe = watchManager(qc, owner, () => abort.abort());
      try {
        await qc.cancelQueries({ queryKey: workZonePolicyKeys.policy });
        signal.throwIfAborted();
        const policy = await api.put("/api/v1/work-zone-policy", {
          body,
          schema: WorkZonePolicyView,
          signal,
        });
        signal.throwIfAborted();
        // A newer GET may have observed a restriction while this reply was in flight.
        const live = qc.getQueryData<WorkZonePolicyView>(workZonePolicyKeys.policy);
        if ((live?.artifactPolicyRevision ?? 0) > (policy.artifactPolicyRevision ?? 0))
          throw new ApiRequestError(409, "artifact_policy_changed", "Storage settings changed");
        void qc.cancelQueries({ queryKey: workZonePolicyKeys.policy });
        qc.setQueryData(workZonePolicyKeys.policy, policy);
        void qc.invalidateQueries({ queryKey: ["wz", "controls"] });
        return policy;
      } catch (error) {
        signal.throwIfAborted();
        if (isApiError(error, 401) || isApiError(error, 403)) {
          void qc.invalidateQueries({ queryKey: permissionKeys.mine });
          signal.throwIfAborted();
        }
        if (isApiError(error, 409) && error.code === "artifact_policy_changed") {
          await qc.cancelQueries({ queryKey: workZonePolicyKeys.policy });
          signal.throwIfAborted();
          await qc.fetchQuery({ ...policyQuery, staleTime: 0, retry: false });
          signal.throwIfAborted();
        }
        throw error;
      } finally {
        unsubscribe();
      }
    },
  };
}

export function useUpdateWorkZonePolicy() {
  const qc = useQueryClient();
  return useMutation(updatePolicyMutation(qc));
}

/**
 * 07.22-19 (D-06, D-20): the allowed Git sites, saved on their own (one `PUT` carrying only `allowedCloneHosts`), so
 * the policy form's Save never sends a stale list. Optimistic: the cached list changes at once, is put back on a
 * refusal and replaced by the API's answer, which checked every entry against the egress rules.
 */
export function cloneHostsMutation(qc: QueryClient) {
  const key = workZonePolicyKeys.policy;
  const owner = manager(qc);
  type Edit = { previous: WorkZonePolicyView; optimistic: WorkZonePolicyView | undefined };
  // Restore or confirm only our own optimistic view. A newer policy, including a
  // restriction from another administrator, must never be replaced by an old reply.
  function finish(edit: Edit | undefined, policy: WorkZonePolicyView | undefined) {
    if (policy && edit?.optimistic && owner === manager(qc) && qc.getQueryData(key) === edit.optimistic)
      qc.setQueryData(key, policy);
  }
  return {
    mutationFn: async (hosts: string[]) => {
      const view = qc.getQueryCache().find({ queryKey: key, exact: true });
      if (!view?.state.data || owner !== manager(qc))
        throw new DOMException("Policy access changed", "AbortError");
      const abort = new AbortController();
      const stop = qc.getQueryCache().subscribe((event) => {
        if ((event.type === "removed" && event.query === view) || owner !== manager(qc)) abort.abort();
      });
      try {
        const policy = await api.put("/api/v1/work-zone-policy", {
          body: { allowedCloneHosts: hosts } satisfies UpdateWorkZonePolicyRequest,
          schema: WorkZonePolicyView,
          signal: abort.signal,
        });
        abort.signal.throwIfAborted();
        return policy;
      } finally {
        stop();
      }
    },
    onMutate: async (hosts: string[]): Promise<Edit> => {
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<WorkZonePolicyView>(key);
      if (!previous || owner !== manager(qc)) throw new DOMException("Policy access changed", "AbortError");
      const optimistic = qc.setQueryData<WorkZonePolicyView>(key, { ...previous, allowedCloneHosts: hosts });
      return { previous, optimistic };
    },
    onError: (_err: unknown, _hosts: string[], edit: Edit | undefined) => finish(edit, edit?.previous),
    onSuccess: (policy: WorkZonePolicyView, _hosts: string[], edit: Edit) => finish(edit, policy),
  };
}

export function useSaveCloneHosts() {
  const qc = useQueryClient();
  return useMutation(cloneHostsMutation(qc));
}
