"use client";

import {
  type ApplyImportRequest,
  ApplyImportResponse,
  AssistantImportUpdatedEvent,
  ConnectorFindPersonResponse,
  type CreateImportRequest,
  CreateImportResponse,
  EventTypes,
  ImportListResponse,
  type ImportStatus,
  ImportView,
  topic,
  UndoPreview,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api, isApiError } from "./api";
import { useMe } from "./queries";
import { useTopic } from "./realtime";
import { installedTransfer, uploadIssuedObject } from "./workspace-transfer";

/**
 * The Import page's data (07.26 D-14 … D-20, UI-SPEC § 4, R9, CD-2): the agent's past imports with the server's upload
 * limit, one import by id (its status, refusal, preview), and every act on it: create (a file or a paste), the
 * presigned PUT straight to storage, uploaded, attach a paste, apply, discard, the undo preview and undo; plus the
 * person's connector search for a service the import named (R10). Every answer is parsed with its contract schema; the
 * API decides whose import this is (another person's is the same 404 as a missing one).
 */

export const importKeys = {
  list: (agentId: string) => ["imports", agentId] as const,
  one: (importId: string) => ["import", importId] as const,
  undoPreview: (importId: string) => ["import", importId, "undo-preview"] as const,
};

const enc = encodeURIComponent;

/** 4xx answers are decisions (404 = missing or not the person's), never retried. */
function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** The agent's last 20 imports and the upload limit (`maxUploadBytes` null: no object storage, paste only). */
export function useImports(agentId: string) {
  return useQuery({
    queryKey: importKeys.list(agentId),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/agents/${enc(agentId)}/imports`, { schema: ImportListResponse, signal }),
    retry: noRetryOn4xx,
  });
}

/** CD-2: while the file uploads or is read the import is polled every 3 s, as a fallback to the live event. */
export function refetchIntervalFor(status: ImportStatus | undefined): number | false {
  return status === "uploading" || status === "parsing" ? 3000 : false;
}

/** `useImport`'s options (exported so the polling rule is tested on the options the hook uses). */
export function importQueryOptions(importId: string | null) {
  return {
    queryKey: importKeys.one(importId ?? ""),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api.get(`/api/v1/imports/${enc(importId ?? "")}`, { schema: ImportView, signal }),
    enabled: !!importId,
    retry: noRetryOn4xx,
    refetchInterval: (query: { state: { data?: ImportView | undefined } }) =>
      refetchIntervalFor(query.state.data?.status),
  };
}

export function useImport(importId: string | null) {
  return useQuery(importQueryOptions(importId));
}

/** Reads the import and the agent's list again (an act's answer, a live event). */
export function invalidateImport(qc: QueryClient, agentId: string, importId?: string): void {
  void qc.invalidateQueries({ queryKey: importKeys.list(agentId) });
  if (importId) void qc.invalidateQueries({ queryKey: importKeys.one(importId) });
}

/** `POST /agents/:id/imports`: a file (its declared size; the answer carries the presigned PUT) or a paste. */
export function useCreateImport(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateImportRequest) =>
      api.post(`/api/v1/agents/${enc(agentId)}/imports`, { body, schema: CreateImportResponse }),
    onSettled: (res) => invalidateImport(qc, agentId, res?.importId),
  });
}

/**
 * The bytes go straight to object storage (no upload body passes through the API), as `lib/upload.ts` does: an XHR PUT
 * for its progress, the octet-stream content type (the one signed header), abortable. A refused PUT (403 on a
 * type or length mismatch, an expired URL) rejects with `upload_failed`; an abort with an `AbortError`.
 */
export function uploadImportFile(
  url: string,
  file: Blob,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<void> {
  const abortError = () => new DOMException("Upload cancelled", "AbortError");
  if (installedTransfer()) return uploadIssuedObject(url, file, signal, onProgress);
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else
        reject(
          new ApiRequestError(xhr.status, "upload_failed", "The file could not be uploaded. Try again."),
        );
    };
    xhr.onerror = () => reject(new ApiRequestError(0, "network_error", "Upload failed"));
    xhr.onabort = () => reject(abortError());
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/** `POST /imports/:id/uploaded`: the PUT finished; the API checks the stored size and starts reading it. */
export function useMarkUploaded(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (importId: string) =>
      api.post(`/api/v1/imports/${enc(importId)}/uploaded`, { schema: ImportView }),
    onSuccess: (view) => qc.setQueryData(importKeys.one(view.id), view),
    onSettled: (_res, _err, importId) => invalidateImport(qc, agentId, importId),
  });
}

/** `POST /imports/:id/paste` (`AttachPasteRequest`): a pasted answer joins a ChatGPT or Claude import (§ 4.3). */
export function useAttachPaste(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ importId, text }: { importId: string; text: string }) =>
      api.post(`/api/v1/imports/${enc(importId)}/paste`, { body: { text }, schema: ImportView }),
    onSuccess: (view) => qc.setQueryData(importKeys.one(view.id), view),
    onSettled: (_res, _err, v) => invalidateImport(qc, agentId, v.importId),
  });
}

/** The apply request: exactly the person's selection, in preview order, and the hash of the preview she reviewed. */
export function applyBody(
  items: ReadonlyArray<{ id: string }>,
  selection: ReadonlySet<string>,
  previewHash: string,
): ApplyImportRequest {
  return { itemIds: items.filter((i) => selection.has(i.id)).map((i) => i.id), previewHash };
}

/** `POST /imports/:id/apply` (the mutation's function, exported for its test). */
export function applyImport(importId: string, body: ApplyImportRequest) {
  return api.post(`/api/v1/imports/${enc(importId)}/apply`, { body, schema: ApplyImportResponse });
}

export function useApplyImport(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ importId, body }: { importId: string; body: ApplyImportRequest }) =>
      applyImport(importId, body),
    onSettled: (_res, _err, v) => invalidateImport(qc, agentId, v.importId),
  });
}

/**
 * `POST /imports/:id/discard`: a preview is dropped (`expired`), an upload or a read is cancelled (`failed`). The page
 * reads the import again afterwards, so the answer's body is not needed.
 */
export function useDiscardImport(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (importId: string) => api.post<unknown>(`/api/v1/imports/${enc(importId)}/discard`),
    onSettled: (_res, _err, importId) => invalidateImport(qc, agentId, importId),
  });
}

/** `GET /imports/:id/undo-preview` (D-19): the files Undo deletes and the ones the person edited (kept). */
export function useUndoPreview(importId: string, enabled: boolean) {
  return useQuery({
    queryKey: importKeys.undoPreview(importId),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/imports/${enc(importId)}/undo-preview`, { schema: UndoPreview, signal }),
    enabled,
    retry: noRetryOn4xx,
    // Always read fresh when the dialog opens: the person may have edited a file meanwhile.
    staleTime: 0,
    gcTime: 0,
  });
}

/** `POST /imports/:id/undo`: answers the deleted count and the kept paths in the undo preview's shape. */
export function useUndoImport(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (importId: string) =>
      api.post(`/api/v1/imports/${enc(importId)}/undo`, { schema: UndoPreview }),
    onSettled: (_res, _err, importId) => invalidateImport(qc, agentId, importId),
  });
}

/** `POST /connectors/find` (R10, D-25): the person's search for a service the import named, optionally for this agent. */
export function findConnectorFor({ query, agentId }: { query: string; agentId?: string }) {
  return api.post("/api/v1/connectors/find", {
    body: agentId ? { query, agentId } : { query },
    schema: ConnectorFindPersonResponse,
  });
}

/** The person's search per service name and agent (the result rows keep their answer while the page is open). */
export const connectorFindKey = (agentId: string, query: string) =>
  ["connector-find", agentId, query.trim().toLowerCase()] as const;

/** Find a connector for one service: runs only once the person asked (`enabled`), then on Try again. */
export function useServiceConnectorFind(query: string, agentId: string, enabled: boolean) {
  return useQuery({
    queryKey: connectorFindKey(agentId, query),
    queryFn: () => findConnectorFor({ query, agentId }),
    enabled,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * CD-2: `assistant_import.updated { importId, agentId }` on the person's own `user:` stream (ids only) reads that import
 * and its agent's list again, so a step swaps in place; polling every 3 s stays the fallback.
 */
export function useImportLive(): void {
  const qc = useQueryClient();
  const userId = useMe({ enabled: false }).data?.user.id ?? null;
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    if (frame.op !== "ev" || frame.type !== EventTypes.assistantImportUpdated) return;
    const ev = AssistantImportUpdatedEvent.safeParse(frame.data);
    if (ev.success) invalidateImport(qc, ev.data.agentId, ev.data.importId);
  });
}
