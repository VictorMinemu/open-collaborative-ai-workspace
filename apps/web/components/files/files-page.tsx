"use client";

import {
  MEMORY_ROOT_FILE,
  type MemoryFileMeta,
  MemoryScopeList,
  type PersonalAgent,
  type SandboxFileEntry,
  SandboxFileList,
  type SandboxStatusView,
  type SavedQuota,
  viewerKindOf,
} from "@ocw/contracts";
import { type QueryClient, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Ellipsis, FileWarning, Folder, Users } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import { AgentPagePane } from "@/components/agent/agent-page-pane";
import type { AgentRoute } from "@/components/agent/model";
import { agentPath } from "@/components/agent/model";
import type { LightboxImage, LightboxMenu } from "@/components/chat/attachments/lightbox";
import { EmptyState } from "@/components/common/empty-state";
import type { TreeOpenVia } from "@/components/common/tree-row";
import { useModule } from "@/components/shell/module-gate";
import { dockActions, useRightDock } from "@/components/shell/right-dock";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsDesktop } from "@/hooks/use-media-query";
import { api, isApiError } from "@/lib/api";
import { useUpdateBotCapabilities } from "@/lib/capability-queries";
import { useFileActionRunner } from "@/lib/file-action-runner";
import { askTarget, type FileHostContext, type FileItem, fileActions } from "@/lib/file-actions";
import { cardFromQuery, cardHref, isCardRoot, useCardRoots } from "@/lib/file-card-queries";
import { decodeFileRoute, type FileLocator, type FileRootKey, filesPath, locatorKey } from "@/lib/file-refs";
import { useFileSource } from "@/lib/file-sources";
import {
  fetchSandboxBytes,
  useSavedFiles,
  useSavedFilesLive,
  useSavedQuota,
  useUploads,
} from "@/lib/files-queries";
import {
  buildFilesTree,
  FILES_HOME_ID,
  FILES_TREE_DEFAULT_EXPANDED,
  type FilesLevel,
  type FilesNode,
  type FilesSandboxState,
  type FilesSearchResult,
  type FilesTreeInput,
  type FilesTreeModel,
  fileShortDate,
  filesLevel,
  recentDocs,
} from "@/lib/files-tree";
import { keptQuery, keptStatus, refusedRead } from "@/lib/kept-query";
import { memoryKeys, useMemoryFilesByScope } from "@/lib/memory-queries";
import type { DockItem } from "@/lib/right-dock";
import {
  downloadSandboxFile,
  FILES_REFRESH_MS,
  sandboxKeys,
  useSandboxLifecycle,
  useSandboxStatus,
} from "@/lib/sandbox-queries";
import { sandboxStartError } from "@/lib/sandbox-words";
import { useOfferFile } from "@/lib/use-open-context";
import { cn } from "@/lib/utils";
import { AskAboutFile } from "./ask-about-file";
import { CardBody, CardRowMenu, EmptyCardRoot } from "./card-body";
import { FileActionDialogs, FileActionMenu } from "./file-action-menu";
import { FileViewer } from "./file-viewer";
import { FilesLevelList } from "./files-level-list";
import { FilesSearch } from "./files-search";
import { type FilesRowAction, FilesTree, filesNodeIcon } from "./files-tree";
import type { LoadedGallery } from "./image-body";
import { NewSavedNote } from "./new-saved-note";
import { RootPanel, type RootPanelState, rootPanelHasContent } from "./root-panel";
import { SavedQuotaLine } from "./saved-quota-line";
import { ShareFolder } from "./share-folder";

/**
 * The Files page of a personal agent (Phase 07.25, D-01, D-02, D-04, D-40; UI-SPEC § Routes, § 2, § 3.3.1): one view
 * over Memory, Sandbox and Uploads (In chats, Saved), every file at a stable URL, opened in the shared `FileViewer` with
 * the shared `FileActionMenu` and the Ask composer.
 *
 * - Each root is read only through its own module's hooks; a root that does not answer the viewer is absent (the memory
 *   module off, the sandbox status 404), and one that fails says so in its own rows while the others render (F2).
 * - The URL is the state: `/agent/<botId>/files[/<root>[/<ref…>]]` names what is open. Refs are untrusted: they are
 *   decoded with `decodeFileRoute` and a malformed one is the "This file isn't available" state, never a request. The
 *   server decides every read (T-0725-30-I).
 * - Layout by the page's own width (D-40): two panes from a 640 px column (`@container/files`), the tree or the open file
 *   in place below that, and one level per screen below a 768 px viewport (back links name their parent and route there,
 *   never through the history).
 */

type FilesRoute = Extract<AgentRoute, { kind: "files" }>;

/** What the URL names once the tree has placed it. */
export type FilesView =
  | { kind: "home" }
  | { kind: "root"; root: FileRootKey }
  | { kind: "folder"; locator: FileLocator }
  | { kind: "file"; locator: FileLocator }
  /** A sandbox ref that is a valid file and a valid folder; its parent's listing decides. */
  | { kind: "pending"; file: FileLocator; folder: FileLocator }
  | { kind: "unavailable" };

const sameId = (a: string | null | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();
const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** The most images one lightbox reads from a folder (each is a request when it opens). */
export const FOLDER_GALLERY_MAX = 24;

/**
 * The images of a sandbox file's folder its lightbox steps through (UI-SPEC § 8): the listing's raster images (by name,
 * as the viewer decides: an SVG is code) in the listing's order, at most `max` of them in a window around the open
 * one. Empty when the folder is not listed or the open file is not one of its images.
 */
export function folderImages(
  entries: readonly SandboxFileEntry[] | undefined,
  path: string,
  max = FOLDER_GALLERY_MAX,
): SandboxFileEntry[] {
  const images = (entries ?? []).filter((e) => e.kind === "file" && viewerKindOf(e.name) === "image");
  const index = images.findIndex((e) => e.path === path);
  if (index < 0) return [];
  const start = Math.max(0, Math.min(index - Math.floor(max / 2), images.length - max));
  return images.slice(start, start + max);
}

/**
 * Reads a folder's images for the lightbox when it opens (never before): each through the API's download route as a
 * local object URL (the Sandbox tab's rule), the open one reusing the viewer's own. An image that fails to read is left
 * out. `release` revokes the URLs made here.
 */
async function readFolderGallery(
  agentId: string,
  entries: readonly SandboxFileEntry[],
  openPath: string,
  current: LightboxImage,
): Promise<LoadedGallery | null> {
  const urls: string[] = [];
  const read = await Promise.all(
    entries.map(async (e): Promise<LightboxImage | null> => {
      const sized = e.size === null ? {} : { size: e.size };
      const download = () => void downloadSandboxFile(agentId, e.path, e.name).catch(() => {});
      if (e.path === openPath) return { ...current, id: e.path, ...sized, onDownload: download };
      try {
        const src = URL.createObjectURL(await fetchSandboxBytes(agentId, e.path));
        urls.push(src);
        return { id: e.path, name: e.name, src, ...sized, onDownload: download };
      } catch {
        return null;
      }
    }),
  );
  const images = read.filter((image): image is LightboxImage => image !== null);
  return {
    images,
    index: Math.max(
      0,
      images.findIndex((image) => image.id === openPath),
    ),
    release: () => {
      for (const url of urls) URL.revokeObjectURL(url);
    },
  };
}

/**
 * The view a Files route names (UI-SPEC § Routes). Next drops a URL's trailing slash, so a folder arrives without it:
 * a ref that is only valid as a folder is one, and a ref valid both ways (a sandbox path, a Saved id) is placed by the tree
 * (`nodes`), else, once its parent has answered (`settled`), it is the file (the read decides), else it waits
 * (`pending`). Anything malformed is `unavailable`.
 */
export function filesView(
  botId: string,
  route: Pick<FilesRoute, "root" | "ref">,
  nodes?: ReadonlyMap<string, FilesNode>,
  settled?: (file: FileLocator) => boolean,
): FilesView {
  if (route.root === null) return route.ref.length === 0 ? { kind: "home" } : { kind: "unavailable" };
  const asIs = decodeFileRoute(botId, route.root, route.ref);
  if (asIs?.root && !asIs.locator) return { kind: "root", root: asIs.root };
  if (asIs?.locator && asIs.folder) return { kind: "folder", locator: asIs.locator };
  const last = route.ref.at(-1);
  const asFolder =
    last !== undefined && last !== "" ? decodeFileRoute(botId, route.root, [...route.ref, ""]) : null;
  const file = asIs?.locator ?? null;
  const folder = asFolder?.locator ?? null;
  if (!file && !folder) return { kind: "unavailable" };
  if (!file && folder) return { kind: "folder", locator: folder };
  if (file && !folder) return { kind: "file", locator: file };
  if (!file || !folder) return { kind: "unavailable" };
  if (nodes?.get(`${folder.root}:${folder.ref}`)) return { kind: "folder", locator: folder };
  if (nodes?.get(`${file.root}:${file.ref}`)) return { kind: "file", locator: file };
  // The parent answered and holds neither: the file read decides (missing is "isn't available").
  if (settled?.(file)) return { kind: "file", locator: file };
  return { kind: "pending", file, folder };
}

/** The tree rows a view needs open to show what it names (its root, groups and folders). */
export function revealIds(view: FilesView, savedFolder?: string): string[] {
  const prefixes = (prefix: string, path: string, withLast: boolean) => {
    const parts = path.split("/").filter(Boolean);
    const upto = withLast ? parts.length : parts.length - 1;
    return parts.slice(0, Math.max(0, upto)).map((_, i) => `${prefix}${parts.slice(0, i + 1).join("/")}/`);
  };
  if (view.kind === "root") {
    if (view.root === "memory") return ["root:memory"];
    if (view.root === "sandbox") return ["root:sandbox"];
    return ["root:uploads", view.root === "saved" ? "group:saved" : "group:attachment"];
  }
  const locator =
    view.kind === "file" || view.kind === "folder"
      ? view.locator
      : view.kind === "pending"
        ? view.file
        : null;
  if (!locator) return [];
  const folder = view.kind === "folder";
  switch (locator.root) {
    case "memory": {
      const slash = locator.ref.indexOf("/");
      const scope = locator.ref.slice(0, slash);
      const path = locator.ref.slice(slash + 1);
      return ["root:memory", `memory:${scope}/`, ...prefixes(`memory:${scope}/`, path, folder)];
    }
    case "sandbox":
      return ["root:sandbox", ...prefixes("sandbox:", locator.ref, folder)];
    case "attachment":
      return ["root:uploads", "group:attachment"];
    case "saved": {
      const path = folder ? locator.ref : (savedFolder ?? "");
      return ["root:uploads", "group:saved", ...prefixes("saved:", path, true)];
    }
  }
}

/** The tree node a file or folder view selects (`aria-current`), else null. */
function nodeIdOf(view: FilesView): string | null {
  if (view.kind !== "file" && view.kind !== "folder") return null;
  return `${view.locator.root}:${view.locator.ref}`;
}

/** The phone level a view shows (`null`: level 0). `?level=uploads` opens the Uploads level, which has no ref. */
export function phoneLevelId(view: FilesView, levelParam: string | null): string | null {
  switch (view.kind) {
    case "home":
      return levelParam === "uploads" ? "root:uploads" : null;
    case "root":
      return {
        memory: "root:memory",
        sandbox: "root:sandbox",
        attachment: "group:attachment",
        saved: "group:saved",
      }[view.root];
    case "folder":
      return `${view.locator.root}:${view.locator.ref}`;
    default:
      return null;
  }
}

/** The route of a phone level (a root, group, scope or folder), without the trailing slash Next would drop. */
export function levelHref(botId: string, model: FilesTreeModel, nodeId: string | null): string {
  if (nodeId === null || nodeId === FILES_HOME_ID) return filesPath(botId);
  switch (nodeId) {
    case "root:memory":
      return filesPath(botId, "memory");
    case "root:sandbox":
      return filesPath(botId, "sandbox");
    case "root:uploads":
      return `${filesPath(botId)}?level=uploads`;
    case "group:attachment":
      return filesPath(botId, "attachment");
    case "group:saved":
      return filesPath(botId, "saved");
  }
  const node = model.nodes.get(nodeId);
  if (!node || node.root === "uploads") return filesPath(botId);
  if (isCardRoot(node.root))
    return (
      filesPath(botId) +
      "?root=" +
      node.root +
      (node.kind === "folder" ? "&folder=" + encodeURIComponent(node.ref) : "")
    );

  return filesPath(botId, node.root, node.ref.replace(/\/$/u, ""));
}

/** The level a file sits in: its node's parent when the tree holds it, else what its ref says. */
function parentLevelOf(model: FilesTreeModel, locator: FileLocator): { id: string; label: string } {
  const node = model.nodes.get(`${locator.root}:${locator.ref}`);
  const parent = node?.parent ? model.nodes.get(node.parent) : undefined;
  if (parent) return { id: parent.id, label: parent.label };
  const folders = locator.ref.split("/").slice(0, -1);
  switch (locator.root) {
    case "memory":
      return folders.length > 1
        ? { id: `memory:${folders.join("/")}/`, label: folders.at(-1) ?? "Memory" }
        : { id: `memory:${folders[0]}/`, label: "Memory" };
    case "sandbox":
      return folders.length > 0
        ? { id: `sandbox:${folders.join("/")}/`, label: folders.at(-1) ?? "Sandbox" }
        : { id: "root:sandbox", label: "Sandbox" };
    case "attachment":
      return { id: "group:attachment", label: "In chats" };
    case "saved":
      return { id: "group:saved", label: "Saved" };
  }
}

/** The sandbox as the tree shows it, from the status the API answers (D-31). */
export function sandboxStateOf(view: Pick<SandboxStatusView, "state" | "stopReason">): FilesSandboxState {
  switch (view.state) {
    case "running":
      return "running";
    case "starting":
      return "starting";
    case "absent":
      return "absent";
    case "disk_full":
      return "disk_full";
    case "unavailable":
      return "error";
    default:
      return view.stopReason === "disk_full" ? "disk_full" : "stopped";
  }
}

/** The sandbox panel's words for the tree's state (UI-SPEC § 2.3); `off` says which switch (`status.blocked`). */
const PANEL_OF: Readonly<Record<Exclude<FilesSandboxState, "off">, RootPanelState>> = {
  running: "running",
  stopped: "asleep",
  starting: "starting",
  timeout: "timeout",
  absent: "absent",
  disk_full: "full",
  error: "error",
};

/** Panels that already say why the list is empty: on a phone, with the panel right above it, the row would repeat it. */
const PANEL_EXPLAINS: ReadonlySet<RootPanelState> = new Set([
  "starting",
  "timeout",
  "absent",
  "error",
  "bot_off",
  "org_off",
  "killed",
]);
/** Those with their own Try again; under any other panel a row's Try again stays. */
const PANEL_RETRIES: ReadonlySet<RootPanelState> = new Set(["timeout", "error"]);

/** A phone level under its panel, without the rows that only repeat the panel. */
function underPanel(level: FilesLevel, panel: RootPanelState): FilesLevel {
  if (!PANEL_EXPLAINS.has(panel)) return level;
  const repeats = (n: FilesNode) =>
    n.kind === "status" && n.tone !== "loading" && (!n.retry || PANEL_RETRIES.has(panel));
  return { ...level, rows: level.rows.filter((n) => !repeats(n)) };
}

/** While the sandbox starts, its status is read every 3 s; after 60 s it "didn't wake up" (UI-SPEC § 2.3). */
const WAKE_POLL_MS = 3_000;
const WAKE_TIMEOUT_MS = 60_000;
/** Try again shows it is trying for at least this long. */
const RETRY_SHOWN_MS = 600;

/**
 * After an Ask from the Files page (D-41): from 768 px the chat it went to is pinned in the right dock, so the answer
 * streams beside the file; below that the composer's own "Sent to «…» · Open chat" line is the outcome.
 */
export function askPinItem(conversationId: string, agentId: string, isDesktop: boolean): DockItem | null {
  return isDesktop ? { kind: "agent_chat", conversationId, agentId } : null;
}

/** Whether the viewer's Saved files are at either limit (Save to Docs and Edit a copy say so in the menu). */
const quotaFull = (q: SavedQuota | null) => !!q && (q.usedBytes >= q.maxBytes || q.usedCount >= q.maxCount);

/** 4xx answers are decisions (404 = missing or not the viewer's), never retried. */
function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

const enc = encodeURIComponent;

// ---------------------------------------------------------------- the roots' data

interface FilesData {
  input: Omit<FilesTreeInput, "expanded">;
  /** Facts the rows' menus need (sizes, types, write access), by node id. */
  facts: ReadonlyMap<string, { size: number; contentType: string; canChange: boolean }>;
  sandbox: { status: SandboxStatusView | null; panel: RootPanelState | null; retrying: boolean };
  quota: SavedQuota | null;
  /** The sandbox status has not answered yet. */
  loadingSandbox: boolean;
  /** Whether a file's parent has answered (listed, failed or not listable), so an ambiguous ref can be placed. */
  settled: (file: FileLocator) => boolean;
  savedFolderOf: (id: string) => string | undefined;
  memoryOn: boolean;
  retry: (root: FilesNode["root"]) => void;
  loadMore: () => void;
}

function useFilesData(agent: PersonalAgent, expanded: readonly string[]): FilesData {
  const qc = useQueryClient();

  // ---- Memory: the scopes the viewer reads through the memory module (this agent's private scope and notebook, units,
  // the organization), each with its own file list.
  const memoryModule = useModule("memory");
  const scopesQ = useQuery({
    queryKey: memoryKeys.scopes,
    queryFn: ({ signal }) => api.get("/api/v1/memory/scopes", { schema: MemoryScopeList, signal }),
    enabled: memoryModule === "on",
    retry: noRetryOn4xx,
  });
  const scopes = useMemo(
    () =>
      (scopesQ.data?.scopes ?? []).filter(
        (s) => (s.kind !== "personal" && s.kind !== "agent") || sameId(s.agentId, agent.id),
      ),
    [scopesQ.data, agent.id],
  );
  const scopeIds = useMemo(() => scopes.map((s) => s.id), [scopes]);
  const byScope = useMemoryFilesByScope(scopeIds);
  const memoryFiles = useMemo(() => Object.fromEntries(byScope.files), [byScope.files]);
  const memoryRefused = useRefused(scopesQ);
  const memory: FilesTreeInput["memory"] =
    memoryModule === "off" || memoryRefused
      ? null
      : memoryModule === "loading"
        ? { status: "loading", scopes: [], files: {} }
        : { status: keptStatus(scopesQ), scopes, files: memoryFiles, failed: byScope.failed };

  // ---- Sandbox: present only when its status answers the viewer (the people who manage it, D-31).
  const statusQ = useSandboxStatus(agent.id, { enabled: true, poll: false });
  const sandboxRefused = useRefused(statusQ);
  const keptState = keptQuery(statusQ);
  const status = keptState.data ?? null;
  const baseState: FilesSandboxState | null = sandboxRefused
    ? null
    : status
      ? status.blocked
        ? "off"
        : sandboxStateOf(status)
      : keptState.failed
        ? "error"
        : null;
  const sandboxPaths = useMemo(
    () =>
      expanded.flatMap((id) =>
        id === "root:sandbox"
          ? [""]
          : id.startsWith("sandbox:") && id.endsWith("/")
            ? [id.slice("sandbox:".length, -1)]
            : [],
      ),
    [expanded],
  );
  const wake = useWakeWatch(agent.id, baseState === "starting");
  // Whatever the status says, the saved files are asked for: a sleeping, starting or switched-off sandbox still lists.
  const listable = status !== null && baseState !== null && baseState !== "absent";
  const lists = useQueries({
    queries: sandboxPaths.map((path) => ({
      queryKey: sandboxKeys.list(agent.id, path),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api
          .get(`/api/v1/agents/${enc(agent.id)}/sandbox/files?path=${enc(path)}`, {
            schema: SandboxFileList,
            signal,
          })
          .catch((err: unknown): SandboxFileList => {
            // A folder that was deleted meanwhile is empty; the root's 404 is the viewer's access, never "no files".
            if (path !== "" && isApiError(err, 404)) return { path, entries: [], more: 0 };
            throw err;
          }),
      enabled: listable,
      retry: noRetryOn4xx,
      refetchInterval: FILES_REFRESH_MS,
    })),
    combine: (results) => {
      const kept = results.map((r) => keptQuery(r));
      return {
        entries: kept.map((k) => k.data?.entries),
        failures: kept.map((k) => k.failed),
        stale: kept.some((k) => k.stale),
      };
    },
  });
  const failedPaths = useMemo(
    () => sandboxPaths.filter((_, i) => lists.failures[i]),
    [lists.failures, sandboxPaths],
  );
  const folders = useMemo(() => {
    const out: Record<string, readonly SandboxFileEntry[]> = {};
    lists.entries.forEach((list, i) => {
      const path = sandboxPaths[i];
      if (path !== undefined && list) out[path] = list;
    });
    return out;
  }, [lists.entries, sandboxPaths]);
  const [retrying, setRetrying] = useState(false);
  const stale = keptState.stale || lists.stale;
  const rootListed = folders[""] !== undefined;
  const sandboxState: FilesSandboxState | null =
    baseState === "starting" && wake.timedOut
      ? "timeout"
      : baseState === "error" &&
          rootListed &&
          !stale &&
          status !== null &&
          status.stopReason !== "service_down"
        ? "stopped"
        : baseState !== null && baseState !== "off" && failedPaths.includes("")
          ? "error"
          : baseState;
  const sandbox: FilesTreeInput["sandbox"] =
    sandboxState === null ? null : { state: sandboxState, folders, failed: failedPaths, stale, retrying };
  const showsFiles = (folders[""]?.length ?? 0) > 0;
  const panel: RootPanelState | null =
    sandboxState === null
      ? null
      : sandboxState === "off"
        ? (status?.blocked ?? null)
        : showsFiles && (stale || sandboxState === "error")
          ? "stale"
          : PANEL_OF[sandboxState];

  // ---- Uploads: In chats (the viewer's chats with this agent) and Saved (the viewer's own files).
  const uploadsQ = useUploads(agent.id, "");
  const uploadItems = useMemo(() => uploadsQ.data?.pages.flatMap((p) => p.items) ?? [], [uploadsQ.data]);
  const savedQ = useSavedFiles();
  useSavedFilesLive();
  const savedFiles = useMemo(() => savedQ.data?.items ?? [], [savedQ.data]);
  const quotaQ = useSavedQuota();

  const facts = useMemo(() => {
    const m = new Map<string, { size: number; contentType: string; canChange: boolean }>();
    const writable = new Set(scopes.filter((s) => s.viewerCan.includes("write")).map((s) => s.id));
    for (const [scopeId, list] of Object.entries(memoryFiles) as [string, readonly MemoryFileMeta[]][]) {
      for (const f of list) {
        m.set(`memory:${scopeId}/${f.path}`, {
          size: f.bytes,
          contentType: "text/markdown",
          canChange: writable.has(scopeId),
        });
      }
    }
    const manage = status?.viewerCan.files === true;
    for (const list of Object.values(folders)) {
      for (const e of list) {
        if (e.kind === "file")
          m.set(`sandbox:${e.path}`, { size: e.size ?? 0, contentType: "", canChange: manage });
      }
    }
    for (const u of uploadItems)
      m.set(`attachment:${u.attachmentId}`, { size: u.size, contentType: u.contentType, canChange: false });
    for (const f of savedFiles)
      m.set(`saved:${f.id}`, { size: f.size, contentType: f.contentType, canChange: true });
    return m;
  }, [scopes, memoryFiles, folders, status, uploadItems, savedFiles]);

  const listedPaths = useMemo(() => new Set(Object.keys(folders)), [folders]);

  return {
    input: {
      agentId: agent.id,
      agentName: agent.name,
      memory,
      sandbox,
      uploads: {
        status: keptStatus(uploadsQ),
        items: uploadItems,
        hasMore: uploadsQ.hasNextPage,
      },
      saved: {
        status: keptStatus(savedQ),
        files: savedFiles,
      },
    },
    facts,
    sandbox: { status, panel, retrying },
    quota: quotaQ.data ?? null,
    loadingSandbox: statusQ.isPending && !keptState.failed && !sandboxRefused,
    settled: (file) => {
      if (file.root === "saved") return !savedQ.isPending;
      if (file.root !== "sandbox") return true;
      if (statusQ.isPending && !keptState.failed && !sandboxRefused) return false;
      const parent = parentPath(file.ref);
      return sandboxState === null || !listable || failedPaths.includes(parent) || listedPaths.has(parent);
    },
    savedFolderOf: (id) => savedFiles.find((f) => sameId(f.id, id))?.folder,
    memoryOn: memoryModule !== "off",
    retry: (root) => {
      if (root === "sandbox" && sandboxState === "timeout") wake.again();
      const done = retryRoot(qc, root, agent.id, { scopesQ, byScope, statusQ, uploadsQ, savedQ, quotaQ });
      if (root !== "sandbox") return;
      // The answer can come back at once and be the same: the person still sees that it was tried.
      setRetrying(true);
      void Promise.allSettled([done, new Promise((r) => setTimeout(r, RETRY_SHOWN_MS))]).then(() =>
        setRetrying(false),
      );
    },
    loadMore: () => {
      if (uploadsQ.hasNextPage && !uploadsQ.isFetchingNextPage) void uploadsQ.fetchNextPage();
    },
  };
}

/**
 * Whether the last answer of a query was a refusal: the module does not answer this viewer, so its root is absent (no
 * hint it exists). Kept while a refused query is read again, when TanStack Query has already dropped the error.
 */
function useRefused(q: { data: unknown; isError: boolean; error: unknown }): boolean {
  const last = useRef(false);
  if (q.isError) last.current = refusedRead(q.error);
  else if (q.data !== undefined) last.current = false;
  return last.current;
}

/** Try again on one root: only that root's queries run again, at once (a request still waiting is replaced). */
function retryRoot(
  qc: QueryClient,
  root: FilesNode["root"],
  agentId: string,
  q: {
    scopesQ: { refetch: () => unknown };
    byScope: { refetch: () => unknown };
    statusQ: { refetch: () => unknown };
    uploadsQ: { refetch: () => unknown };
    savedQ: { refetch: () => unknown };
    quotaQ: { refetch: () => unknown };
  },
): Promise<unknown> | undefined {
  switch (root) {
    case "memory":
      void q.scopesQ.refetch();
      void q.byScope.refetch();
      return;
    case "sandbox":
      return Promise.allSettled([
        q.statusQ.refetch(),
        qc.refetchQueries({ queryKey: [...sandboxKeys.all(agentId), "list"], type: "active" }),
      ]);
    case "attachment":
      void q.uploadsQ.refetch();
      return;
    case "saved":
    case "uploads":
      void q.savedQ.refetch();
      void q.quotaQ.refetch();
      return;
  }
}

/**
 * While the sandbox starts, its status is read every 3 s; still starting after 60 s reads as "didn't wake up" until
 * Try again starts a new 60 s (UI-SPEC § 2.3). The status itself stays the API's.
 */
function useWakeWatch(agentId: string, starting: boolean): { timedOut: boolean; again: () => void } {
  const qc = useQueryClient();
  const [since, setSince] = useState<number | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (starting) setSince((s) => s ?? Date.now());
    else {
      setSince(null);
      setTimedOut(false);
    }
  }, [starting]);
  useEffect(() => {
    if (since === null) return;
    const timer = setInterval(() => {
      if (Date.now() - since < WAKE_TIMEOUT_MS) {
        void qc.invalidateQueries({ queryKey: sandboxKeys.status(agentId) });
        return;
      }
      setTimedOut(true);
      clearInterval(timer);
    }, WAKE_POLL_MS);
    return () => clearInterval(timer);
  }, [since, agentId, qc]);
  return {
    timedOut: starting && timedOut,
    again: () => {
      setTimedOut(false);
      setSince(Date.now());
    },
  };
}

/** Tracks whether an element is at least `min` px wide (the page's 640 px two-pane break, for what CSS can't do). */
function useWide(ref: RefObject<HTMLElement | null>, min: number): boolean {
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => setWide((entries[0]?.contentRect.width ?? 0) >= min));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, min]);
  return wide;
}

// ---------------------------------------------------------------- the page

/**
 * The rows each agent's Files page had open, for this tab's session (UI-SPEC CD-2). Every Files URL is its own page
 * segment, so the page mounts again on each navigation (a phone level, a file opened from the tree); without this the
 * tree would fall back to its defaults and name search would forget the sandbox folders already opened (§ 2.5).
 */
const keptExpansion = new Map<string, readonly string[]>();

/** Keeps `ids` as the open rows of `agentId`'s Files page for the next mount. */
export function keepFilesExpansion(agentId: string, ids: readonly string[]): void {
  keptExpansion.set(agentId, ids);
}

export function FilesPage({ agent, route }: { agent: PersonalAgent; route: FilesRoute }) {
  const isDesktop = useIsDesktop();
  const router = useRouter();
  const searchParams = useSearchParams();
  const levelParam = searchParams.get("level");
  const rootParam = route.root === null ? searchParams.get("root") : null;
  const cardRoot = isCardRoot(rootParam) ? rootParam : null;
  const cardFolder = cardRoot === "skill-card" ? searchParams.get("folder") : null;
  const card = cardRoot ? cardFromQuery(agent.id, searchParams) : null;
  const skillPath = card?.root === "skill-card" ? searchParams.get("file") : null;
  const cardLevel = cardFolder ? "skill-folder:" + cardFolder : cardRoot ? "root:" + cardRoot : null;
  const cardId = card ? card.root + ":" + card.id + (skillPath ? "/" + skillPath : "") : null;

  const qc = useQueryClient();
  const dock = useRightDock();
  const lifecycle = useSandboxLifecycle(agent.id);
  const capabilities = useUpdateBotCapabilities(agent.id);

  // What the URL names before the tree is known, to open the rows it needs.
  const early = filesView(agent.id, route);
  const [expanded, setExpanded] = useState<string[]>(() => [
    ...new Set([...(keptExpansion.get(agent.id) ?? FILES_TREE_DEFAULT_EXPANDED), ...revealIds(early)]),
  ]);
  useEffect(() => keepFilesExpansion(agent.id, expanded), [agent.id, expanded]);
  const data = useFilesData(agent, expanded);
  const virtual = useCardRoots(agent.id, expanded, cardFolder);
  const model = buildFilesTree({
    ...data.input,
    expanded,
    cards: virtual.cards,
    skillFiles: virtual.skillFiles,
  });
  const cardMissing =
    cardRoot &&
    !virtual.loading &&
    (!virtual.cards[cardRoot] ||
      (searchParams.has("ref") && !card) ||
      (cardFolder && !model.nodes.has("skill-folder:" + cardFolder)));

  const view = filesView(agent.id, route, model.nodes, data.settled);

  // Every new target opens the rows it needs (once: the person may close them again).
  const savedFolder =
    view.kind === "file" && view.locator.root === "saved" ? data.savedFolderOf(view.locator.ref) : undefined;
  const reveal = cardRoot
    ? [
        "root:" + cardRoot,
        ...(cardRoot === "skill-card" && (card || cardFolder)
          ? ["skill-folder:" + (card?.id ?? cardFolder)]
          : []),
      ]
    : revealIds(view, savedFolder);
  const revealKey = reveal.join("|");
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs per target (`revealKey`), not per render
  useEffect(() => {
    setExpanded((prev) => {
      const missing = reveal.filter((id) => !prev.includes(id));
      return missing.length === 0 ? prev : [...prev, ...missing];
    });
  }, [revealKey]);

  const [status, setStatus] = useState("");
  const [openVia, setOpenVia] = useState<TreeOpenVia>("pointer");
  const [focusRequest, setFocusRequest] = useState<{ id: string; seq: number } | null>(null);
  // A row to focus once the tree is on screen again (after Close or All files the URL changes first).
  const pendingFocus = useRef<string | null>(null);
  const [rowAct, setRowAct] = useState<{ node: FilesNode; action: FilesRowAction; seq: number } | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [showAllRecent, setShowAllRecent] = useState(false);
  const recentId = useId();
  const [uploadsQuery, setUploadsQuery] = useState("");
  const uploadsSearch = useUploads(agent.id, uploadsQuery, { enabled: uploadsQuery !== "" });
  const panesRef = useRef<HTMLDivElement | null>(null);
  const twoPanes = useWide(panesRef, 640);

  const selectedId = cardId ?? nodeIdOf(view);
  const fileOpen = view.kind === "file" || !!card || !!cardMissing;
  useEffect(() => {
    if (fileOpen || !pendingFocus.current) return;
    const id = pendingFocus.current;
    pendingFocus.current = null;
    setFocusRequest((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }));
  }, [fileOpen]);

  const agentFile = { id: agent.id, name: agent.name, personal: true, enabled: agent.status !== "disabled" };
  const ctx: FileHostContext = {
    host: "files",
    inViewer: false,
    dockShowsIt: false,
    windows: isDesktop,
    messageId: null,
    memoryOn: data.memoryOn,
    savedFull: quotaFull(data.quota),
    hasPersonalAgent: true,
    openedFrom: null,
  };
  const dockShows = (locator: FileLocator) =>
    dock?.item?.kind === "file" &&
    locatorKey({ root: dock.item.root, agentId: dock.item.agentId, ref: dock.item.ref }) ===
      locatorKey(locator);

  /** The menu's item for a tree row (the open file's own item comes from its source). */
  const rowItem = (node: FilesNode): FileItem | null => {
    if (node.kind !== "file" || !node.locator) return null;
    const fact = data.facts.get(node.id);
    const { root, ref } = node.locator;
    const path = root === "memory" ? ref.slice(ref.indexOf("/") + 1) : ref;
    return {
      locator: node.locator,
      name: node.name,
      size: fact?.size ?? 0,
      contentType: fact?.contentType ?? "",
      viewerKind: "other",
      version: null,
      location: [],
      editable: false,
      canChange: fact?.canChange ?? false,
      readOnly: !(fact?.canChange ?? false),
      ...(root === "memory" && path === MEMORY_ROOT_FILE ? { rootFile: true } : {}),
      agent: agentFile,
    };
  };
  const rowCtx = (item: FileItem): FileHostContext => ({ ...ctx, dockShowsIt: dockShows(item.locator) });
  const itemOf = (locator: FileLocator): FileItem | null => {
    const node = model.nodes.get(`${locator.root}:${locator.ref}`);
    return node ? rowItem(node) : null;
  };
  const folderOf = (locator: FileLocator): SandboxFileEntry[] =>
    locator.root === "sandbox"
      ? folderImages(data.input.sandbox?.folders[parentPath(locator.ref)], locator.ref)
      : [];

  const go = (href: string, via: TreeOpenVia) => {
    if (via === "pointer") router.replace(href);
    else router.push(href);
  };
  const openFile = (locator: FileLocator, via: TreeOpenVia) => {
    setOpenVia(via);
    go(filesPath(agent.id, locator.root, locator.ref), via);
  };
  const onTreeOpen = (node: FilesNode, via: TreeOpenVia) => {
    if (node.cardRef) {
      setOpenVia(via);
      go(cardHref(node.cardRef, false, node.skillPath), via);
      return;
    }
    if (node.kind === "file" && node.locator) openFile(node.locator, via);
    else if (node.kind === "more") data.loadMore();
    else if (node.kind === "status" && node.retry) retry(node.root);
  };
  const onSearchOpen = (result: FilesSearchResult) => {
    setOpenVia("keyboard");
    router.push(filesPath(agent.id, result.locator.root, result.locator.ref));
  };
  const canControl = data.sandbox.status?.viewerCan.control === true;
  /** Try again: a sandbox that didn't wake up is started again; everything else is read again. */
  const retry = (root: FilesNode["root"]) => {
    if (root === "sandbox" && data.sandbox.panel === "timeout" && canControl) lifecycle.mutate("restart");
    data.retry(root);
  };
  const turnOn = () =>
    capabilities.mutate(
      { sandbox: true },
      { onSuccess: () => void qc.invalidateQueries({ queryKey: sandboxKeys.all(agent.id) }) },
    );
  const backToTree = () => {
    if (selectedId) pendingFocus.current = selectedId;
    router.push(filesPath(agent.id));
  };

  const renderRowMenu = (node: FilesNode, menu: { open: boolean; onOpenChange: (open: boolean) => void }) => {
    if (node.kind === "folder" && node.root === "saved")
      return <ShareFolder key={node.id} name={node.name} path={node.ref} {...menu} />;
    if (node.cardRef && !node.skillPath)
      return <CardRowMenu target={node.cardRef} title={node.label} {...menu} />;
    const item = rowItem(node);
    return item ? <RowMenu item={item} ctx={rowCtx(item)} stacked={!isDesktop} {...menu} /> : null;
  };
  const rowAction = (node: FilesNode, action: FilesRowAction) => {
    const item = rowItem(node);
    return item ? (fileActions(item, rowCtx(item)).find((a) => a.id === action) ?? null) : null;
  };

  // A root heading (or In chats / Saved) opened shows its panel when there is something to say (UI-SPEC § 2.2).
  const sandboxPanel = data.sandbox.panel;
  const onHeadingOpen = (node: FilesNode, via: TreeOpenVia) => {
    if (isCardRoot(node.root) && !virtual.cards[node.root]?.length) {
      go(levelHref(agent.id, model, node.id), via);
      return;
    }
    if (node.id === "root:sandbox" && sandboxPanel && rootPanelHasContent("sandbox", sandboxPanel))
      go(filesPath(agent.id, "sandbox"), via);
    else if (node.id === "group:saved") go(filesPath(agent.id, "saved"), via);
  };
  const savedEmpty = data.input.saved.status === "ready" && data.input.saved.files.length === 0;
  const rootPanel = (root: FileRootKey, variant: "panel" | "inline"): ReactNode => {
    if (root === "saved")
      return (
        <RootPanel
          root="saved"
          state={savedEmpty ? "empty" : "ready"}
          agentName={agent.name}
          quota={data.quota}
          variant={variant}
        />
      );
    if (root !== "sandbox" || !sandboxPanel || !rootPanelHasContent("sandbox", sandboxPanel)) return null;
    return (
      <RootPanel
        root="sandbox"
        state={sandboxPanel}
        agentName={agent.name}
        canControl={canControl}
        canOpenSettings={data.sandbox.status?.viewerCan.settings === true}
        waking={lifecycle.isPending}
        retrying={data.sandbox.retrying}
        turningOn={capabilities.isPending}
        error={
          lifecycle.isError
            ? sandboxStartError(lifecycle.error)
            : capabilities.isError
              ? "Couldn't turn it on. Try again."
              : null
        }
        onWake={() => lifecycle.mutate("restart")}
        onRetry={() => retry("sandbox")}
        onTurnOn={canControl ? turnOn : undefined}
        variant={variant}
      />
    );
  };
  const quotaRow = (className: string) =>
    data.quota ? (
      <div className={className}>
        <SavedQuotaLine quota={data.quota} />
      </div>
    ) : null;

  // Reuse only listed files. Do not cache names or fetch previews for the landing page.
  const recent = view.kind === "home" && !cardRoot && !query ? recentDocs(data.input, model) : [];
  const compactRecent = (!isDesktop || !twoPanes) && recent.length > 3;
  const visibleRecent = compactRecent && !showAllRecent ? recent.slice(0, 3) : recent;
  const recentList = recent.length ? (
    <section
      data-testid="docs-recent"
      aria-label="Recent files"
      className="mx-auto w-full max-w-3xl px-2 py-4 @[40rem]/files:px-6 @[40rem]/files:py-7"
    >
      <div className="mb-1 flex min-h-8 flex-wrap items-center justify-between px-2">
        <h2 className="font-semibold text-[15px] tracking-tight">Recent files</h2>
        {compactRecent ? (
          <button
            type="button"
            aria-expanded={showAllRecent}
            aria-controls={recentId}
            className="min-h-8 rounded-md px-1 text-muted-foreground text-xs hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11"
            onClick={() => setShowAllRecent((current) => !current)}
          >
            {showAllRecent ? "Show less" : `Show all ${recent.length}`}
          </button>
        ) : null}
      </div>
      <ul id={recentId} className="divide-y divide-border/60">
        {visibleRecent.map(({ node, date, source }) => {
          const Icon = filesNodeIcon(node);
          return (
            <li key={node.id}>
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                onClick={(e) => onTreeOpen(node, e.detail === 0 ? "keyboard" : "pointer")}
              >
                <Icon aria-hidden className="size-[18px] shrink-0 text-muted-foreground" />
                <span className="grid min-w-0 flex-1">
                  <span className="truncate font-medium text-sm" title={node.name}>
                    {node.name}
                  </span>
                  <span className="truncate text-muted-foreground text-xs" title={source}>
                    {source}
                  </span>
                </span>
                <time dateTime={date} className="shrink-0 text-muted-foreground text-xs tabular-nums">
                  {fileShortDate(date)}
                </time>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  ) : null;

  const sharing = (
    <div className="flex flex-wrap items-center justify-between gap-1 px-3 pb-1">
      <Link
        className="flex min-h-9 min-w-0 items-center gap-2 rounded-md px-1 font-medium text-[13px] text-muted-foreground hover:text-foreground focus-visible:ring-2 max-lg:min-h-11"
        href="/agent/files/shared"
      >
        <Users aria-hidden className="size-4 shrink-0" />
        Shared with me
      </Link>
      <NewSavedNote agentId={agent.id} />
    </div>
  );
  const tree = (
    <FilesTree
      model={model}
      agentName={agent.name}
      expanded={expanded}
      onExpandedChange={setExpanded}
      selectedId={selectedId}
      onOpen={onTreeOpen}
      onHeadingOpen={onHeadingOpen}
      rowAction={rowAction}
      onRowAction={(node, action) => setRowAct((prev) => ({ node, action, seq: (prev?.seq ?? 0) + 1 }))}
      onAnnounce={setStatus}
      renderMenu={renderRowMenu}
      stacked={false}
      focusRequest={focusRequest}
      onSearchKey={() => searchRef.current?.focus()}
    />
  );
  const searchField = (
    <FilesSearch
      model={model}
      uploads={
        uploadsQuery
          ? {
              status: uploadsSearch.isPending ? "pending" : uploadsSearch.isError ? "error" : "ready",
              items: uploadsSearch.data?.pages.flatMap((p) => p.items) ?? [],
            }
          : undefined
      }
      onUploadsQuery={setUploadsQuery}
      onUploadsRetry={() => void uploadsSearch.refetch()}
      onOpen={onSearchOpen}
      onEscape={() =>
        setFocusRequest((prev) => ({ id: selectedId ?? model.rootIds[0] ?? "", seq: (prev?.seq ?? 0) + 1 }))
      }
      inputRef={searchRef}
      onQueryChange={setQuery}
      className={
        query ? "min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] px-3 py-2" : "shrink-0 border-b px-3 py-2"
      }
    />
  );
  const rowActs = rowAct ? (
    <RowAct key={rowAct.seq} item={rowItem(rowAct.node)} ctx={ctx} action={rowAct.action} />
  ) : null;

  const cardPane = cardMissing ? (
    <FilesUnavailable agentId={agent.id} />
  ) : card ? (
    <CardBody
      key={cardId}
      target={card}
      file={skillPath}
      text={searchParams.get("mode") === "text"}
      back={!isDesktop || !twoPanes}
      focus={openVia === "keyboard"}
      close={
        isDesktop
          ? backToTree
          : () =>
              router.push(
                filesPath(agent.id) +
                  "?root=" +
                  card.root +
                  (card.root === "skill-card" ? "&folder=" + card.id : ""),
              )
      }
    />
  ) : null;
  const emptyCardRoot =
    cardRoot && virtual.cards[cardRoot]?.length === 0 ? (
      <EmptyCardRoot root={cardRoot} agentId={agent.id} name={agent.name} />
    ) : null;

  // ---- below 768: one level per screen (UI-SPEC § 2.4)
  if (!isDesktop) {
    if (cardPane)
      return (
        <AgentPagePane
          page="files"
          layout="panes"
          band={false}
          icon={Folder}
          title="Docs"
          backHref={null}
          status={status}
        >
          {cardPane}
        </AgentPagePane>
      );

    if (view.kind === "file") {
      const parent = parentLevelOf(model, view.locator);
      return (
        <AgentPagePane
          page="files"
          layout="panes"
          band={false}
          icon={Folder}
          title="Docs"
          backHref={null}
          status={status}
        >
          <FilePane
            locator={view.locator}
            ctx={{ ...ctx, inViewer: true, dockShowsIt: dockShows(view.locator), windows: false }}
            agent={agent}
            autoFocusName={openVia === "keyboard"}
            back={
              <Link
                href={levelHref(agent.id, model, parent.id)}
                aria-label={`Back to ${parent.label}`}
                className="-ml-1 inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
              >
                <ChevronLeft className="size-5" />
              </Link>
            }
            isDesktop={false}
            showSent
            folder={folderOf(view.locator)}
            itemOf={itemOf}
          />
        </AgentPagePane>
      );
    }
    const levelId = cardLevel ?? phoneLevelId(view, levelParam);
    const known = levelId === null || model.nodes.has(levelId);
    const level = filesLevel(model, known ? levelId : null);
    const LevelIcon = level.node ? filesNodeIcon(level.node) : Folder;
    const back =
      view.kind === "unavailable" || !known
        ? { href: filesPath(agent.id), label: "Back to Docs" }
        : {
            href: level.backId === null ? agentPath(agent.id) : levelHref(agent.id, model, level.backId),
            label: level.backLabel,
          };
    return (
      <AgentPagePane
        page="files"
        layout="panes"
        icon={known && view.kind !== "unavailable" ? LevelIcon : Folder}
        title={known && view.kind !== "unavailable" ? level.title : "Docs"}
        backHref={back.href}
        backLabel={back.label}
        status={status}
      >
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
          {view.kind === "unavailable" ? (
            <FilesUnavailable agentId={agent.id} />
          ) : view.kind === "pending" || !known ? (
            <LevelLoading />
          ) : (
            <>
              {levelId === null ? (
                <>
                  {searchField}
                  {!query ? sharing : null}
                  {recentList}
                </>
              ) : null}
              {query && levelId === null
                ? null
                : (emptyCardRoot ?? (
                    <FilesLevelList
                      level={
                        levelId === "root:sandbox" && sandboxPanel ? underPanel(level, sandboxPanel) : level
                      }
                      band={false}
                      onBack={() => {}}
                      onOpen={(node) => {
                        if (node.kind === "file") onTreeOpen(node, "keyboard");
                        else if (node.kind === "more") data.loadMore();
                        else if (node.kind === "status") retry(node.root);
                        else router.push(levelHref(agent.id, model, node.id));
                      }}
                      renderMenu={renderRowMenu}
                    >
                      {levelId === "root:sandbox" ? rootPanel("sandbox", "inline") : null}
                    </FilesLevelList>
                  ))}
              {levelId === "group:saved" ? quotaRow("border-t px-4 py-3") : null}
            </>
          )}
        </div>
        {rowActs}
      </AgentPagePane>
    );
  }

  // ---- from 768: two panes from a 640 px column, else the tree or the file in place (UI-SPEC § 2.1)
  let pane: ReactNode;
  if (cardPane || emptyCardRoot) pane = cardPane ?? emptyCardRoot;
  else if (view.kind === "file") {
    pane = (
      <FilePane
        locator={view.locator}
        ctx={{ ...ctx, inViewer: true, dockShowsIt: dockShows(view.locator) }}
        agent={agent}
        autoFocusName={openVia === "keyboard"}
        onClose={twoPanes ? backToTree : undefined}
        isDesktop
        back={
          <Button
            variant="ghost"
            data-testid="files-all-files"
            className="h-11 @[40rem]/files:hidden"
            onClick={backToTree}
          >
            <ChevronLeft />
            All files
          </Button>
        }
        showSent={false}
        folder={folderOf(view.locator)}
        itemOf={itemOf}
      />
    );
  } else if (view.kind === "unavailable") {
    pane = <FilesUnavailable agentId={agent.id} />;
  } else if (
    view.kind === "pending" ||
    (view.kind === "root" && view.root === "sandbox" && data.loadingSandbox)
  ) {
    pane = <ViewerLoading />;
  } else if (recentList && twoPanes) {
    pane = <div className="scrollbar-thin min-h-0 flex-1 overflow-auto">{recentList}</div>;
  } else {
    pane = (view.kind === "root" ? rootPanel(view.root, "panel") : null) ?? (
      <FilesEmpty agentName={agent.name} />
    );
  }

  return (
    <AgentPagePane page="files" layout="panes" icon={Folder} title="Docs" backHref={null} status={status}>
      <div ref={panesRef} className="flex min-h-0 min-w-0 flex-1">
        <div
          className={cn(
            "min-h-0 w-full flex-col @[40rem]/files:w-64 @[40rem]/files:shrink-0 @[40rem]/files:border-r @[64rem]/files:w-72",
            fileOpen ? "hidden @[40rem]/files:flex" : "flex",
          )}
        >
          {searchField}
          {!query ? sharing : null}
          {query ? null : (
            <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 py-2">
              {!twoPanes ? recentList : null}
              {tree}
            </div>
          )}
          {!query && expanded.includes("group:saved") ? quotaRow("shrink-0 border-t px-3 py-2") : null}
        </div>
        <div
          className={cn("min-h-0 min-w-0 flex-1 flex-col", fileOpen ? "flex" : "hidden @[40rem]/files:flex")}
        >
          {pane}
        </div>
      </div>
      {rowActs}
    </AgentPagePane>
  );
}

// ---------------------------------------------------------------- the viewer pane

function FilePane({
  locator,
  ctx,
  agent,
  autoFocusName,
  onClose,
  back,
  isDesktop,
  showSent,
  folder,
  itemOf,
}: {
  locator: FileLocator;
  ctx: FileHostContext;
  agent: PersonalAgent;
  autoFocusName: boolean;
  onClose?: () => void;
  back: ReactNode;
  isDesktop: boolean;
  showSent: boolean;
  /** A sandbox image's folder images (`folderImages`), for its lightbox. */
  folder: readonly SandboxFileEntry[];
  /** The menu item of another file of the folder (a tree row's item). */
  itemOf: (locator: FileLocator) => FileItem | null;
}) {
  const router = useRouter();
  const qc = useQueryClient();
  const { source, adapters, status } = useFileSource(locator);
  useOfferFile(source?.item ?? null, "file");
  if (status === "unavailable") return <FilesUnavailable agentId={agent.id} />;
  if (status === "loading") return <ViewerLoading />;
  if (status === "error" || !source) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-[13px] text-muted-foreground">Couldn't open this file.</p>
        <Button
          variant="outline"
          size="sm"
          className="max-lg:h-11"
          onClick={() => void qc.invalidateQueries({ predicate: (q) => q.state.status === "error" })}
        >
          Try again
        </Button>
      </div>
    );
  }
  const target = askTarget(source.item, ctx);
  // An image's lightbox steps through its folder's images and carries the menu of the one on screen (UI-SPEC § 8).
  const lightboxMenu: LightboxMenu = ({ image, trigger }) => {
    const other =
      image.id !== locator.ref && folder.some((e) => e.path === image.id)
        ? itemOf({ root: "sandbox", agentId: agent.id, ref: image.id })
        : null;
    return <FileActionMenu item={other ?? source.item} ctx={ctx} trigger={trigger} />;
  };
  const lightbox =
    source.item.viewerKind === "image"
      ? {
          menu: lightboxMenu,
          ...(folder.length > 1
            ? {
                loadGallery: (current: LightboxImage) =>
                  readFolderGallery(agent.id, folder, locator.ref, current),
              }
            : {}),
        }
      : undefined;
  return (
    <FileViewer
      source={source}
      adapters={adapters}
      host="files"
      menu={(trigger) => <FileActionMenu item={source.item} ctx={ctx} trigger={trigger} />}
      ask={
        target ? (
          <AskAboutFile
            source={source}
            target={target}
            showSent={showSent}
            onSent={(conversationId) => {
              const item = askPinItem(conversationId, agent.id, isDesktop);
              if (item) dockActions.pin(item);
            }}
          />
        ) : null
      }
      onClose={onClose}
      back={back}
      autoFocusName={autoFocusName}
      onCopySaved={(id) => router.push(filesPath(agent.id, "saved", id))}
      lightbox={lightbox}
    />
  );
}

/** Nothing open (UI-SPEC § 2.6). */
function FilesEmpty({ agentName }: { agentName: string }) {
  return (
    <div data-testid="files-empty" className="flex min-h-0 flex-1 flex-col">
      <EmptyState
        icon={Folder}
        title="Pick a file to open it"
        description={`Find saved files and attachments from your chats with ${agentName} in Uploads.`}
      />
    </div>
  );
}

/** A ref that is malformed, gone or not the viewer's: one state for all three (UI-SPEC § 2.6, T-0725-30-I). */
function FilesUnavailable({ agentId }: { agentId: string }) {
  return (
    <div data-testid="files-unavailable" className="flex min-h-0 flex-1 flex-col">
      <EmptyState
        icon={FileWarning}
        title="This file isn't available"
        description="It may have been deleted or moved, or you can't open it."
      >
        <Button variant="outline" className="max-lg:h-11" render={<Link href={filesPath(agentId)} />}>
          Back to Docs
        </Button>
      </EmptyState>
    </div>
  );
}

/** The viewer while the file's root answers (UI-SPEC § 3.4: six text lines). */
function ViewerLoading() {
  return (
    <div aria-busy className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
        <Skeleton className="size-7 rounded-md" />
        <Skeleton className="h-3 w-40" />
      </div>
      <div className="grid gap-3 px-6 py-6">
        {["w-3/4", "w-full", "w-5/6", "w-2/3", "w-11/12", "w-1/2"].map((w) => (
          <Skeleton key={w} className={cn("h-3 motion-reduce:animate-none", w)} />
        ))}
      </div>
    </div>
  );
}

/** A phone level whose rows are still loading. */
function LevelLoading() {
  return (
    <div aria-busy className="grid">
      {["w-40", "w-32", "w-36"].map((w) => (
        <span key={w} className="flex min-h-14 items-center px-4">
          <Skeleton className={cn("h-3 motion-reduce:animate-none", w)} />
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- row menus and keys

/**
 * A tree row's ⋯ (`aria-label="Actions for {name}"`). The full menu (its runner and dialogs) mounts the first time it
 * opens and stays, so a dialog it opened outlives the menu; until then the row carries only the button.
 */
function RowMenu({
  item,
  ctx,
  stacked,
  open,
  onOpenChange,
}: {
  item: FileItem;
  ctx: FileHostContext;
  stacked: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (open) setArmed(true);
  }, [open]);
  const stop = (e: { stopPropagation(): void }) => e.stopPropagation();
  const trigger = (
    <Button
      variant="ghost"
      size="icon-xs"
      tabIndex={-1}
      aria-label={`Actions for ${item.name}`}
      className={cn(stacked ? "size-11" : "size-6 max-lg:size-11", "text-muted-foreground")}
      onClick={(e) => {
        stop(e);
        if (!armed && !open) onOpenChange(true);
      }}
      onPointerDown={stop}
      onKeyDown={stop}
    >
      <Ellipsis />
    </Button>
  );
  if (!armed && !open) return trigger;
  return <FileActionMenu item={item} ctx={ctx} trigger={trigger} open={open} onOpenChange={onOpenChange} />;
}

/** F2 / Delete on a tree row: runs Rename… or Delete… through the same runner and dialogs as the menu. */
function RowAct({
  item,
  ctx,
  action,
}: {
  item: FileItem | null;
  ctx: FileHostContext;
  action: FilesRowAction;
}) {
  if (!item) return null;
  return <RowActRunner item={item} ctx={ctx} action={action} />;
}

function RowActRunner({
  item,
  ctx,
  action,
}: {
  item: FileItem;
  ctx: FileHostContext;
  action: FilesRowAction;
}) {
  const runner = useFileActionRunner(item, ctx);
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    runner.run(action);
  }, [runner, action]);
  return <FileActionDialogs runner={runner} item={item} />;
}
