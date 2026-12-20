"use client";

import {
  AttachmentLink,
  EventTypes,
  FILE_LIMITS,
  type FileRef,
  PreviewTokenResponse,
  SandboxFilePreview,
  SavedFile,
  SavedFileList,
  SavedQuota,
  topic,
  UploadsList,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { type QueryClient, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { ApiRequestError, api, isApiError, type Schema } from "./api";
import { fileKeys } from "./file-query-keys";
import { type FileLocator, isFolderRef } from "./file-refs";
import { useMe } from "./queries";
import { useTopic } from "./realtime";
import { sandboxDownloadUrl } from "./sandbox-queries";
import { installedTransfer, linkedFileRequest, workspaceFetch } from "./workspace-transfer";

/**
 * The read side of Files (07.25 D-02, D-07, D-09, D-47; UI-SPEC § 2.3, § 12, R10, R12, R13): one hook per root's data,
 * every one keyed by `fileKeys` and parsed with the contract schemas. The API decides what the viewer may read (a 404
 * is the same for missing and unreadable); these hooks render its answers.
 *
 * Bytes (D-47): attachment and Saved bytes come from the JSON link route's short-lived presigned URL, fetched with
 * `credentials: "omit"` so object storage never receives the app's cookies (T-0725-21-I). The URL is a bearer
 * credential: it lives only in the link query's data, never in a query key, a log or a toast. Sandbox bytes keep coming
 * from the API's download route with the session (the only way bytes leave a sandbox, 07.8 D-04).
 */

/** 4xx answers are decisions (404 = missing or unreadable), never retried. */
function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

const enc = encodeURIComponent;
const savedPath = (id: string) => `/api/v1/me/saved-files/${enc(id)}`;
const sandboxContentPath = (agentId: string, path: string) =>
  `/api/v1/agents/${enc(agentId)}/sandbox/files/content?${new URLSearchParams({ path }).toString()}`;

// ---------------------------------------------------------------- sandbox text with its version (R10)

type NonTextPreview = Exclude<SandboxFilePreview, { kind: "text" }>;

/** A sandbox file as the content route answers once it is versioned (plan 15): text carries its sha256 `version`. */
export type SandboxTextContent =
  | { kind: "text"; text: string; version: string; size: number; modifiedAt: string }
  | NonTextPreview;

const SHA256 = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

/**
 * The content route's answer with the text branch's `version` (64 hex) and its text up to
 * `FILE_LIMITS.textEditMaxBytes` UTF-8 bytes. Local on purpose: the contract change ships in plan 15 of the same wave.
 * The image, binary and too_large branches parse exactly as `SandboxFilePreview`'s.
 */
export const SandboxTextContent: Schema<SandboxTextContent> = {
  parse(data: unknown): SandboxTextContent {
    const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    if (raw?.kind !== "text") {
      const other = SandboxFilePreview.parse(data);
      if (other.kind === "text") throw new Error("unreachable: a text answer without its branch");
      return other;
    }
    const { text, version } = raw;
    if (typeof text !== "string" || encoder.encode(text).length > FILE_LIMITS.textEditMaxBytes)
      throw new Error("text: not a string within the edit limit");
    if (typeof version !== "string" || !SHA256.test(version)) throw new Error("version: not a sha256");
    // size and modifiedAt are validated by the contract's own branch shape.
    const meta = SandboxFilePreview.parse({ kind: "binary", size: raw.size, modifiedAt: raw.modifiedAt });
    return { kind: "text", text, version, size: meta.size, modifiedAt: meta.modifiedAt };
  },
};

const sandboxTextQuery = (agentId: string, path: string) => ({
  queryKey: fileKeys.sandboxText(agentId, path),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get(sandboxContentPath(agentId, path), { schema: SandboxTextContent, signal }),
  retry: noRetryOn4xx,
});

/** One sandbox file's content with its version, always fresh (`staleTime: 0`: a stale version only costs a conflict). */
export function useSandboxText(agentId: string | null, path: string | null, { enabled = true } = {}) {
  return useQuery({
    ...sandboxTextQuery(agentId ?? "", path ?? ""),
    enabled: enabled && !!agentId && !!path,
    staleTime: 0,
  });
}

/** The current content and version from the API (never the cache): what an editor's `read()` needs. */
export function fetchSandboxText(
  qc: QueryClient,
  agentId: string,
  path: string,
): Promise<SandboxTextContent> {
  return qc.fetchQuery({ ...sandboxTextQuery(agentId, path), staleTime: 0 });
}

/** A sandbox file's bytes through the API's download route, with the session (same rules as the Sandbox tab). */
export async function fetchSandboxBytes(agentId: string, path: string, signal?: AbortSignal): Promise<Blob> {
  let res: Response;
  try {
    res = await workspaceFetch(sandboxDownloadUrl(agentId, path), { credentials: "include", signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiRequestError(0, "network_error", "Can't reach the server");
  }
  if (!res.ok)
    throw new ApiRequestError(res.status, `http_${res.status}`, res.statusText || "Request failed");
  return res.blob();
}

// ---------------------------------------------------------------- links and bytes without cookies (D-47)

/** A link stays fresh until 30 s before it expires (never negative; an unreadable date is stale at once). */
export function linkFreshFor(expiresAt: string, now: number = Date.now()): number {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return 0;
  return Math.max(0, at - now - 30_000);
}

/** The JSON link route of a file whose bytes live in object storage, else null (memory, sandbox, folders). */
export function linkPathOf(locator: FileLocator | null): string | null {
  if (!locator || isFolderRef(locator.ref)) return null;
  if (locator.root === "attachment") return `/api/v1/attachments/${enc(locator.ref)}/link`;
  if (locator.root === "saved") return `${savedPath(locator.ref)}/link`;
  return null;
}

/**
 * The API decides the read. Only the matching Work Zone download is authenticated at redemption.
 * Presigned storage URLs are fetched without cookies or a referrer.
 */
export async function fetchLinkedBytes(linkPath: string, signal?: AbortSignal): Promise<Blob> {
  const link = await api.get(linkPath, { schema: AttachmentLink, signal });
  let res: Response;
  try {
    res = await workspaceFetch(link.url, { ...linkedFileRequest(linkPath, link.url), signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiRequestError(0, "network_error", "Can't reach the file storage");
  }
  if (!res.ok)
    throw new ApiRequestError(res.status, `http_${res.status}`, res.statusText || "Request failed");
  return res.blob();
}

/** The short-lived link of an attachment or Saved file (other roots: disabled), fresh until 30 s before it expires. */
export function useFileLink(locator: FileLocator | null, { enabled = true } = {}) {
  const path = linkPathOf(locator);
  return useQuery({
    queryKey: fileKeys.link(locator ?? { root: "attachment", agentId: null, ref: "" }),
    queryFn: ({ signal }) => api.get(path ?? "", { schema: AttachmentLink, signal }),
    enabled: enabled && path !== null,
    staleTime: (query) =>
      !installedTransfer() && query.state.data ? linkFreshFor(query.state.data.expiresAt) : 0,
    ...(installedTransfer() ? { gcTime: 0 } : {}),
    retry: noRetryOn4xx,
  });
}

// ---------------------------------------------------------------- Saved files (D-07, R13)

/** The viewer's Saved files (`GET /me/saved-files`). */
export function useSavedFiles({ enabled = true } = {}) {
  return useQuery({
    queryKey: fileKeys.saved,
    queryFn: ({ signal }) => api.get("/api/v1/me/saved-files", { schema: SavedFileList, signal }),
    enabled,
    retry: noRetryOn4xx,
    staleTime: 30_000,
  });
}

const savedFileQuery = (id: string) => ({
  queryKey: fileKeys.savedFile(id),
  queryFn: ({ signal }: { signal: AbortSignal }) => api.get(savedPath(id), { schema: SavedFile, signal }),
  retry: noRetryOn4xx,
});

/** One Saved file (`GET /me/saved-files/:id`), shown at once from the list when the list is loaded. */
export function useSavedFile(id: string | null, { enabled = true } = {}) {
  const qc = useQueryClient();
  return useQuery({
    ...savedFileQuery(id ?? ""),
    enabled: enabled && !!id,
    initialData: () =>
      qc
        .getQueryData<SavedFileList>(fileKeys.saved)
        ?.items.find((f) => f.id.toLowerCase() === id?.toLowerCase()),
    initialDataUpdatedAt: () => qc.getQueryState(fileKeys.saved)?.dataUpdatedAt,
    staleTime: 30_000,
  });
}

/** A Saved file's row from the API (never the cache): the version a text read pairs with its bytes. */
export function fetchSavedFile(qc: QueryClient, id: string): Promise<SavedFile> {
  return qc.fetchQuery({ ...savedFileQuery(id), staleTime: 0 });
}

/** Bytes and files used of the viewer's Saved quota; the limits come from the server. */
export function useSavedQuota({ enabled = true } = {}) {
  return useQuery({
    queryKey: fileKeys.savedQuota,
    queryFn: ({ signal }) => api.get("/api/v1/me/saved-files/quota", { schema: SavedQuota, signal }),
    enabled,
    retry: noRetryOn4xx,
    staleTime: 30_000,
  });
}

const SAVED_EVENTS: ReadonlySet<string> = new Set([
  EventTypes.savedFileCreated,
  EventTypes.savedFileUpdated,
  EventTypes.savedFileDeleted,
]);

/**
 * A frame on the viewer's `user:` stream: a `saved_file.*` event (ids only) refreshes everything under
 * `fileKeys.saved`, i.e. the list, the quota and any open Saved file. Nothing else is read from the frame.
 */
export function onSavedFrame(qc: QueryClient, frame: TopicFrame): void {
  if (frame.op !== "ev" || !SAVED_EVENTS.has(frame.type)) return;
  void qc.invalidateQueries({ queryKey: fileKeys.saved });
}

/** Keeps Saved live from any of the viewer's tabs and devices; a resync (missed events) refreshes it too. */
export function useSavedFilesLive({ enabled = true } = {}) {
  const qc = useQueryClient();
  const me = useMe({ enabled: false });
  const userId = me.data?.user.id ?? null;
  useTopic(
    enabled && userId ? topic("user", userId) : null,
    (frame) => onSavedFrame(qc, frame),
    undefined,
    () => void qc.invalidateQueries({ queryKey: fileKeys.saved }),
  );
}

// ---------------------------------------------------------------- Uploads › In chats (D-02)

/** The search is sent from 2 characters (trimmed); shorter lists everything. */
export const uploadsQueryText = (q: string) => {
  const t = q.trim();
  return t.length >= 2 ? t : "";
};

/** Files from the viewer's chats with an agent (`GET /agents/:id/files/uploads?cursor=&q=`), 50 a page. */
export function useUploads(agentId: string | null, q: string, { enabled = true } = {}) {
  const sent = uploadsQueryText(q);
  return useInfiniteQuery({
    queryKey: fileKeys.uploads(agentId ?? "", sent),
    queryFn: ({ pageParam, signal }) => {
      const p = new URLSearchParams();
      if (pageParam) p.set("cursor", pageParam);
      if (sent) p.set("q", sent);
      const query = p.toString();
      return api.get(`/api/v1/agents/${enc(agentId ?? "")}/files/uploads${query ? `?${query}` : ""}`, {
        schema: UploadsList,
        signal,
      });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: enabled && !!agentId,
    retry: noRetryOn4xx,
    staleTime: 30_000,
  });
}

// ---------------------------------------------------------------- HTML preview (D-13, D-14)

/**
 * A stable function that mints a short-lived preview URL for an HTML file (`POST /files/preview-token { ref }`); null
 * when the file has no `FileRef` (a folder, or a memory file before its id is known).
 */
export function useMintPreview(ref: FileRef | null): (() => Promise<PreviewTokenResponse>) | null {
  const key = ref ? JSON.stringify(ref) : null;
  // The ref is rebuilt from its key so the callback changes only when the file does.
  const stable = useMemo<FileRef | null>(() => (key ? (JSON.parse(key) as FileRef) : null), [key]);
  const mint = useCallback(
    () => api.post("/api/v1/files/preview-token", { body: { ref: stable }, schema: PreviewTokenResponse }),
    [stable],
  );
  return stable ? mint : null;
}
