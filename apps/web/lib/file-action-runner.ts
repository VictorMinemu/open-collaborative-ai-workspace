"use client";

import {
  type Attachment,
  ChannelList,
  FILE_SENTENCES,
  type FileRef,
  type FileShareAccessRequest,
  MemoryFile,
  type MemoryFileMeta,
  MemoryScopeList,
  type PersonalAgentsResponse,
  PersonalAgentsResponse as PersonalAgentsSchema,
  type SandboxFileList,
  SandboxFileList as SandboxFileListSchema,
  type SavedFile,
  SavedFileList,
  type SendToChatRequest,
  type SendToChatResponse,
} from "@ocw/contracts";
import { type QueryClient, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast as sonner } from "sonner";
import { OFFLINE } from "@/components/files/dialog-shared";
import { REVIEW_FAILED } from "@/components/files/mark-reviewed-dialog";
import { fileNameError } from "@/components/files/rename-file-dialog";
import { memoryTargetError } from "@/components/files/save-to-memory-dialog";
import type { SendTarget } from "@/components/files/send-to-chat-dialog";
import { dockActions } from "@/components/shell/right-dock";
import { agentKeys } from "./agent-queries";
import { api, isApiError } from "./api";
import { chatKeys } from "./chat-queries";
import { handOffAttachment } from "./composer-handoff";
import {
  dispatchFileShare,
  FILE_REASONS,
  type FileActionId,
  type FileHostContext,
  type FileItem,
  type ShareIntent,
} from "./file-actions";
import {
  downloadFile,
  memoryRefParts,
  readFileText,
  useDeleteSavedFile,
  useMoveSandboxFile,
  useMoveSavedFile,
  useRenameSavedFile,
  useSaveToFiles,
  useSendToChat,
} from "./file-mutations";
import { fileKeys } from "./file-query-keys";
import { type FileLocator, filesPath } from "./file-refs";
import { inspectShare } from "./file-sharing-queries";
import { type FileViewerOpener, requestFileViewer } from "./file-viewer-request";
import { useOpenFileWindow } from "./file-window";
import { PATH_EXISTS } from "./memory-edit";
import {
  memoryKeys,
  useCreateMemoryFile,
  useDeleteMemoryFile,
  useEnsureMemoryScope,
  useMemoryFiles,
  useRenameMemoryFile,
} from "./memory-queries";
import { permalinkPath } from "./permalink";
import type { DockItem } from "./right-dock";
import { sandboxKeys, useDeleteSandboxPath } from "./sandbox-queries";
import { readLease, useShareScope } from "./shared-visibility";

/**
 * What each item of the file menu does (07.25-22; D-22, D-24, D-32, D-41, D-44; UI-SPEC § 10.2, § 11.4-11.9, § 12).
 * `createFileActionRunner` is the pure part (router, toast, dock, window, viewer request, handoff and every write are
 * injected); `useFileActionRunner` wires the real ones and the dialogs' data. Every act is a request the API decides
 * again: the runner only calls existing or contract routes and turns their refusals into plain sentences. Acts done in
 * a dialog reject with `new Error(sentence)` for the dialog to show inline (or with the raw API error, which the
 * dialog shows as its fallback or the offline sentence); acts without a dialog end in a toast.
 */

/** The menu items that open a dialog. */
export type FileDialogKind = "memory" | "send" | "rename" | "move" | "delete" | "review";

export type FileDialogState = { kind: FileDialogKind } | { kind: "share"; target: FileShareAccessRequest };

const DIALOG_IDS: ReadonlySet<FileActionId> = new Set<FileDialogKind>([
  "memory",
  "send",
  "rename",
  "move",
  "delete",
  "review",
]);

export interface RunnerToast {
  success(message: string, opts?: { action?: { label: string; onClick: () => void } }): void;
  error(message: string): void;
}

/** Every write and read the runner makes, one per root route. */
export interface FileOps {
  saveToFiles(body: { attachmentId: string }): Promise<SavedFile>;
  sendToChat(body: SendToChatRequest): Promise<SendToChatResponse>;
  renameSaved(id: string, name: string): Promise<unknown>;
  moveSaved(id: string, folder: string): Promise<unknown>;
  deleteSaved(id: string): Promise<unknown>;
  moveSandbox(from: string, to: string): Promise<unknown>;
  deleteSandbox(path: string): Promise<unknown>;
  /** The memory file's id and current version (rename and delete are conditional on it). */
  memoryFile(scopeId: string, path: string): Promise<{ id: string; version: number }>;
  renameMemory(v: { fileId: string; path: string; expectedVersion: number; from: string }): Promise<unknown>;
  deleteMemory(v: {
    fileId: string;
    scopeId: string;
    path: string;
    expectedVersion: number;
  }): Promise<unknown>;
  /** 07.26 D-17: clears the file's imported flag (`POST /memory/files/:id/reviewed`, owner only, audited). */
  markMemoryReviewed(fileId: string): Promise<unknown>;
  ensurePersonalScope(agentId: string): Promise<{ id: string }>;
  createMemoryFile(v: { scopeId: string; path: string; content: string }): Promise<unknown>;
  readText(item: FileItem): Promise<string>;
  download(item: FileItem): Promise<void>;
  copyText(text: string): Promise<void>;
}

export interface FileActionRunnerDeps {
  item: FileItem;
  ctx: FileHostContext;
  navigate(href: string): void;
  toast: RunnerToast;
  pinToDock(item: DockItem): void;
  openWindow(locator: FileLocator): void;
  requestViewer(locator: FileLocator, opener: FileViewerOpener): void;
  /** Focuses the open viewer's Ask field (once it is on screen). */
  focusAsk(): void;
  handOff(conversationId: string, attachment: Attachment): void;
  openDialog(kind: FileDialogKind): void;
  sharing?: ShareIntent | null | undefined;
  /** The channels the viewer is in (Go to message picks the channel or the DM permalink). */
  channelIds(): Promise<readonly string[]>;
  /** The viewer's first personal agent (Saved and memory open in an agent's Files view). */
  personalAgentId(): Promise<string | null>;
  /** The names already in the item's folder (the item's own included or not). */
  siblingNames(): readonly string[];
  /** The item's folder in its root ("" = the root; Saved needs it, the other roots read it from the ref). */
  folder: string;
  /** The root's name in the move dialog and the toasts ("Saved", "Personal", "Sandbox (/workspace)"). */
  rootLabel: string;
  /** Save to Files' pending flag; kept by the hook across renders. */
  saving?: { current: boolean };
  onSaving?(pending: boolean): void;
  ops: FileOps;
}

export interface FileActionRunnerActions {
  /** Runs a menu item. `opener` adds the focus target, the chat it was opened from and the attachment seed. */
  run(id: FileActionId, opener?: Partial<FileViewerOpener>): void;
  rename(name: string): Promise<void>;
  move(folder: string): Promise<void>;
  remove(): Promise<void>;
  /** Mark as reviewed, after its confirm dialog (07.26 D-17, U-11). */
  markReviewed(): Promise<void>;
  saveToMemory(target: { folder: string; name: string }): Promise<void>;
  sendTo(target: SendTarget): Promise<void>;
  validateName(name: string): string | null;
}

/** The permalink Go to message follows: the channel's when the viewer is in it, else the DM's (agent chats redirect). */
export function goToMessagePath(
  message: { conversationId: string; messageId: string },
  channelIds: readonly string[],
): string {
  const id = message.conversationId.toLowerCase();
  const channel = channelIds.some((c) => c.toLowerCase() === id);
  return permalinkPath({ id: message.conversationId, kind: channel ? "channel" : "dm" }, message.messageId);
}

/** The folder part of a root-relative path (`reports/q3.md` → `reports/`, `q3.md` → ``). */
export function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash + 1);
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The words for a folder in the toasts: "Saved", "Saved › contracts", "Personal › notes", "Sandbox", "reports". */
function folderWords(root: FileItem["locator"]["root"], rootLabel: string, folder: string): string {
  const parts = folder.split("/").filter(Boolean);
  if (root === "sandbox") return parts.length === 0 ? "Sandbox" : parts.join(" › ");
  return [rootLabel, ...parts].join(" › ");
}

/** "1 GB", "1.5 GB": the Saved limit in the quota sentence (binary units, as the server counts). */
function limitWords(bytes: unknown): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "1 GB";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}

/** The toast for a refused Save to Files (§ 10.2, § 12). */
function saveRefusalText(err: unknown): string {
  if (isApiError(err)) {
    if (err.isNetwork) return OFFLINE;
    if (err.code === "saved_files_full_bytes") {
      const max = (err.details as { maxBytes?: unknown } | null | undefined)?.maxBytes;
      return FILE_SENTENCES.saved_files_full_bytes.replace("{limit}", limitWords(max));
    }
    if (err.code === "saved_files_full_count") return FILE_SENTENCES.saved_files_full_count;
    if (err.status === 404 || err.code === "file_not_found") return FILE_SENTENCES.file_not_found;
  }
  return FILE_SENTENCES.save_failed;
}

const TAKEN_CODES = new Set(["saved_name_taken", "sandbox_target_exists", "memory_path_exists"]);

export function createFileActionRunner(deps: FileActionRunnerDeps): FileActionRunnerActions {
  const { item, ctx, toast, ops } = deps;
  const { locator } = item;
  const { root, ref } = locator;
  const saving = deps.saving ?? { current: false };
  const agentName = item.agent?.name ?? "the agent";

  /** The agent whose Files view opens Saved and memory files: the item's, when it is the viewer's own. */
  const ownAgent = async (): Promise<string | null> =>
    item.agent?.personal ? item.agent.id : await deps.personalAgentId().catch(() => null);

  /** A refusal of a dialog act as the sentence the dialog shows; unknown errors go through as they are. */
  const refusal = (err: unknown, kind: "rename" | "move" | "delete" | "send", target = ""): unknown => {
    if (!isApiError(err) || err.isNetwork) return err;
    if (err.status === 404 || err.code === "file_not_found") return new Error(FILE_SENTENCES.file_not_found);
    if (TAKEN_CODES.has(err.code)) {
      if (kind === "move")
        return new Error(`A file with this name is already in ${folderWords(root, deps.rootLabel, target)}.`);
      return new Error(root === "memory" ? PATH_EXISTS : FILE_SENTENCES.saved_name_taken);
    }
    if (err.code === "sandbox_update_pending" || err.code === "copy_not_supported") {
      return new Error(FILE_SENTENCES[err.code].replaceAll("{Agent}", agentName));
    }
    return err;
  };

  const open = (opener?: Partial<FileViewerOpener>) => {
    if (ctx.host === "files" && locator.agentId) {
      deps.navigate(filesPath(locator.agentId, root, ref));
      return;
    }
    deps.requestViewer(locator, {
      returnFocus: opener?.returnFocus ?? null,
      openedFrom: opener?.openedFrom ?? ctx.openedFrom,
      ...(opener?.attachment ? { attachment: opener.attachment } : {}),
    });
  };

  const save = async () => {
    if (saving.current || root !== "attachment") return;
    saving.current = true;
    deps.onSaving?.(true);
    try {
      const file = await ops.saveToFiles({ attachmentId: ref });
      const agentId = await ownAgent();
      const message = file.name === item.name ? "Saved to Files" : `Saved to Files as “${file.name}”`;
      toast.success(
        message,
        agentId
          ? { action: { label: "Open", onClick: () => deps.navigate(filesPath(agentId, "saved", file.id)) } }
          : undefined,
      );
    } catch (err) {
      toast.error(saveRefusalText(err));
    } finally {
      saving.current = false;
      deps.onSaving?.(false);
    }
  };

  const download = async () => {
    try {
      await ops.download(item);
    } catch (err) {
      toast.error(
        isApiError(err) && err.isNetwork ? OFFLINE : `Couldn't download “${item.name}”. Try again.`,
      );
    }
  };

  const copyPath = async () => {
    try {
      await ops.copyText(memoryRefParts(ref).path);
      toast.success("Path copied");
    } catch {
      toast.error("Couldn't copy the path.");
    }
  };

  const goToMessage = async () => {
    const message = item.message;
    if (!message) return;
    const ids = await deps.channelIds().catch(() => [] as readonly string[]);
    deps.navigate(goToMessagePath(message, ids));
  };

  /** The memory file's id and version, read fresh (rename and delete are conditional on the current version). */
  const memoryTarget = async () => {
    const { scopeId, path } = memoryRefParts(ref);
    const file = await ops.memoryFile(scopeId, path);
    return { scopeId, path, file };
  };

  /** Moves the file to `folder` + `name` in its own root. */
  const relocate = async (folder: string, name: string) => {
    switch (root) {
      case "saved":
        if (name !== item.name) await ops.renameSaved(ref, name);
        else await ops.moveSaved(ref, folder);
        return;
      case "sandbox":
        await ops.moveSandbox(ref, `${folder}${name}`);
        return;
      case "memory": {
        const { path, file } = await memoryTarget();
        await ops.renameMemory({
          fileId: file.id,
          path: `${folder}${name}`,
          expectedVersion: file.version,
          from: path,
        });
        return;
      }
      case "attachment":
        throw new Error(FILE_REASONS.partOfMessage);
    }
  };

  /** The item's folder in its root (Saved from the caller, the others from the ref). */
  const currentFolder = () => {
    if (root === "sandbox") return parentOf(ref);
    if (root === "memory") return parentOf(memoryRefParts(ref).path);
    return deps.folder;
  };

  /** The route ref of the item's folder: "" for a root, `folder/` for a folder, the scope (with its folder) in memory. */
  const folderRef = () => {
    if (root !== "memory") return currentFolder();
    const { scopeId } = memoryRefParts(ref);
    const folder = currentFolder();
    return folder ? `${scopeId}/${folder}` : scopeId;
  };

  return {
    run(id, opener) {
      if (DIALOG_IDS.has(id)) {
        deps.openDialog(id as FileDialogKind);
        return;
      }
      switch (id) {
        case "open":
          open(opener);
          return;
        case "panel":
          if (locator.agentId) deps.pinToDock({ kind: "file", root, ref, agentId: locator.agentId });
          return;
        case "window":
          deps.openWindow(locator);
          return;
        case "go":
          void goToMessage();
          return;
        case "download":
          void download();
          return;
        case "ask":
          if (!ctx.inViewer) open(opener);
          deps.focusAsk();
          return;
        case "save":
          void save();
          return;
        case "share":
          dispatchFileShare(item, deps.sharing);
          return;
        case "copy-path":
          void copyPath();
          return;
      }
    },

    async rename(name) {
      try {
        await relocate(currentFolder(), name);
      } catch (err) {
        throw refusal(err, "rename");
      }
      toast.success(`Renamed to “${name}”`);
    },

    async move(folder) {
      try {
        await relocate(folder, item.name);
      } catch (err) {
        throw refusal(err, "move", folder);
      }
      toast.success(`Moved to ${folderWords(root, deps.rootLabel, folder)}`);
    },

    async remove() {
      try {
        switch (root) {
          case "saved":
            await ops.deleteSaved(ref);
            break;
          case "sandbox":
            await ops.deleteSandbox(ref);
            break;
          case "memory": {
            const { scopeId, path, file } = await memoryTarget();
            await ops.deleteMemory({ fileId: file.id, scopeId, path, expectedVersion: file.version });
            break;
          }
          case "attachment":
            throw new Error(FILE_REASONS.partOfMessage);
        }
      } catch (err) {
        throw refusal(err, "delete");
      }
      toast.success(`Deleted “${item.name}”`);
      // § 11.9: deleted from its own viewer in Files, the file leaves the URL; its folder opens (the empty pane from
      // 768, the folder's level on a phone). A row's menu may sit beside another open file, so it stays where it is.
      if (ctx.host === "files" && ctx.inViewer && locator.agentId) {
        deps.navigate(filesPath(locator.agentId, root, folderRef()));
      }
    },

    async markReviewed() {
      try {
        if (root !== "memory") throw new Error(REVIEW_FAILED);
        const { file } = await memoryTarget();
        await ops.markMemoryReviewed(file.id);
      } catch (err) {
        if (isApiError(err) && err.isNetwork) throw new Error(OFFLINE);
        if (isApiError(err) && (err.status === 404 || err.code === "file_not_found")) {
          throw new Error(FILE_SENTENCES.file_not_found);
        }
        throw new Error(REVIEW_FAILED);
      }
      toast.success("Marked as reviewed");
    },

    async saveToMemory({ folder, name }) {
      const agentId = await ownAgent();
      if (!agentId) throw new Error(FILE_REASONS.saveNoAgent);
      const scope = await ops.ensurePersonalScope(agentId);
      const content = await ops.readText(item);
      const path = `${folder}${name}`;
      await ops.createMemoryFile({ scopeId: scope.id, path, content });
      toast.success(`Saved to your memory as “${path}”`, {
        action: {
          label: "Open",
          onClick: () => deps.navigate(filesPath(agentId, "memory", `${scope.id}/${path}`)),
        },
      });
    },

    async sendTo(target) {
      const fileRef: FileRef | null =
        root === "attachment"
          ? { root: "attachment", attachmentId: ref }
          : root === "saved"
            ? { root: "saved", savedFileId: ref }
            : null;
      if (!fileRef) throw new Error(root === "memory" ? FILE_REASONS.sendMemory : FILE_REASONS.sendSandbox);
      let copy: SendToChatResponse;
      try {
        copy = await ops.sendToChat({ ref: fileRef, conversationId: target.conversationId });
      } catch (err) {
        throw refusal(err, "send");
      }
      deps.handOff(target.conversationId, copy.attachment);
      const c = encodeURIComponent(target.conversationId);
      deps.navigate(
        target.kind === "agent_chat"
          ? `/agent/c/${c}`
          : target.kind === "channel"
            ? `/chat/${c}`
            : `/chat/dm/${c}`,
      );
    },

    validateName(name) {
      const siblings = deps.siblingNames().filter((n) => n.normalize("NFC") !== item.name.normalize("NFC"));
      if (root === "memory") {
        const err = memoryTargetError(currentFolder(), name);
        if (err) return err;
        const key = name.normalize("NFC");
        return siblings.some((n) => n.normalize("NFC") === key) ? PATH_EXISTS : null;
      }
      return fileNameError(name, siblings);
    },
  };
}

// ---------------------------------------------------------------- the hook

export interface FileActionRunner extends FileActionRunnerActions {
  dialog: FileDialogState | null;
  sharing?: ShareIntent | null | undefined;
  closeDialog(): void;
  /** Save to memory: the folders of the viewer's Personal scope with this agent. */
  memoryFolders: readonly string[];
  /** Move: the folders of the item's own root only (F2). */
  moveFolders: readonly string[];
  /** The root's name in the move dialog ("Saved", the memory scope's label, "Sandbox (/workspace)"). */
  rootLabel: string;
  /** The item's folder now ("" = the root). */
  currentFolder: string;
  /** A sandbox folder opened in the move dialog's picker: its children load. */
  expandFolder(folder: string): void;
  /** The memory scope's label (the delete dialog's words). */
  scopeLabel: string | null;
  /** Save to Files is running. */
  saving: boolean;
}

/** Every folder above each path, `/`-ended (`a/b/c.md` → `a/`, `a/b/`). */
function foldersOf(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) out.add(`${parts.slice(0, i).join("/")}/`);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

const sandboxFolderQuery = (agentId: string, path: string) => ({
  queryKey: sandboxKeys.list(agentId, path),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get(`/api/v1/agents/${encodeURIComponent(agentId)}/sandbox/files?${new URLSearchParams({ path })}`, {
      schema: SandboxFileListSchema,
      signal,
    }),
  retry: false,
});

async function cachedOrFetched<T>(
  qc: QueryClient,
  queryKey: readonly unknown[],
  path: string,
  schema: { parse(data: unknown): T },
): Promise<T> {
  const cached = qc.getQueryData<T>(queryKey);
  if (cached) return cached;
  return qc.fetchQuery({
    queryKey,
    queryFn: ({ signal }) => api.get(path, { schema, signal }),
    staleTime: 30_000,
  });
}

/**
 * Clears a memory file's imported flag (07.26 D-17): `POST /api/v1/memory/files/:id/reviewed` answers the file, then
 * the scope's list and the file refresh (badge and strip leave once the new answer arrives, after the dialog closed).
 */
export async function markMemoryFileReviewed(qc: QueryClient, fileId: string): Promise<MemoryFile> {
  const file = await api.post(`/api/v1/memory/files/${encodeURIComponent(fileId)}/reviewed`, {
    schema: MemoryFile,
  });
  void qc.invalidateQueries({ queryKey: memoryKeys.files(file.scopeId) });
  void qc.invalidateQueries({ queryKey: memoryKeys.file(file.scopeId, file.path) });
  return file;
}

/** Focuses the viewer's Ask field once it is on screen (the viewer may still be opening). */
export function focusAskField(): void {
  let tries = 0;
  const attempt = () => {
    const field = document.querySelector<HTMLElement>('[data-testid="ask-input"]');
    if (field) {
      field.focus();
      return;
    }
    if (++tries < 30) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
}

/**
 * The runner for one file in one place, with the real router, toasts, dock, window, viewer request, handoff and
 * routes, and the data its dialogs show (loaded only while a dialog that needs it is open).
 */
export function useFileActionRunner(item: FileItem, ctx: FileHostContext, inspect = false): FileActionRunner {
  const router = useRouter();
  const qc = useQueryClient();
  const openWindow = useOpenFileWindow();
  const [dialog, setDialog] = useState<FileDialogState | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [expanded, setExpanded] = useState<string[]>([]);

  const { root, ref, agentId } = item.locator;
  const sandboxAgent = agentId ?? "";
  const sharing = useShareIntent(item, inspect, (target) => setDialog({ kind: "share", target }));

  const saveToFiles = useSaveToFiles();
  const sendToChat = useSendToChat();
  const renameSaved = useRenameSavedFile();
  const moveSaved = useMoveSavedFile();
  const deleteSaved = useDeleteSavedFile();
  const moveSandbox = useMoveSandboxFile(sandboxAgent);
  const deleteSandbox = useDeleteSandboxPath(sandboxAgent);
  const renameMemory = useRenameMemoryFile();
  const deleteMemory = useDeleteMemoryFile();
  const ensureScope = useEnsureMemoryScope();
  const createMemory = useCreateMemoryFile();

  const kind = dialog?.kind ?? null;
  const naming = kind === "rename" || kind === "move";
  const memoryScopeId = root === "memory" ? memoryRefParts(ref).scopeId : null;
  const ownAgentId = item.agent?.personal ? item.agent.id : null;

  // The memory scopes: the item's scope label, and the Personal scope with this agent for Save to memory.
  const needScopes = kind === "memory" || (root === "memory" && kind !== null);
  const scopes = useQuery({
    queryKey: memoryKeys.scopes,
    queryFn: ({ signal }) => api.get("/api/v1/memory/scopes", { schema: MemoryScopeList, signal }),
    enabled: needScopes,
    retry: false,
  });
  const scopeLabel =
    (memoryScopeId &&
      scopes.data?.scopes.find((s) => s.id.toLowerCase() === memoryScopeId.toLowerCase())?.label) ||
    null;
  const personalAgents = qc.getQueryData<PersonalAgentsResponse>(agentKeys.personal);
  const memoryAgent = ownAgentId ?? personalAgents?.bots[0]?.id ?? null;
  const personalScope =
    memoryAgent === null
      ? undefined
      : scopes.data?.scopes.find(
          (s) => s.kind === "personal" && s.agentId?.toLowerCase() === memoryAgent.toLowerCase(),
        );
  const personalFiles = useMemoryFiles(kind === "memory" ? (personalScope?.id ?? null) : null);
  const scopeFiles = useMemoryFiles(naming && root === "memory" ? memoryScopeId : null);

  // Saved: the viewer's list (the item's folder, its siblings and the folders to move to).
  const savedList = useQuery({
    queryKey: fileKeys.saved,
    queryFn: ({ signal }) => api.get("/api/v1/me/saved-files", { schema: SavedFileList, signal }),
    enabled: root === "saved" && kind !== null,
    retry: false,
  });
  const savedItems = savedList.data?.items ?? [];
  const savedSelf = savedItems.find((f) => f.id.toLowerCase() === ref.toLowerCase());

  // Sandbox: the item's folder (siblings), the workspace root and the folders opened in the picker.
  const sandboxParent = root === "sandbox" ? parentOf(ref).replace(/\/$/, "") : "";
  const sandboxPaths =
    root === "sandbox" && naming && agentId ? [...new Set([sandboxParent, "", ...expanded])] : [];
  const sandboxLists = useQueries({
    queries: sandboxPaths.map((p) => sandboxFolderQuery(sandboxAgent, p)),
    combine: (results) => results.map((r) => r.data),
  });

  const memoryPaths = (files: readonly MemoryFileMeta[] | undefined) => (files ?? []).map((f) => f.path);
  const currentFolder =
    root === "sandbox"
      ? parentOf(ref)
      : root === "memory"
        ? parentOf(memoryRefParts(ref).path)
        : root === "saved"
          ? (savedSelf?.folder ?? "")
          : "";

  const siblingNames = (): string[] => {
    switch (root) {
      case "saved":
        return savedItems.filter((f) => f.folder === currentFolder).map((f) => f.name);
      case "sandbox": {
        const list = sandboxLists[0] as SandboxFileList | undefined;
        return list?.entries.map((e) => e.name) ?? [];
      }
      case "memory":
        return memoryPaths(scopeFiles.data?.files)
          .filter((p) => parentOf(p) === currentFolder)
          .map(baseName);
      case "attachment":
        return [];
    }
  };

  const moveFolders: string[] =
    root === "saved"
      ? foldersOf(savedItems.map((f) => `${f.folder}${f.name}`))
      : root === "memory"
        ? foldersOf(memoryPaths(scopeFiles.data?.files))
        : root === "sandbox"
          ? [
              ...new Set(
                sandboxLists.flatMap(
                  (l) =>
                    (l as SandboxFileList | undefined)?.entries
                      .filter((e) => e.kind === "dir")
                      .map((e) => `${e.path}/`) ?? [],
                ),
              ),
            ].sort((a, b) => a.localeCompare(b))
          : [];
  const memoryFolders = foldersOf(memoryPaths(personalFiles.data?.files));
  const rootLabel =
    root === "saved"
      ? "Saved"
      : root === "sandbox"
        ? "Sandbox (/workspace)"
        : root === "memory"
          ? (scopeLabel ?? "Memory")
          : "";

  const deps: FileActionRunnerDeps = {
    item,
    ctx,
    navigate: (href) => router.push(href),
    toast: {
      success: (message, opts) =>
        void sonner.success(message, opts?.action ? { action: opts.action } : undefined),
      error: (message) => void sonner.error(message),
    },
    pinToDock: (dock) => dockActions.pin(dock),
    openWindow,
    requestViewer: requestFileViewer,
    focusAsk: focusAskField,
    handOff: handOffAttachment,
    openDialog: (k) => setDialog({ kind: k }),
    sharing,
    channelIds: async () =>
      (await cachedOrFetched(qc, chatKeys.channels, "/api/v1/channels", ChannelList)).channels.map(
        (c) => c.id,
      ),
    personalAgentId: async () =>
      (await cachedOrFetched(qc, agentKeys.personal, "/api/v1/agents/personal", PersonalAgentsSchema)).bots[0]
        ?.id ?? null,
    siblingNames,
    folder: currentFolder,
    rootLabel: root === "memory" ? (scopeLabel ?? "Memory") : rootLabel,
    saving: savingRef,
    onSaving: setSaving,
    ops: {
      saveToFiles: (body) => saveToFiles.mutateAsync(body),
      sendToChat: (body) => sendToChat.mutateAsync(body),
      renameSaved: (id, name) => renameSaved.mutateAsync({ id, name }),
      moveSaved: (id, folder) => moveSaved.mutateAsync({ id, folder }),
      deleteSaved: (id) => deleteSaved.mutateAsync(id),
      moveSandbox: (from, to) => moveSandbox.mutateAsync({ from, to }),
      deleteSandbox: async (path) => {
        await deleteSandbox.mutateAsync({ path, folder: false });
        void qc.invalidateQueries({ queryKey: sandboxKeys.all(sandboxAgent) });
      },
      memoryFile: async (scopeId, path) => {
        const file = await qc.fetchQuery({
          queryKey: memoryKeys.file(scopeId, path),
          queryFn: ({ signal }) =>
            api.get(
              `/api/v1/memory/scopes/${encodeURIComponent(scopeId)}/file?${new URLSearchParams({ path })}`,
              { schema: MemoryFile, signal },
            ),
          staleTime: 0,
        });
        return { id: file.id, version: file.version };
      },
      renameMemory: (v) => renameMemory.mutateAsync(v),
      deleteMemory: (v) => deleteMemory.mutateAsync(v),
      markMemoryReviewed: (fileId) => markMemoryFileReviewed(qc, fileId),
      ensurePersonalScope: (id) => ensureScope.mutateAsync({ kind: "personal", agentId: id }),
      createMemoryFile: (v) => createMemory.mutateAsync(v),
      readText: readFileText,
      download: downloadFile,
      copyText: (text) => navigator.clipboard.writeText(text),
    },
  };
  const actions = createFileActionRunner(deps);

  const closeDialog = useCallback(() => {
    setDialog(null);
    setExpanded([]);
  }, []);
  const expandFolder = useCallback((folder: string) => {
    const path = folder.replace(/\/$/, "");
    setExpanded((prev) => (prev.includes(path) ? prev : [...prev, path]));
  }, []);

  return {
    ...actions,
    sharing,
    dialog,
    closeDialog,
    memoryFolders,
    moveFolders,
    rootLabel,
    currentFolder,
    expandFolder,
    scopeLabel,
    saving,
  };
}

/** Opening a menu authorizes no act. A check belongs to exactly this session,
 * source and opening. Closing cancels it and the dialog resolves the target anew. */
function useShareIntent(
  item: FileItem,
  open: boolean,
  show: (target: FileShareAccessRequest) => void,
): ShareIntent | null | undefined {
  const qc = useQueryClient(),
    who = useShareScope();
  const { root, ref } = item.locator;
  const key =
    who && open && !item.deleted && root !== "sandbox"
      ? JSON.stringify([who, root, ref, item.version])
      : null;
  const [current, setCurrent] = useState<{ key: string; target: FileShareAccessRequest }>();
  useEffect(() => {
    setCurrent(undefined);
    if (!key) return;
    const { signal, release } = readLease(qc);
    const check = async () => {
      let target: FileShareAccessRequest;
      if (root === "saved") target = { ref: { root, savedFileId: ref } };
      else if (root === "attachment") target = { ref: { root, attachmentId: ref } };
      else if (root === "memory") {
        const { scopeId, path } = memoryRefParts(ref);
        const file = await api.get(
          `/api/v1/memory/scopes/${encodeURIComponent(scopeId)}/file?${new URLSearchParams({ path })}`,
          { schema: MemoryFile, signal },
        );
        target = { ref: { root, fileId: file.id } };
      } else return;
      const eligible = await inspectShare(target, signal);
      if (eligible && !signal.aborted) setCurrent({ key, target: eligible });
    };
    void check().catch(() => {
      if (!signal.aborted) setCurrent(undefined);
    });
    return release;
  }, [key, qc, root, ref]);
  if (!key) return;
  return current?.key === key ? { target: current.target, open: show, memoryRef: ref } : null;
}
