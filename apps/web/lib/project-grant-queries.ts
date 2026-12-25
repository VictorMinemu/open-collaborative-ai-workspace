"use client";

import {
  type DeviceGrantPrincipalKind,
  Ok,
  type PermissionMode,
  ProjectGrant,
  ProjectGrantList,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { wpKeys } from "./work-project-queries";
import { wzKeys } from "./workzone-queries";

/** Sharing one folder of the viewer's own device (ADR-0127): who may work in it, each up to a permission mode. */

const grantsKey = (projectId: string) => ["wz", "folder-grants", projectId] as const;

export function useFolderGrants(projectId: string) {
  return useQuery({
    queryKey: grantsKey(projectId),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/projects/${projectId}/grants`, { schema: ProjectGrantList, signal }),
    select: (d) => d.grants,
  });
}

/** Returns the reload of this folder's list, so a pending change ends on what the API now says. */
function useInvalidate(projectId: string) {
  const qc = useQueryClient();
  return () => {
    for (const queryKey of [wpKeys.index, wzKeys.projects, wzKeys.devices])
      void qc.invalidateQueries({ queryKey });
    return qc.invalidateQueries({ queryKey: grantsKey(projectId) });
  };
}

export function usePutFolderGrant(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({
    mutationFn: ({
      kind,
      principalId,
      maxMode,
    }: {
      kind: DeviceGrantPrincipalKind;
      principalId: string;
      maxMode: PermissionMode;
    }) =>
      api.put(`/api/v1/projects/${projectId}/grants/${kind}/${principalId}`, {
        body: { maxMode },
        schema: ProjectGrant,
      }),
    onSettled: invalidate,
  });
}

export function useDeleteFolderGrant(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({
    mutationFn: ({ kind, principalId }: { kind: DeviceGrantPrincipalKind; principalId: string }) =>
      api.del(`/api/v1/projects/${projectId}/grants/${kind}/${principalId}`, { schema: Ok }),
    onSettled: invalidate,
  });
}
