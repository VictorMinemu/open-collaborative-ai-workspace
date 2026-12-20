"use client";
import {
  type FileAccessPath,
  type FileRef,
  FileShareAccess,
  type FileShareAccessRequest,
  FileShareChoices,
  FileShareConfirm,
  type FileShareRequest,
  FileShareReview,
  FileShareRevoke,
  type FileShareRole,
  type FileShareSelection,
  FileShareSource,
  Ok,
  PreviewTokenResponse,
  reviewChoiceLabel,
  SharedFile,
  SharedFileEdit,
  SharedFileList,
  type SharedFileRef,
  ShareFolderContents,
  ShareFolders,
} from "@ocw/contracts";
import { ApiRequestError, isApiError } from "./api";
import { getRuntimeConfig } from "./config";
import { privateRequest } from "./private-actions";
import { installedTransfer, workspaceFetch } from "./workspace-transfer";

type Target = FileShareAccessRequest;
export type ShareSource = FileShareSource | ShareFolderContents;
const endpoint = "/api/v1/files/shares";
const incoming = "/api/v1/files/shared";
export const shareChoices = (signal: AbortSignal) =>
  privateRequest(`${endpoint}/choices`, FileShareChoices, { method: "GET", signal });
export const shareFolders = (signal: AbortSignal) =>
  privateRequest(`${endpoint}/folders`, ShareFolders, { method: "GET", signal });
export const shareSource = (target: Target, signal: AbortSignal): Promise<ShareSource> =>
  "folderId" in target
    ? privateRequest(`${endpoint}/folders/${target.folderId}`, ShareFolderContents, { method: "GET", signal })
    : privateRequest(`${endpoint}/source`, FileShareSource, { body: target, signal });
export const fileAccess = (target: Target, signal: AbortSignal) =>
  privateRequest(`${endpoint}/access`, FileShareAccess, { body: target, signal });
export const previewShare = (request: FileShareRequest, signal: AbortSignal) =>
  privateRequest(`${endpoint}/preview`, FileShareReview, { body: request, signal });
export const confirmShare = (review: FileShareReview, signal: AbortSignal) => {
  const { receiptId, commitment } = review.receipt;
  return privateRequest(`${endpoint}/confirm`, FileShareRevoke, {
    body: FileShareConfirm.parse({ ...review.request, receiptId, commitment }),
    signal,
  });
};
export function reduceShare(change: FileShareRevoke, action: "narrow" | "revoke", signal: AbortSignal) {
  const options = { body: FileShareRevoke.parse(change), signal };
  return action === "revoke"
    ? privateRequest(`${endpoint}/revoke`, Ok, options)
    : privateRequest(`${endpoint}/narrow`, FileShareRevoke, options);
}
export function folderTarget(folders: ShareFolders["folders"], path: string) {
  const exact = folders.filter((f) => f.path === path);
  return exact.length === 1 ? { folderId: exact[0]!.id } : null;
}

/** A source becoming ineligible must not strand an existing issuer's revocation control. */
export async function inspectShare(target: Target, signal: AbortSignal) {
  try {
    const source = await shareSource(target, signal);
    if ("item" in source || source.items.length) return target;
  } catch (error) {
    if (signal.aborted || (!isApiError(error, 404) && !isApiError(error, 409))) throw error;
  }
  return (await fileAccess(target, signal)).grants.length ? target : null;
}
const coordinate = (ref: FileRef) =>
  ref.root === "saved"
    ? ref.savedFileId
    : ref.root === "memory"
      ? ref.fileId
      : ref.root === "attachment"
        ? ref.attachmentId
        : null;
export function makeSelection(
  target: Target,
  source: ShareSource,
  ids: readonly string[],
  role: FileShareRole,
): FileShareSelection | null {
  if ("item" in source) {
    if (
      !("ref" in target) ||
      target.ref.root === "sandbox" ||
      coordinate(target.ref) !== source.item.id ||
      (role === "editor" && !source.canEdit)
    )
      return null;
    return { kind: "file", ref: target.ref, version: source.item.version };
  }
  const { folder } = source;
  if (
    !("folderId" in target) ||
    target.folderId !== folder.id ||
    !ids.length ||
    new Set(ids).size !== ids.length
  )
    return null;
  const rows = source.items.filter((f) => ids.includes(f.id));
  if (rows.length !== ids.length || (role === "editor" && rows.some((f) => !f.canEdit))) return null;
  return {
    kind: "folder",
    folderId: folder.id,
    generation: folder.generation,
    items: rows.map((f) => ({ savedFileId: f.id, version: f.version })),
  };
}

/** The server commits the selected IDs and versions. Only pair the preview
 * with the owner's local folder label when it still describes the same set. */
export function reviewMatchesSource(
  source: ShareSource | null,
  { request: { selection, role }, items }: Pick<FileShareReview, "request" | "items">,
) {
  if (!source || !items.length) return false;
  const matches = (a: FileShareSource["item"], b: FileShareSource["item"]) =>
    a.id === b.id &&
    a.version === b.version &&
    a.name === b.name &&
    a.bytes === b.bytes &&
    a.relativeFolder === b.relativeFolder;
  if (selection.kind === "file") {
    return (
      "item" in source &&
      items.length === 1 &&
      !!items[0] &&
      coordinate(selection.ref) === source.item.id &&
      selection.version === source.item.version &&
      (role === "viewer" || source.canEdit) &&
      matches(source.item, items[0])
    );
  }
  if (
    !("folder" in source) ||
    selection.folderId !== source.folder.id ||
    selection.generation !== source.folder.generation ||
    selection.items.length !== items.length
  )
    return false;
  const known = new Map(source.items.map((item) => [item.id, item]));
  return items.every((item, index) => {
    const selected = selection.items[index],
      current = known.get(item.id);
    return (
      !!current &&
      selected?.savedFileId === item.id &&
      selected.version === item.version &&
      (role === "viewer" || current.canEdit) &&
      matches(current, item)
    );
  });
}

export const accessLabel = (grant: FileAccessPath) =>
  reviewChoiceLabel({ name: grant.subjectName, detail: grant.subjectDetail });

export function residualAccess(before: FileShareAccess, after: FileShareAccess, removed: string) {
  const people = new Map(after.readers.map((r) => [r.id, r]));
  return before.readers
    .filter((r) => r.via.includes(removed))
    .map((person) => {
      const paths = after.grants.filter((g) => people.get(person.id)?.via.includes(g.grantId));
      const labels = paths.map((g) => (g.subject.kind === "person" ? "a direct grant" : accessLabel(g)));
      return labels.length
        ? `${reviewChoiceLabel(person)} — Still has access through ${labels.join(", ")}`
        : `${reviewChoiceLabel(person)} — Access removed`;
    });
}

export const sharedList = (cursor: string | null, signal: AbortSignal) =>
  privateRequest(cursor ? `${incoming}?cursor=${encodeURIComponent(cursor)}` : incoming, SharedFileList, {
    method: "GET",
    signal,
  });
const at = (ref: SharedFileRef) => `generation=${ref.generation}&version=${ref.version}`;
export const sharedDetail = (ref: SharedFileRef, signal: AbortSignal) =>
  privateRequest(`${incoming}/${ref.itemId}?${at(ref)}`, SharedFile, { method: "GET", signal });
export async function latestShared(id: string, signal: AbortSignal) {
  let cursor: string | null = null;
  do {
    const page: SharedFileList = await sharedList(cursor, signal);
    const item = page.items.find((row) => row.ref.itemId === id);
    if (item) return item;
    cursor = page.nextCursor;
  } while (cursor && !signal.aborted);
  return null;
}
export const mintShared = (ref: SharedFileRef, signal: AbortSignal) =>
  privateRequest("/api/v1/files/preview-token", PreviewTokenResponse, { body: { ref }, signal });
export const writeShared = (body: SharedFileEdit, signal: AbortSignal) =>
  privateRequest(`${incoming}/${body.ref.itemId}`, SharedFile, {
    method: "PATCH",
    body: SharedFileEdit.parse(body),
    signal,
  });

export async function saveInstalledShare(file: SharedFile, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!installedTransfer() || !file.canDownload) throw new Error("Download unavailable");
  const { ref } = file;
  const path = `${incoming}/${ref.itemId}/download?${at(ref)}`;
  const response = await workspaceFetch(path, { signal }, undefined, {
    name: file.name,
    expectedBytes: file.bytes,
  });
  if (response.status !== 204)
    throw new ApiRequestError(response.status, "shared_unavailable", "This file is unavailable.");
}

export async function sharedBytes(file: SharedFile, signal: AbortSignal) {
  const { ref } = file;
  const path = `${incoming}/${ref.itemId}/download?${at(ref)}`;
  const response = await workspaceFetch(getRuntimeConfig().apiUrl + path, {
    credentials: "include",
    signal,
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  if (response.status !== 200)
    throw new ApiRequestError(response.status, "shared_unavailable", "This file is unavailable.");
  const bytes = await response.blob();
  signal.throwIfAborted();
  if (bytes.size !== file.bytes) throw new Error("Incomplete file.");
  return bytes;
}
