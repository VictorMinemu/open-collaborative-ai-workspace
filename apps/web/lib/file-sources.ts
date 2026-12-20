"use client";

import {
  type Attachment,
  FILE_LIMITS,
  type FileRef,
  isTextFile,
  MEMORY_LIMITS,
  MEMORY_ROOT_FILE,
  MemoryFile,
  MemoryScopeList,
  type UploadItem,
  viewerKindOf,
} from "@ocw/contracts";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { usePersonalAgents } from "./agent-queries";
import { api, isApiError } from "./api";
import { getRuntimeConfig } from "./config";
import type { FileAgent, FileItem } from "./file-actions";
import { type FileLocator, isFolderRef, isValidFileRef } from "./file-refs";
import type { FileSource, FileText } from "./file-source";
import {
  attachmentCopyAdapter,
  decodeText,
  readSavedText,
  sandboxAdapter,
  savedAdapter,
} from "./file-text-adapters";
import {
  fetchLinkedBytes,
  fetchSandboxBytes,
  fetchSandboxText,
  linkPathOf,
  useFileLink,
  useMintPreview,
  useSandboxText,
  useSavedFile,
  useUploads,
} from "./files-queries";
import { memoryKeys, useMemoryFile, useUpdateMemoryFile } from "./memory-queries";
import { useSandboxStatus } from "./sandbox-queries";
import { memoryAdapter, type TextFileAdapter } from "./text-file-adapter";
import { installedTransfer, useInstalledObjectUrl } from "./workspace-transfer";

/**
 * One file of any root as a ready-to-render `FileSource` (07.25 D-02, D-09, D-26, D-28, D-47; UI-SPEC § 3.1, § 3.2,
 * § 4.5, R9, R13). Every host (the Files page, the dock, the window, the chat dialog, the Sandbox tab) calls
 * `useFileSource(locator)` and never knows which root it reads. The `FileItem` is built from that root's own answer
 * only: memory is editable with the file's `write`, a sandbox file for the people who may manage its files, a Saved file
 * for its owner (the only one who can read it), and a chat attachment never (it offers Edit a copy). These flags only
 * hide controls; the API decides every read and write again (T-0725-21-E).
 */

/** What the opener already knows: the attachment it showed (a message's or an Uploads row), the agent it belongs to. */
export interface FileSeed {
  attachment?: Attachment | UploadItem;
  agent?: { id: string; name: string; enabled: boolean };
}

export type FileSourceStatus = "loading" | "ready" | "error" | "unavailable";

/** The editors a file offers: `edit` in place, or `editCopy` (a chat attachment's text saved as a new Saved file). */
export interface FileAdapters {
  edit?: TextFileAdapter<unknown>;
  editCopy?: TextFileAdapter<unknown>;
}

export interface FileSourceState {
  source: FileSource | null;
  adapters: FileAdapters;
  status: FileSourceStatus;
}

/**
 * The contracts `FileRef` of a file (the API names files by stable ids): null for a folder, an invalid ref, a sandbox
 * file without its agent, or a memory file whose id is not known yet (memory locators name scope and path).
 */
export function fileRefOf(locator: FileLocator, memoryFileId?: string): FileRef | null {
  if (!isValidFileRef(locator.root, locator.ref) || isFolderRef(locator.ref)) return null;
  switch (locator.root) {
    case "attachment":
      return { root: "attachment", attachmentId: locator.ref };
    case "saved":
      return { root: "saved", savedFileId: locator.ref };
    case "sandbox":
      return locator.agentId ? { root: "sandbox", agentId: locator.agentId, path: locator.ref } : null;
    case "memory":
      return memoryFileId ? { root: "memory", fileId: memoryFileId } : null;
  }
}

// ---------------------------------------------------------------- helpers

type Target =
  | { root: "memory"; scopeId: string; path: string }
  | { root: "sandbox"; agentId: string; path: string }
  | { root: "attachment"; id: string }
  | { root: "saved"; id: string };

/** The root's own reference of a file locator; null for anything a viewer can't open (folders, invalid refs). */
function targetOf(locator: FileLocator | null): Target | null {
  if (!locator || !isValidFileRef(locator.root, locator.ref) || isFolderRef(locator.ref)) return null;
  switch (locator.root) {
    case "memory": {
      const slash = locator.ref.indexOf("/");
      return { root: "memory", scopeId: locator.ref.slice(0, slash), path: locator.ref.slice(slash + 1) };
    }
    case "sandbox":
      return locator.agentId ? { root: "sandbox", agentId: locator.agentId, path: locator.ref } : null;
    case "attachment":
      return { root: "attachment", id: locator.ref };
    case "saved":
      return { root: "saved", id: locator.ref };
  }
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** The folders of a root-relative path: `reports/2026/q3.md` → ["reports", "2026"]. */
const foldersOf = (path: string) => path.split("/").slice(0, -1).filter(Boolean);

/**
 * A memory file as the viewer describes it, from the server's answer only: editable and changeable with the file's
 * `write`, the root file marked, and `outsideContent` (07.26 D-17) exactly as the server flagged it.
 */
export function memoryItemOf(input: {
  locator: FileLocator;
  path: string;
  memoryFile: MemoryFile;
  scopeLabel?: string;
  agent: FileAgent | null;
}): FileItem {
  const { locator, path, memoryFile, scopeLabel, agent } = input;
  const name = baseName(path);
  const write = memoryFile.viewerCan.includes("write");
  return {
    locator,
    name,
    size: memoryFile.bytes,
    contentType: "text/markdown",
    viewerKind: viewerKindOf(name),
    version: memoryFile.version,
    location: ["Memory", ...(scopeLabel ? [scopeLabel] : []), ...foldersOf(path)],
    editable: write && memoryFile.bytes <= MEMORY_LIMITS.fileBytes,
    canChange: write,
    readOnly: !write,
    rootFile: path === MEMORY_ROOT_FILE,
    agent,
    outsideContent: memoryFile.outsideContent === true,
  };
}

type QueryLike = { isPending: boolean; isError: boolean; error: unknown };

/** A 404 is "unavailable" (missing and unreadable answer the same), any other failure "error". */
function statusOf(q: QueryLike): FileSourceStatus {
  if (q.isError) return isApiError(q.error, 404) ? "unavailable" : "error";
  return q.isPending ? "loading" : "ready";
}

/** An attachment's facts, from a message's `Attachment` or an Uploads row. */
interface AttachmentFacts {
  id: string;
  name: string;
  contentType: string;
  size: number;
  conversationId: string;
  messageId: string | null;
  /** The chat's title as the viewer sees it; null for the DM or when the opener did not know it. */
  title: string | null;
  /** API-relative large rendition (images with renditions only). */
  largeUrl: string | null;
}

function factsOf(a: Attachment | UploadItem): AttachmentFacts {
  if ("attachmentId" in a) {
    return {
      id: a.attachmentId,
      name: a.filename,
      contentType: a.contentType,
      size: a.size,
      conversationId: a.conversationId,
      messageId: a.messageId,
      title: a.conversationTitle,
      largeUrl: null,
    };
  }
  return {
    id: a.id,
    name: a.filename,
    contentType: a.contentType,
    size: a.size,
    conversationId: a.conversationId,
    messageId: a.messageId,
    title: null,
    largeUrl: a.largeUrl,
  };
}

const memoryFileQuery = (scopeId: string, path: string) => ({
  queryKey: memoryKeys.file(scopeId, path),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get(`/api/v1/memory/scopes/${encodeURIComponent(scopeId)}/file?path=${encodeURIComponent(path)}`, {
      schema: MemoryFile,
      signal,
    }),
  staleTime: 0,
});

const fetchMemoryFile = (qc: QueryClient, scopeId: string, path: string) =>
  qc.fetchQuery(memoryFileQuery(scopeId, path));

const fitsTextEdit = (name: string, size: number) => isTextFile(name) && size <= FILE_LIMITS.textEditMaxBytes;

// ---------------------------------------------------------------- the hook

/**
 * The source, editors and state of one file. An invalid locator (or a folder) is "unavailable" without a request; a
 * 404 from the root is "unavailable"; any other failure "error"; "loading" until the root answers.
 */
export function useFileSource(locator: FileLocator | null, seed?: FileSeed): FileSourceState {
  const qc = useQueryClient();
  const target = targetOf(locator);
  const root = target?.root ?? null;

  // ---- the root's own answers (each query runs only for its root)
  const personal = usePersonalAgents({ enabled: !!locator?.agentId || root === "attachment" });

  const memory = useMemoryFile(
    target?.root === "memory" ? target.scopeId : null,
    target?.root === "memory" ? target.path : null,
  );
  const scopes = useQuery({
    queryKey: memoryKeys.scopes,
    queryFn: ({ signal }) => api.get("/api/v1/memory/scopes", { schema: MemoryScopeList, signal }),
    enabled: root === "memory",
    retry: false,
  });
  const updateMemory = useUpdateMemoryFile();
  const updateMemoryRef = useRef(updateMemory.mutateAsync);
  updateMemoryRef.current = updateMemory.mutateAsync;

  const sandboxAgent = target?.root === "sandbox" ? target.agentId : null;
  const sandboxPath = target?.root === "sandbox" ? target.path : null;
  const sandboxText = useSandboxText(sandboxAgent, sandboxPath, { enabled: root === "sandbox" });
  const sandboxStatus = useSandboxStatus(sandboxAgent ?? "", { enabled: root === "sandbox", poll: false });

  const saved = useSavedFile(target?.root === "saved" ? target.id : null, { enabled: root === "saved" });

  const attachmentId = target?.root === "attachment" ? target.id : null;
  // Keyed by content, so an opener that rebuilds the same attachment each render keeps the editors stable.
  const seedJson = seed?.attachment ? JSON.stringify(seed.attachment) : null;
  const seedFacts = useMemo(() => {
    if (!attachmentId || !seedJson) return null;
    const facts = factsOf(JSON.parse(seedJson) as Attachment | UploadItem);
    return sameId(facts.id, attachmentId) ? facts : null;
  }, [seedJson, attachmentId]);
  const uploads = useUploads(locator?.agentId ?? null, "", {
    enabled: root === "attachment" && !seedFacts,
  });
  const listed = useMemo(() => {
    if (!attachmentId) return null;
    for (const page of uploads.data?.pages ?? []) {
      const row = page.items.find((i) => sameId(i.attachmentId, attachmentId));
      if (row) return factsOf(row);
    }
    return null;
  }, [uploads.data, attachmentId]);
  const facts = seedFacts ?? listed;
  // Not on the loaded pages yet: read the next one (the list is newest first, so an older file is further down).
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = uploads;
  const looking = root === "attachment" && !facts && hasNextPage && !isFetchingNextPage;
  useEffect(() => {
    if (looking) void fetchNextPage();
  }, [looking, fetchNextPage]);

  // ---- the agent the file belongs to
  const agentId = locator?.agentId ?? null;
  const seedAgent = seed?.agent;
  const [seedAgentId, seedAgentName, seedAgentOn] = [seedAgent?.id, seedAgent?.name, seedAgent?.enabled];
  const agent = useMemo<FileAgent | null>(() => {
    const own = agentId ? personal.data?.bots.find((b) => sameId(b.id, agentId)) : undefined;
    if (own) return { id: own.id, name: own.name, personal: true, enabled: own.status !== "disabled" };
    if (seedAgentId && seedAgentName !== undefined)
      return { id: seedAgentId, name: seedAgentName, personal: false, enabled: seedAgentOn === true };
    return null;
  }, [agentId, personal.data, seedAgentId, seedAgentName, seedAgentOn]);
  const agentName = agent?.name ?? "The agent";
  const hasPersonalAgent = (personal.data?.bots.length ?? 0) > 0;

  // ---- links (attachment and Saved images show from a short-lived link) and the HTML preview
  const nameForLink =
    root === "saved" ? (saved.data?.name ?? "") : root === "attachment" ? (facts?.name ?? "") : "";
  const wantsLink =
    (root === "saved" || (root === "attachment" && (!facts?.largeUrl || installedTransfer()))) &&
    viewerKindOf(nameForLink) === "image";
  const link = useFileLink(locator, { enabled: wantsLink });
  const mint = useMintPreview(locator && root !== "memory" ? fileRefOf(locator) : null);

  // ---- status
  let status: FileSourceStatus;
  if (!target || !locator) status = "unavailable";
  else if (target.root === "memory") status = statusOf(memory);
  else if (target.root === "sandbox") {
    const content = statusOf(sandboxText);
    const manage = statusOf(sandboxStatus);
    status =
      content !== "ready" ? content : manage === "unavailable" || manage === "loading" ? manage : "ready";
  } else if (target.root === "saved") status = statusOf(saved);
  else if (facts) status = "ready";
  else if (!locator.agentId) status = "unavailable";
  else if (uploads.isError || uploads.isPending) status = statusOf(uploads);
  else status = hasNextPage ? "loading" : "unavailable";

  // ---- the item, the source and the editors
  const memoryFile = target?.root === "memory" ? memory.data : undefined;
  const scopeLabel =
    target?.root === "memory"
      ? scopes.data?.scopes.find((s) => sameId(s.id, target.scopeId))?.label
      : undefined;
  const sandboxContent = target?.root === "sandbox" ? sandboxText.data : undefined;
  const canManageSandbox = sandboxStatus.data?.viewerCan.files === true;
  const savedFile = target?.root === "saved" ? saved.data : undefined;
  const { url: linkUrl } = useInstalledObjectUrl(wantsLink ? link.data?.url : undefined);

  const key = locatorKeyOf(locator);
  // `target` and `locator` are rebuilt every render; the memo follows their key instead (`key`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: target and locator are compared by `key`
  return useMemo<FileSourceState>(() => {
    const none: FileSourceState = { source: null, adapters: {}, status };
    if (status !== "ready" || !target || !locator) return none;

    switch (target.root) {
      case "memory": {
        if (!memoryFile) return none;
        const { scopeId, path } = target;
        const item = memoryItemOf({ locator, path, memoryFile, scopeLabel, agent });
        const editable = item.editable;
        const read = async (): Promise<FileText> => {
          const f = await fetchMemoryFile(qc, scopeId, path);
          return { text: f.content, version: f.version };
        };
        return {
          status,
          source: {
            item,
            readText: read,
            readBytes: async () => new Blob([(await read()).text], { type: "text/markdown" }),
          },
          adapters: editable
            ? {
                edit: memoryAdapter({
                  host: "files",
                  file: { id: memoryFile.id, scopeId: memoryFile.scopeId, path: memoryFile.path },
                  update: (v) => updateMemoryRef.current(v),
                  queryClient: qc,
                }),
              }
            : {},
        };
      }

      case "sandbox": {
        if (!sandboxContent) return none;
        const { agentId, path } = target;
        const name = baseName(path);
        const isText = sandboxContent.kind === "text";
        const editable = canManageSandbox && isText && fitsTextEdit(name, sandboxContent.size);
        const item: FileItem = {
          locator,
          name,
          size: sandboxContent.size,
          contentType:
            sandboxContent.kind === "image"
              ? sandboxContent.mimeType
              : isText
                ? "text/plain"
                : "application/octet-stream",
          viewerKind: viewerKindOf(name),
          version: sandboxContent.kind === "text" ? sandboxContent.version : null,
          location: ["Sandbox", ...foldersOf(path)],
          editable,
          canChange: canManageSandbox,
          readOnly: !canManageSandbox,
          agent,
        };
        const source: FileSource = {
          item,
          readText: async () => {
            const c = await fetchSandboxText(qc, agentId, path);
            if (c.kind !== "text") throw new Error("not a text file");
            return { text: c.text, version: c.version };
          },
          readBytes: () => fetchSandboxBytes(agentId, path),
        };
        if (item.viewerKind === "html" && mint) source.mintPreview = mint;
        return {
          status,
          source,
          adapters: editable ? { edit: sandboxAdapter({ agentId, path, agentName, queryClient: qc }) } : {},
        };
      }

      case "saved": {
        if (!savedFile) return none;
        const { id } = target;
        const linkPath = linkPathOf(locator) ?? "";
        const viewerKind = viewerKindOf(savedFile.name);
        const editable = fitsTextEdit(savedFile.name, savedFile.size);
        const item: FileItem = {
          locator,
          name: savedFile.name,
          size: savedFile.size,
          contentType: savedFile.contentType,
          viewerKind,
          version: savedFile.version,
          location: ["Uploads", "Saved", ...foldersOf(savedFile.folder)],
          editable,
          canChange: true,
          readOnly: false,
          agent,
          ...(viewerKind === "image" && linkUrl ? { previewUrl: linkUrl } : {}),
        };
        const source: FileSource = {
          item,
          readText: () => readSavedText(qc, id),
          readBytes: () => fetchLinkedBytes(linkPath),
        };
        if (viewerKind === "html" && mint) source.mintPreview = mint;
        return {
          status,
          source,
          adapters: editable
            ? { edit: savedAdapter({ savedFileId: id, name: savedFile.name, queryClient: qc }) }
            : {},
        };
      }

      case "attachment": {
        if (!facts) return none;
        const linkPath = linkPathOf(locator) ?? "";
        const viewerKind = viewerKindOf(facts.name);
        const title = facts.title ?? agent?.name ?? null;
        const previewUrl =
          viewerKind === "image"
            ? facts.largeUrl && !installedTransfer()
              ? `${getRuntimeConfig().apiUrl}${facts.largeUrl}`
              : linkUrl
            : undefined;
        const item: FileItem = {
          locator,
          name: facts.name,
          size: facts.size,
          contentType: facts.contentType,
          viewerKind,
          // An attachment never changes: its id is its version.
          version: facts.id,
          location: ["Uploads", title ? `In chats · from «${title}»` : "In chats"],
          editable: false,
          canChange: false,
          readOnly: false,
          agent,
          ...(facts.messageId
            ? {
                message: {
                  conversationId: facts.conversationId,
                  messageId: facts.messageId,
                  title: title ?? "",
                },
              }
            : {}),
          ...(previewUrl ? { previewUrl } : {}),
        };
        const source: FileSource = {
          item,
          readText: async () => ({
            text: await decodeText(await fetchLinkedBytes(linkPath)),
            version: facts.id,
          }),
          readBytes: () => fetchLinkedBytes(linkPath),
        };
        if (viewerKind === "html" && mint) source.mintPreview = mint;
        const copyable = hasPersonalAgent && fitsTextEdit(facts.name, facts.size);
        return {
          status,
          source,
          adapters: copyable
            ? {
                editCopy: attachmentCopyAdapter({
                  attachmentId: facts.id,
                  name: facts.name,
                  queryClient: qc,
                }),
              }
            : {},
        };
      }
    }
  }, [
    status,
    key,
    memoryFile,
    scopeLabel,
    sandboxContent,
    canManageSandbox,
    savedFile,
    facts,
    agent,
    agentName,
    hasPersonalAgent,
    linkUrl,
    mint,
    qc,
  ]);
}

/** A stable string per locator for memo dependencies. */
function locatorKeyOf(locator: FileLocator | null): string {
  return locator ? JSON.stringify([locator.root, locator.agentId, locator.ref]) : "";
}
