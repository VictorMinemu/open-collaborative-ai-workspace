"use client";

import { Ok } from "@ocw/contracts";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { forgetDeviceFolders } from "./work-project-creation-queries";
import { wpKeys } from "./work-project-queries";
import { wzKeys } from "./workzone-queries";

/** Deleting a project and removing a folder from OCW (ADR-0132). */

/** A project or folder left OCW: every list that named it, its sessions and the computers' folder lists read again. */
function settleRemoval(qc: QueryClient): void {
  for (const queryKey of [wpKeys.index, wpKeys.parents, wzKeys.projects, wzKeys.sessions, wzKeys.devices])
    void qc.invalidateQueries({ queryKey });
  forgetDeviceFolders(qc);
}

/** `DELETE /work-projects/:unitId` (`viewerCan.delete`; the API decides again). */
export function useDeleteWorkProject(unitId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.del(`/api/v1/work-projects/${unitId}`, { schema: Ok }),
    onSuccess: () => settleRemoval(qc),
  });
}

/** `DELETE /projects/:projectId`: a folder of the viewer's own computer, outside team projects. */
export function useRemoveFolder(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.del(`/api/v1/projects/${projectId}`, { schema: Ok }),
    onSuccess: () => settleRemoval(qc),
  });
}
