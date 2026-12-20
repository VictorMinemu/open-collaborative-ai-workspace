"use client";

import {
  SandboxdSnapReadAnswer,
  SandboxdSnapRestoreAnswer,
  SandboxRestoreRequest,
  type SandboxTurnChange,
  SandboxTurnChangesAnswer,
  SandboxTurnsAnswer,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { fileKeys } from "./file-query-keys";
import { locatorKey } from "./file-refs";

export function snapshotPath(agentId: string, eventId?: string, path?: string) {
  const base = `/api/v1/agents/${encodeURIComponent(agentId)}/sandbox/turns`;
  const route = eventId ? `${base}/${encodeURIComponent(eventId)}` : base;
  return path === undefined ? route : `${route}${eventId ? "/file" : ""}?path=${encodeURIComponent(path)}`;
}
export function fetchSandboxTurns(agentId: string, path?: string, signal?: AbortSignal) {
  return api.get(snapshotPath(agentId, undefined, path), { schema: SandboxTurnsAnswer, signal });
}
export function useSandboxTurns(agentId: string, path?: string) {
  return useQuery({
    queryKey: ["snapshots", agentId, "list", path],
    queryFn: ({ signal }) => fetchSandboxTurns(agentId, path, signal),
    retry: false,
  });
}
export function fetchSandboxTurnChanges(agentId: string, eventId: string, signal?: AbortSignal) {
  return api.get(snapshotPath(agentId, eventId), { schema: SandboxTurnChangesAnswer, signal });
}
export function useSandboxTurnChanges(agentId: string, eventId: string) {
  return useQuery({
    queryKey: ["snapshots", agentId, "changes", eventId],
    queryFn: ({ signal }) => fetchSandboxTurnChanges(agentId, eventId, signal),
    retry: false,
    gcTime: 0,
  });
}
export async function fetchSnapshotFile(
  agentId: string,
  eventId: string,
  path: string,
  signal?: AbortSignal,
) {
  const { data } = await api.get(snapshotPath(agentId, eventId, path), {
    schema: SandboxdSnapReadAnswer,
    signal,
  });
  return Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
}
export function canRestoreSnapshot(row: SandboxTurnChange) {
  return row.kind === "added" ? row.sha256 !== null : row.hasCopy;
}
export function restoreRequest(rows: SandboxTurnChange[]) {
  if (!rows.every(canRestoreSnapshot)) throw new Error("An earlier copy is required");
  return SandboxRestoreRequest.parse({
    paths: rows.map((row) => row.path),
    ifSha: Object.fromEntries(rows.map((row) => [row.path, row.sha256])),
  });
}
export function restoreSandboxFiles(agentId: string, eventId: string, rows: SandboxTurnChange[]) {
  return api.post(snapshotPath(agentId, eventId) + "/restore", {
    body: restoreRequest(rows),
    schema: SandboxdSnapRestoreAnswer,
  });
}
export function useRestoreSandboxFiles(agentId: string, eventId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (rows: SandboxTurnChange[]) => restoreSandboxFiles(agentId, eventId, rows),
    onSuccess: (_result, rows) => {
      for (const path of rows.flatMap((row) => (row.oldPath ? [row.path, row.oldPath] : [row.path]))) {
        void qc.invalidateQueries({ queryKey: fileKeys.sandboxText(agentId, path) });
        void qc.invalidateQueries({
          queryKey: ["file-viewer", "text", locatorKey({ root: "sandbox", agentId, ref: path })],
        });
      }
      void qc.invalidateQueries({ queryKey: ["sandbox", agentId] });
    },
  });
}
