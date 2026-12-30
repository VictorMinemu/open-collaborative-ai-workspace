"use client";

import {
  DeviceFolderList,
  EventTypes,
  topic,
  WorkProjectCreation,
  WorkProjectCreationEvent,
  type WorkProjectCreationRequest,
  WorkProjectCreationTargets,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { useMe } from "./queries";
import { useTopic } from "./realtime";
import { wpKeys } from "./work-project-queries";
import { wzKeys } from "./workzone-queries";

/**
 * Creating a team project with its first folder on a device (07.22 D-04…D-08, UI-SPEC § 1.8, § 2). The API decides
 * where the viewer may create (servers they may use and their own desktop device, switched on, with a projects folder
 * set up); the browser renders what it returns and never filters for access. One call creates (D-07); the creation is
 * then read by id until it is done or failed.
 */
export const wpcKeys = {
  all: ["wp", "creation"] as const,
  targets: ["wp", "creation", "targets"] as const,
  folders: ["wp", "creation", "folders"] as const,
  folder: (deviceId: string, into: string | null) => ["wp", "creation", "folders", deviceId, into] as const,
  creation: (id: string) => ["wp", "creation", "one", id] as const,
};

/** `GET /work-projects/creation-targets`: the devices the viewer may create a project on, and the allowed Git sites. */
export function useCreationTargets(enabled = true, refetchInterval: number | false = false) {
  return useQuery({
    queryKey: wpcKeys.targets,
    queryFn: ({ signal }) =>
      api.get("/api/v1/work-projects/creation-targets", { schema: WorkProjectCreationTargets, signal }),
    enabled,
    refetchInterval,
  });
}

/** `POST /work-projects/creations` → 202 with the pending creation. */
export function createWorkProjectCreation(body: WorkProjectCreationRequest) {
  return api.post("/api/v1/work-projects/creations", { body, schema: WorkProjectCreation });
}

/** `GET /work-projects/creations/:id` (the requester only). */
export function fetchWorkProjectCreation(id: string, signal?: AbortSignal) {
  return api.get(`/api/v1/work-projects/creations/${id}`, {
    schema: WorkProjectCreation,
    ...(signal ? { signal } : {}),
  });
}

/** The one server call that creates a project and its folder (D-07); the answer seeds the creation's cache entry. */
export function useCreateWorkProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createWorkProjectCreation,
    onSuccess: (creation) => qc.setQueryData(wpcKeys.creation(creation.id), creation),
  });
}

/** Re-read every second while pending; stop once done or failed. */
export function creationPollInterval(creation: WorkProjectCreation | undefined): number | false {
  return creation === undefined || creation.state === "pending" ? 1000 : false;
}

/** `work_project.creation { creationId }` on the viewer's `user:` stream: re-read that creation now. */
export function onCreationFrame(
  qc: QueryClient,
  frame: { op: string; type?: string | undefined; data?: unknown },
): void {
  if (frame.op !== "ev" || frame.type !== EventTypes.workProjectCreation) return;
  const parsed = WorkProjectCreationEvent.safeParse(frame.data);
  if (!parsed.success) return;
  void qc.invalidateQueries({ queryKey: wpcKeys.creation(parsed.data.creationId) });
}

/** One creation, polled every second until done or failed and re-read at once on its user event. */
export function useWorkProjectCreation(id: string | null) {
  const qc = useQueryClient();
  const me = useMe({ enabled: false });
  const userId = me.data?.user.id ?? null;
  useTopic(id && userId ? topic("user", userId) : null, (frame) => onCreationFrame(qc, frame));
  return useQuery({
    queryKey: wpcKeys.creation(id ?? ""),
    queryFn: ({ signal }) => fetchWorkProjectCreation(id ?? "", signal),
    enabled: id !== null,
    refetchInterval: (query) => creationPollInterval(query.state.data),
  });
}

/** The device's references outlive this (30 minutes), so a level already seen opens at once on the way back. */
const FOLDERS_FRESH_MS = 5 * 60_000;

/**
 * ADR-0128: `GET /devices/:id/folders`, the folders inside one of the viewer's own computer (`into` null = its home
 * folder). The computer answers live and may be asking its owner for permission, so it is read once, never on its own.
 */
export function useDeviceFolders(deviceId: string, into: string | null) {
  return useQuery({
    queryKey: wpcKeys.folder(deviceId, into),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/devices/${deviceId}/folders${into ? `?in=${into}` : ""}`, {
        schema: DeviceFolderList,
        signal,
      }),
    staleTime: FOLDERS_FRESH_MS,
    gcTime: FOLDERS_FRESH_MS,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** Forget every folder list: a device that restarted no longer knows the references in them. */
export function forgetDeviceFolders(qc: QueryClient): void {
  qc.removeQueries({ queryKey: wpcKeys.folders });
}

/** After a creation is done: the lists that show the new project and its folder read again. */
export function refreshAfterCreation(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: wpKeys.index });
  void qc.invalidateQueries({ queryKey: wzKeys.projects });
  forgetDeviceFolders(qc);
}
