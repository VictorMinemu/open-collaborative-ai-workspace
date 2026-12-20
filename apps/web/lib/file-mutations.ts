"use client";

import {
  AttachmentLink,
  MemoryFile,
  SandboxFilePath,
  SandboxFilePreview,
  SavedFile,
  type SendToChatRequest,
  SendToChatResponse,
} from "@ocw/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "./api";
import { getRuntimeConfig } from "./config";
import { type FileItem, isFilesItem, type ViewerLocator } from "./file-actions";
import { fileKeys } from "./file-query-keys";
import type { FileSource } from "./file-source";
import { downloadSandboxFile, sandboxKeys } from "./sandbox-queries";
import { installedTransfer, linkedFileRequest, workspaceFetch } from "./workspace-transfer";

/**
 * The writes and reads behind the file menu (07.25-22; D-22, D-32, D-44, D-47; UI-SPEC § 10.2, § 11.4-11.9). Every
 * call goes to an existing or contract route the API decides (Saved owner policy, send-to-chat re-decision, the
 * sandbox `files` grain, the memory capability); nothing here decides access. Attachment and Saved bytes come from
 * their JSON link route and are fetched from storage with `credentials: "omit"`, so the session cookie never goes to
 * the object store (T-0725-22-I).
 */

const SAVED = "/api/v1/me/saved-files";
const enc = encodeURIComponent;

const afterSaved = (qc: ReturnType<typeof useQueryClient>) =>
  void qc.invalidateQueries({ queryKey: fileKeys.saved });

/** Save to Files: a server-side copy of a readable attachment into Saved (D-07, D-22). */
export function useSaveToFiles() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { attachmentId: string }) => api.post(SAVED, { body, schema: SavedFile }),
    onSuccess: () => afterSaved(qc),
  });
}

export function useDeleteSavedFile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await api.del<unknown>(`${SAVED}/${enc(id)}`);
    },
    onSuccess: (_v, id) => {
      qc.removeQueries({ queryKey: fileKeys.savedFile(id) });
      afterSaved(qc);
    },
  });
}

export function useRenameSavedFile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; name: string }) =>
      api.patch(`${SAVED}/${enc(v.id)}`, { body: { name: v.name }, schema: SavedFile }),
    onSuccess: () => afterSaved(qc),
  });
}

export function useMoveSavedFile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; folder: string }) =>
      api.patch(`${SAVED}/${enc(v.id)}`, { body: { folder: v.folder }, schema: SavedFile }),
    onSuccess: () => afterSaved(qc),
  });
}

/**
 * Send to a chat: the server copies an attachment or a Saved file for that conversation (D-22, D-44) and answers the
 * ready, unlinked copy; the caller hands it to that chat's composer. Nothing is posted.
 */
export function useSendToChat() {
  return useMutation({
    mutationFn: (body: SendToChatRequest) =>
      api.post("/api/v1/files/send-to-chat", { body, schema: SendToChatResponse }),
  });
}

/** The move route's answer (plan 15's `SandboxMoveResponse`, same wave): the file's new path. */
const SandboxMoved = {
  parse(data: unknown): { path: string } {
    const path = (data as { path?: unknown } | null)?.path;
    if (!SandboxFilePath.safeParse(path).success) throw new Error("not a sandbox path");
    return { path: path as string };
  },
};

/** Rename or move a sandbox file: one people's route `{ from, to }` (D-38), refreshing the bot's sandbox views. */
export function useMoveSandboxFile(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { from: string; to: string }) =>
      api.post(`/api/v1/agents/${enc(agentId)}/sandbox/files/move`, { body: v, schema: SandboxMoved }),
    onSettled: () => void qc.invalidateQueries({ queryKey: sandboxKeys.all(agentId) }),
  });
}

// ---------------------------------------------------------------- bytes and text

async function fetchOk(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await workspaceFetch(url, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiRequestError(0, "network_error", "Can't reach the server");
  }
  if (!res.ok)
    throw new ApiRequestError(res.status, `http_${res.status}`, res.statusText || "Request failed");
  return res;
}

/** Follow the API's link while keeping storage separate from authenticated downloads. */
async function linkedBytes(linkPath: string): Promise<Blob> {
  const link = await api.get(linkPath, { schema: AttachmentLink });
  const res = await fetchOk(link.url, linkedFileRequest(linkPath, link.url));
  return res.blob();
}

export async function saveInstalledLink(linkPath: string, name: string) {
  if (!installedTransfer()) throw new Error("Download unavailable");
  const link = await api.get(linkPath, { schema: AttachmentLink });
  try {
    const response = await workspaceFetch(link.url, {}, undefined, name);
    if (response.status !== 204) throw new Error("Download unavailable");
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
  }
}

const linkPathOf = (item: FileItem): string | null => {
  const { root, ref } = item.locator;
  if (root === "attachment") return `/api/v1/attachments/${enc(ref)}/link`;
  if (root === "saved") return `${SAVED}/${enc(ref)}/link`;
  return null;
};

/** A memory ref `<scopeId>/<path>` split in two. */
export function memoryRefParts(ref: string): { scopeId: string; path: string } {
  const slash = ref.indexOf("/");
  return { scopeId: ref.slice(0, slash), path: ref.slice(slash + 1) };
}

/**
 * The text of a file (Save to memory, a memory download): attachment and Saved through their link routes with
 * `credentials: "omit"`, sandbox through the content route, memory through its file route.
 */
export async function readFileText(item: FileItem): Promise<string> {
  const { root, ref, agentId } = item.locator;
  const link = linkPathOf(item);
  if (link) return (await linkedBytes(link)).text();
  if (root === "sandbox") {
    if (!agentId) throw new Error("This file isn't available anymore.");
    const preview = await api.get(
      `/api/v1/agents/${enc(agentId)}/sandbox/files/content?${new URLSearchParams({ path: ref })}`,
      { schema: SandboxFilePreview },
    );
    if (preview.kind !== "text") throw new Error("Only text files can go to memory.");
    return preview.text;
  }
  const { scopeId, path } = memoryRefParts(ref);
  const file = await api.get(`/api/v1/memory/scopes/${enc(scopeId)}/file?${new URLSearchParams({ path })}`, {
    schema: MemoryFile,
  });
  return file.content;
}

/** The installed app must never save arbitrary renderer bytes. Shared and
 * skill sources retain their original instance, version and availability checks. */
export async function saveViewerFile(
  source: FileSource<ViewerLocator>,
  web: (bytes: Blob, name: string) => void,
) {
  const { item } = source;
  if (!installedTransfer()) return web(await source.readBytes(), item.name);
  if (item.deleted) throw new Error("Download unavailable");
  if (source.saveInstalled) return source.saveInstalled();
  if (isFilesItem(item)) return downloadFile(item);
  throw new Error("Download unavailable");
}

/** Saves a blob under `name` through a temporary object URL. */
function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    // The click starts the save synchronously; the URL can go once the event loop moves on.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/**
 * Download (UI-SPEC § 11.4): a chat attachment through the API's download route (it answers with the attachment
 * disposition, as the file card's link does), a Saved file through its link route as a blob saved with its name, a
 * sandbox file through the sandbox download route, a memory file as a text blob.
 */
export async function downloadFile(item: FileItem): Promise<void> {
  const { root, ref, agentId } = item.locator;
  switch (root) {
    case "attachment": {
      if (installedTransfer()) {
        return saveInstalledLink(`/api/v1/attachments/${enc(ref)}/link`, item.name);
      }
      const a = document.createElement("a");
      a.href = `${getRuntimeConfig().apiUrl}/api/v1/attachments/${enc(ref)}/download`;
      a.rel = "noopener";
      document.body.append(a);
      a.click();
      a.remove();
      return;
    }
    case "saved":
      if (installedTransfer()) return saveInstalledLink(`${SAVED}/${enc(ref)}/link`, item.name);
      saveBlob(await linkedBytes(`${SAVED}/${enc(ref)}/link`), item.name);
      return;
    case "sandbox":
      if (!agentId) throw new Error("This file isn't available anymore.");
      await downloadSandboxFile(agentId, ref, item.name);
      return;
    case "memory":
      if (installedTransfer()) {
        if (typeof item.version !== "number") throw new Error("Download unavailable");
        const { scopeId, path } = memoryRefParts(ref);
        const target = `/api/v1/memory/scopes/${enc(scopeId)}/file?${new URLSearchParams({ path })}`;
        const saved = await workspaceFetch(target, {}, undefined, {
          name: item.name,
          textVersion: item.version,
          expectedBytes: item.size,
        });
        if (saved.status !== 204) throw new Error("Download unavailable");
        return;
      }
      saveBlob(new Blob([await readFileText(item)], { type: "text/markdown;charset=utf-8" }), item.name);
      return;
  }
}
