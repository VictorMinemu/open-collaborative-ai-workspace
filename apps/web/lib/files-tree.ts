import {
  CARD_ROOTS,
  type CardFileRef,
  type CardListEntry,
  type CardRoot,
  cardFileName,
  MEMORY_ROOT_FILE,
  type MemoryFileMeta,
  type MemoryScope,
  type SandboxFileEntry,
  type SavedFile,
  type UploadItem,
  viewerKindOf,
} from "@ocw/contracts";
import { formatBytes, middleEllipsis } from "@/components/chat/attachments/files";
import type { FileLocator, FileRootKey } from "@/lib/file-refs";
import {
  buildMemoryTree,
  importedBadgeOf,
  type MemoryNode,
  memoryNodeLabel,
  scopeAccessibleName,
} from "@/lib/memory-tree";
import { clockFormat } from "./clock";

/**
 * The Files tree's pure model (Phase 07.25, D-02, D-04, D-31, D-45, UI-SPEC § 2.2-2.5): one description of every
 * root's rows that the desktop tree, the phone levels and the name search all read. No React, no fetching: the Files
 * page passes each root's own answer and this builds the nodes.
 *
 * - A root whose answer is `null` does not answer the viewer and is absent: no row, badge or word (T-0725-23-I).
 * - Every file node carries its `FileLocator`, so the page and the action menu never rebuild refs.
 * - Names are data: labels and accessible names are plain strings the components render as text nodes only.
 */

/** A heading's root (`uploads` holds In chats and Saved) or a file's root. */
export type FilesRoot = FileRootKey | "uploads" | CardRoot;

export type FilesNodeKind = "root" | "group" | "scope" | "folder" | "file" | "more" | "status";

/** An icon key; the components map it to a lucide icon (scope rows use the memory tree's scope icon). */
export type FilesIcon =
  | CardRoot
  | "notebook"
  | "container"
  | "paperclip"
  | "messages"
  | "folder-down"
  | "scope"
  | "folder"
  | "folder-open"
  | "file-text"
  | "file-code"
  | "file-image"
  | "file"
  | "more"
  | "status";

/** `loading`: a placeholder bar; `progress`: a spinner and the sentence; `muted`: a quiet sentence; `error`: dashed. */
export type FilesStatusTone = "loading" | "progress" | "muted" | "error";

export interface FilesBadge {
  text: string;
  tone: "outline" | "warning";
  testId?: string;
}

export interface FilesNode {
  /** Stable: `root:memory`, `root:sandbox`, `root:uploads`, `group:attachment`, `group:saved`, then `{root}:{ref}`. */
  id: string;
  kind: FilesNodeKind;
  root: FilesRoot;
  /** What the row shows (a long chat file name is middle-truncated here). */
  label: string;
  /** The full name for files and folders (search, type-ahead, dialogs); equal to `label` unless truncated. */
  name: string;
  /** The row's accessible name (UI-SPEC § 2.2): the full name, its size or chat and date, or its state. */
  accessibleName: string;
  /** The locator ref (`data-ref`): `""` for headings and groups. */
  ref: string;
  /** Files only: what the viewer, the menu and the URL use. */
  locator?: FileLocator;
  cardRef?: CardFileRef;
  skillPath?: string;
  parent: string | null;
  children?: string[];
  /** After the name: a size or a short date. */
  trailing?: string;
  /** A trailing badge (`aria-hidden`; its words are in `accessibleName`); `testId` names it for tests. */
  badge?: FilesBadge;
  icon: FilesIcon;
  /** Dot files in the sandbox (dimmed). */
  hidden?: boolean;
  /** The phone level's second line. */
  detail?: string;
  /** Memory scope rows: the scope (icon and tag come from the memory tree). */
  scope?: MemoryScope;
  /** Status rows. */
  tone?: FilesStatusTone;
  /** Status rows the page retries when the row is opened (Try again). */
  retry?: boolean;
}

export interface FilesTreeModel {
  nodes: ReadonlyMap<string, FilesNode>;
  rootIds: readonly string[];
  agentId: string;
  agentName: string;
}

export type FilesLoadStatus = "loading" | "error" | "ready";

/** The sandbox as `GET /agents/:id/sandbox` and its lists answer it (D-31); `timeout`: didn't wake in 60 s; `off`: a
 * switch keeps it from starting (its files still list). */
export type FilesSandboxState =
  | "running"
  | "stopped"
  | "starting"
  | "absent"
  | "disk_full"
  | "error"
  | "timeout"
  | "off";

export interface FilesTreeInput {
  /** The page's bot: every locator names it. */
  agentId: string;
  agentName: string;
  /** `null`: the memory module does not answer the viewer. `files` holds each scope's list once it arrived. */
  memory: null | {
    status: FilesLoadStatus;
    scopes: readonly MemoryScope[];
    files: Readonly<Record<string, readonly MemoryFileMeta[]>>;
    /** Scopes whose list never arrived and failed. */
    failed?: readonly string[];
  };
  /**
   * `null`: the viewer may not manage this bot's sandbox. `folders` is keyed by path, `""` the top, and holds the last
   * answer of each; `failed`: folders that never answered; `stale`: a refresh failed since; `retrying`: Try again runs.
   */
  sandbox: null | {
    state: FilesSandboxState;
    folders: Readonly<Record<string, readonly SandboxFileEntry[]>>;
    failed?: readonly string[];
    stale?: boolean;
    retrying?: boolean;
  };
  /** In chats, in the server's order (newest first). */
  uploads: { status: FilesLoadStatus; items: readonly UploadItem[]; hasMore: boolean };
  saved: { status: FilesLoadStatus; files: readonly SavedFile[] };
  /** The tree's expanded ids (open folder icons). */
  expanded: readonly string[];
  cards?: Partial<Record<CardRoot, readonly CardListEntry[]>>;
  skillFiles?: Readonly<Record<string, readonly string[]>>;
  /** "Today" for short dates (tests pin it). */
  now?: Date;
}

/** Start with chat files and saved documents visible. Deep links reveal their own branch. */
export const FILES_TREE_DEFAULT_EXPANDED: readonly string[] = Object.freeze(["root:uploads"]);

/** The phone's level 0 (the three roots). */
export const FILES_HOME_ID = "files:home";

export const FILES_SEARCH_CAP = 50;
export const SANDBOX_SEARCH_NOTE = "Only folders you've opened are searched.";
const LOADING = "Loading…";

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const shortDayFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const shortYearFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
const timeFmt = clockFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const fullFmt = clockFormat("en", { dateStyle: "full", timeStyle: "short" });

/** "10:42" today, "3 Dec" this year, "3 Dec 2025" before (UI-SPEC § 2.2, In chats). */
export function fileShortDate(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (d.toDateString() === now.toDateString()) return timeFmt.format(d);
  return d.getFullYear() === now.getFullYear() ? shortDayFmt.format(d) : shortYearFmt.format(d);
}

/** The full date of an accessible name ("Friday, December 11, 2026 at 10:42 AM"). */
export const fileFullDate = (iso: string) => fullFmt.format(new Date(iso));

const placesLabel = (n: number) => (n === 1 ? "1 place" : `${n} places`);
const filesLabel = (n: number) => (n === 1 ? "1 file" : `${n} files`);

/** The icon of a file by its viewer kind (the same closed extension lists as the viewer, D-14). */
export function fileIcon(name: string): FilesIcon {
  switch (viewerKindOf(name)) {
    case "markdown":
    case "text":
      return "file-text";
    case "code":
    case "html":
      return "file-code";
    case "image":
      return "file-image";
    default:
      return "file";
  }
}

/** The path a sandbox folder or the Sandbox root lists (`""` = the top), for the page's lazy load. */
export function sandboxFolderPath(node: Pick<FilesNode, "kind" | "ref">): string {
  return node.kind === "root" ? "" : node.ref.replace(/\/$/u, "");
}

/** The chat title an attachment is listed under: the DM with the agent has no title, it is the agent's chat. */
const chatTitle = (item: UploadItem, agentName: string) => item.conversationTitle ?? agentName;

class Builder {
  readonly nodes = new Map<string, FilesNode>();
  constructor(
    readonly agentId: string,
    readonly expanded: ReadonlySet<string>,
  ) {}

  add(node: FilesNode): FilesNode {
    this.nodes.set(node.id, node);
    if (node.parent) {
      const parent = this.nodes.get(node.parent);
      if (parent) {
        parent.children ??= [];
        parent.children.push(node.id);
      }
    }
    return node;
  }

  status(parent: FilesNode, label: string, tone: FilesStatusTone, retry = false): void {
    this.add({
      id: `status:${parent.id}`,
      kind: "status",
      root: parent.root,
      label,
      name: label,
      accessibleName: label,
      ref: "",
      parent: parent.id,
      icon: "status",
      tone,
      ...(retry ? { retry: true } : {}),
    });
  }

  folderIcon(id: string): FilesIcon {
    return this.expanded.has(id) ? "folder-open" : "folder";
  }

  locator(root: FileRootKey, ref: string): FileLocator {
    return { root, agentId: this.agentId, ref };
  }
}

function addMemory(b: Builder, memory: NonNullable<FilesTreeInput["memory"]>): void {
  const root = b.add({
    id: "root:memory",
    kind: "root",
    root: "memory",
    label: "Memory",
    name: "Memory",
    accessibleName: "Memory",
    ref: "",
    parent: null,
    children: [],
    icon: "notebook",
    detail: memory.status === "ready" ? placesLabel(memory.scopes.length) : undefined,
  });
  if (memory.status === "loading") {
    b.status(root, LOADING, "loading");
    return;
  }
  if (memory.status === "error") {
    b.status(root, "Couldn't load memory.", "error", true);
    return;
  }

  const files = new Map(Object.entries(memory.files));
  const failed = new Set(memory.failed);
  const walk = (list: readonly MemoryNode[], parent: FilesNode, scopeId: string) => {
    for (const m of list) {
      const path = m.path ?? "";
      const label = memoryNodeLabel(m);
      if (m.kind === "folder") {
        const ref = `${scopeId}/${path}/`;
        const id = `memory:${ref}`;
        const folder = b.add({
          id,
          kind: "folder",
          root: "memory",
          label,
          name: m.name,
          accessibleName: `${label}, folder`,
          ref,
          parent: parent.id,
          children: [],
          icon: b.folderIcon(id),
        });
        walk(m.children ?? [], folder, scopeId);
      } else {
        const ref = `${scopeId}/${path}`;
        const imported = importedBadgeOf(m.file);
        b.add({
          id: `memory:${ref}`,
          kind: "file",
          root: "memory",
          label,
          name: m.name,
          accessibleName: imported ? `${m.name}, imported` : label === m.name ? label : `${label}, ${m.name}`,
          ...(label === m.name ? {} : { detail: m.name }),
          ...(imported ? { badge: { ...imported, testId: "file-imported" } } : {}),
          ref,
          locator: b.locator("memory", ref),
          parent: parent.id,
          icon: path === MEMORY_ROOT_FILE ? "notebook" : "file-text",
        });
      }
    }
  };
  for (const s of buildMemoryTree(memory.scopes, files)) {
    const scope = s.scope;
    if (!scope) continue;
    const ref = `${scope.id}/`;
    const node = b.add({
      id: `memory:${ref}`,
      kind: "scope",
      root: "memory",
      label: scope.label,
      name: scope.label,
      accessibleName: scopeAccessibleName(scope),
      ref,
      parent: root.id,
      children: [],
      icon: "scope",
      scope,
      detail: s.loaded ? filesLabel(s.fileCount ?? 0) : undefined,
    });
    if (!s.loaded && failed.has(scope.id)) b.status(node, "Couldn't load these files.", "error", true);
    else if (!s.loaded) b.status(node, LOADING, "loading");
    else if ((s.children?.length ?? 0) === 0) b.status(node, "No files yet.", "muted");
    else walk(s.children ?? [], node, scope.id);
  }
}

const SANDBOX_BADGE: Partial<Record<FilesSandboxState, NonNullable<FilesNode["badge"]>>> = {
  stopped: { text: "Asleep", tone: "outline" },
  starting: { text: "Starting…", tone: "outline" },
  disk_full: { text: "Full", tone: "warning" },
  off: { text: "Off", tone: "outline" },
};
/** The rows are the last ones that arrived: the sandbox does not answer now. */
const STALE_BADGE = { text: "Not updated", tone: "warning" } as const;

function sortEntries(entries: readonly SandboxFileEntry[]): SandboxFileEntry[] {
  return [...entries].sort((a, b) =>
    a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : collator.compare(a.name, b.name),
  );
}

function addSandbox(b: Builder, sandbox: NonNullable<FilesTreeInput["sandbox"]>, agentName: string): void {
  // Files that arrived stay on screen in every state: only a sandbox with nothing to show says its state in a row.
  const listed = (sandbox.folders[""]?.length ?? 0) > 0;
  const failed = new Set(sandbox.failed);
  const unanswered = sandbox.stale || sandbox.state === "error" || sandbox.state === "timeout";
  const badge = listed && unanswered ? STALE_BADGE : SANDBOX_BADGE[sandbox.state];
  const root = b.add({
    id: "root:sandbox",
    kind: "root",
    root: "sandbox",
    label: "Sandbox",
    name: "Sandbox",
    accessibleName: badge ? `Sandbox, ${badge.text.replace(/…$/u, "").toLowerCase()}` : "Sandbox",
    ref: "",
    parent: null,
    children: [],
    icon: "container",
    ...(badge ? { badge } : {}),
    detail: badge?.text ?? "Files",
  });
  if (!listed && sandbox.retrying) {
    b.status(root, "Trying again…", "progress");
    return;
  }
  switch (listed ? "running" : sandbox.state) {
    case "off":
      b.status(root, "Turned off.", "muted");
      return;
    case "starting":
      b.status(root, "Waking the sandbox…", "progress");
      return;
    case "absent":
      b.status(root, "No sandbox files yet.", "muted");
      return;
    case "error":
      b.status(root, `Couldn't load ${agentName}'s sandbox.`, "error", true);
      return;
    case "timeout":
      b.status(root, `${agentName}'s sandbox didn't wake up.`, "error", true);
      return;
    default:
      break;
  }
  const fill = (parent: FilesNode, path: string) => {
    const list = sandbox.folders[path];
    if (!list && path !== "" && failed.has(path)) {
      b.status(parent, "Couldn't load this folder.", "error", true);
      return;
    }
    if (!list) {
      b.status(parent, LOADING, "loading");
      return;
    }
    if (list.length === 0 && path === "") {
      b.status(parent, "No sandbox files yet.", "muted");
      return;
    }
    for (const e of sortEntries(list)) {
      if (e.kind === "dir") {
        const ref = `${e.path}/`;
        const id = `sandbox:${ref}`;
        const folder = b.add({
          id,
          kind: "folder",
          root: "sandbox",
          label: e.name,
          name: e.name,
          accessibleName: `${e.name}, folder`,
          ref,
          parent: parent.id,
          children: [],
          icon: b.folderIcon(id),
          ...(e.hidden ? { hidden: true } : {}),
        });
        fill(folder, e.path);
      } else {
        const size = formatBytes(e.size ?? 0);
        b.add({
          id: `sandbox:${e.path}`,
          kind: "file",
          root: "sandbox",
          label: e.name,
          name: e.name,
          accessibleName: `${e.name}, ${size}`,
          ref: e.path,
          locator: b.locator("sandbox", e.path),
          parent: parent.id,
          trailing: size,
          detail: size,
          icon: fileIcon(e.name),
          ...(e.hidden ? { hidden: true } : {}),
        });
      }
    }
  };
  fill(root, "");
}

/** Only display items still present in the active viewer's tree, even during a failed refetch. */
export function recentDocs(
  { uploads, saved, agentName }: Pick<FilesTreeInput, "uploads" | "saved" | "agentName">,
  model: FilesTreeModel,
) {
  const rows: { node: FilesNode; date: string; source: string }[] = [];
  for (const item of uploads.items) {
    const node = model.nodes.get(`attachment:${item.attachmentId}`);
    if (node?.locator) rows.push({ node, date: item.createdAt, source: chatTitle(item, agentName) });
  }
  for (const item of saved.files) {
    const node = model.nodes.get(`saved:${item.id}`);
    if (node?.locator)
      rows.push({
        node,
        date: item.updatedAt,
        source: item.folder ? `Saved / ${item.folder.replace(/\/$/, "")}` : "Saved",
      });
  }
  return rows.sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, 6);
}

function addInChats(
  b: Builder,
  parent: FilesNode,
  uploads: FilesTreeInput["uploads"],
  agentName: string,
  now: Date,
) {
  if (uploads.status === "loading") {
    b.status(parent, LOADING, "loading");
    return;
  }
  if (uploads.status === "error") {
    b.status(parent, "Couldn't load your chat files.", "error", true);
    return;
  }
  if (uploads.items.length === 0) {
    b.status(parent, `No files in your chats with ${agentName} yet.`, "muted");
    return;
  }
  for (const item of uploads.items) {
    const chat = chatTitle(item, agentName);
    const short = fileShortDate(item.createdAt, now);
    b.add({
      id: `attachment:${item.attachmentId}`,
      kind: "file",
      root: "attachment",
      label: middleEllipsis(item.filename, 36),
      name: item.filename,
      accessibleName: `${item.filename}, from «${chat}», ${fileFullDate(item.createdAt)}`,
      ref: item.attachmentId,
      locator: b.locator("attachment", item.attachmentId),
      parent: parent.id,
      trailing: short,
      detail: `in «${chat}» · ${short}`,
      icon: fileIcon(item.filename),
    });
  }
  if (uploads.hasMore) {
    b.add({
      id: "more:attachment",
      kind: "more",
      root: "attachment",
      label: "Show 50 more",
      name: "Show 50 more",
      accessibleName: "Show 50 more",
      ref: "",
      parent: parent.id,
      icon: "more",
    });
  }
}

function addSaved(b: Builder, parent: FilesNode, saved: FilesTreeInput["saved"]) {
  if (saved.status === "loading") {
    b.status(parent, LOADING, "loading");
    return;
  }
  if (saved.status === "error") {
    b.status(parent, "Couldn't load your saved files.", "error", true);
    return;
  }
  if (saved.files.length === 0) {
    b.status(parent, "Nothing saved yet.", "muted");
    return;
  }

  // A folder exists only through its files: build `seg/…/` prefixes, then attach folders before files, each by name.
  type Dir = { folders: Map<string, Dir>; files: SavedFile[] };
  const top: Dir = { folders: new Map(), files: [] };
  for (const f of saved.files) {
    let dir = top;
    for (const seg of f.folder.split("/").filter(Boolean)) {
      let next = dir.folders.get(seg);
      if (!next) {
        next = { folders: new Map(), files: [] };
        dir.folders.set(seg, next);
      }
      dir = next;
    }
    dir.files.push(f);
  }
  const emit = (dir: Dir, into: FilesNode, prefix: string) => {
    for (const name of [...dir.folders.keys()].sort(collator.compare)) {
      const ref = `${prefix}${name}/`;
      const id = `saved:${ref}`;
      const folder = b.add({
        id,
        kind: "folder",
        root: "saved",
        label: name,
        name,
        accessibleName: `${name}, folder`,
        ref,
        parent: into.id,
        children: [],
        icon: b.folderIcon(id),
      });
      const sub = dir.folders.get(name);
      if (sub) emit(sub, folder, ref);
    }
    for (const f of [...dir.files].sort((x, y) => collator.compare(x.name, y.name))) {
      const size = formatBytes(f.size);
      b.add({
        id: `saved:${f.id}`,
        kind: "file",
        root: "saved",
        label: f.name,
        name: f.name,
        accessibleName: `${f.name}, ${size}`,
        ref: f.id,
        locator: b.locator("saved", f.id),
        parent: into.id,
        trailing: size,
        detail: size,
        icon: fileIcon(f.name),
      });
    }
  };
  emit(top, parent, "");
}

export const ROOT_TITLES = {
  automation: "Jobs",
  connector: "Connectors",
  "skill-card": "Skills",
} as const;
function addCards(
  b: Builder,
  input: FilesTreeInput,
  root: CardRoot,
  entries: readonly CardListEntry[],
  now: Date,
) {
  const title = ROOT_TITLES[root];
  const n = entries.length;
  const noun = root === "automation" ? "task" : root === "connector" ? "service" : "skill";
  const detail = n + " " + noun + (n === 1 ? "" : "s");
  const heading = b.add({
    id: "root:" + root,
    kind: "root",
    root,
    label: title,
    name: title,
    accessibleName: title,
    ref: "",
    parent: null,
    children: [],
    icon: root,
    detail,
  });
  if (!entries.length)
    b.status(
      heading,
      root === "automation"
        ? "Nothing scheduled."
        : root === "connector"
          ? "No connectors."
          : "No skills in use.",
      "muted",
    );
  for (const entry of entries) {
    if (entry.kind === "skill") {
      const folder = b.add({
        id: "skill-folder:" + entry.id,
        kind: "folder",
        root,
        label: entry.title,
        name: entry.title,
        accessibleName: entry.title,
        ref: entry.id,
        parent: heading.id,
        children: [],
        icon: "folder",
        trailing: entry.trailing.value,
        detail: entry.trailing.value,
      });
      const files = input.skillFiles?.[entry.id];
      if (!files) {
        b.status(folder, LOADING, "loading");
        continue;
      }
      for (const file of [...files].sort((a, b) =>
        a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : collator.compare(a, b),
      )) {
        const main = file === "SKILL.md";
        b.add({
          id: root + ":" + entry.id + (main ? "" : "/" + file),
          kind: "file",
          root,
          cardRef: entry.ref,
          ...(main ? {} : { skillPath: file }),
          ref: entry.id + "/" + file,
          parent: folder.id,
          name: file,
          label: file,
          accessibleName: main ? "SKILL.md, card" : file,
          icon: main ? root : fileIcon(file),
          ...(main ? { trailing: "card" } : {}),
        });
      }
      continue;
    }
    const { kind, value } = entry.trailing;
    const trailing =
      kind === "schedule" && Number.isFinite(Date.parse(value)) ? fileShortDate(value, now) : value;
    const name = cardFileName(entry.title);
    b.add({
      id: root + ":" + entry.id,
      kind: "file",
      root,
      label: entry.title,
      name,
      ref: entry.id,
      cardRef: entry.ref,
      accessibleName: entry.title + ", card, " + trailing,
      parent: heading.id,
      trailing,
      detail: trailing,
      icon: root,
    });
  }
  return heading.id;
}

/** Every root's rows from each root's own answer (UI-SPEC § 2.2, § 2.3). */
export function buildFilesTree(input: FilesTreeInput): FilesTreeModel {
  const b = new Builder(input.agentId, new Set(input.expanded));
  const now = input.now ?? new Date();
  const rootIds: string[] = [];
  const uploads = b.add({
    id: "root:uploads",
    kind: "root",
    root: "uploads",
    label: "Uploads",
    name: "Uploads",
    accessibleName: "Uploads",
    ref: "",
    parent: null,
    children: [],
    icon: "paperclip",
    detail: "In chats · Saved",
  });
  rootIds.push(uploads.id);
  const inChats = b.add({
    id: "group:attachment",
    kind: "group",
    root: "attachment",
    label: "In chats",
    name: "In chats",
    accessibleName: "In chats",
    ref: "",
    parent: uploads.id,
    children: [],
    icon: "messages",
  });
  addInChats(b, inChats, input.uploads, input.agentName, now);
  const saved = b.add({
    id: "group:saved",
    kind: "group",
    root: "saved",
    label: "Saved",
    name: "Saved",
    accessibleName: "Saved",
    ref: "",
    parent: uploads.id,
    children: [],
    icon: "folder-down",
  });
  addSaved(b, saved, input.saved);
  if (input.sandbox) {
    addSandbox(b, input.sandbox, input.agentName);
    rootIds.push("root:sandbox");
  }
  if (input.memory) {
    addMemory(b, input.memory);
    rootIds.push("root:memory");
  }
  for (const root of CARD_ROOTS) {
    const entries = input.cards?.[root];
    if (entries) rootIds.push(addCards(b, input, root, entries, now));
  }
  return { nodes: b.nodes, rootIds, agentId: input.agentId, agentName: input.agentName };
}

// ---------------------------------------------------------------- name search (D-04, D-45, UI-SPEC § 2.5)

export interface FilesSearchResult {
  /** The tree node id (In chats results from the server use the same `attachment:<id>` form). */
  id: string;
  root: FileRootKey;
  name: string;
  /** The matched range of `name` (`[start, end)`), null when the server matched something else. */
  match: readonly [number, number] | null;
  /** Where it is: "Personal › notes", "reports", "in «Supplier contract»", "Saved › contracts"; `""` at the top. */
  folder: string;
  icon: FilesIcon;
  locator: FileLocator;
  /** The node's badge (07.26 D-17: Imported), shown after the folder. */
  badge?: FilesBadge;
}

export interface FilesSearchGroup {
  root: "memory" | "sandbox" | "uploads";
  label: "Memory" | "Sandbox" | "Uploads";
  results: FilesSearchResult[];
  /** More than `FILES_SEARCH_CAP` matched; only the first ones are kept. */
  capped: boolean;
  /** The Sandbox group's note (N3): only opened folders are searched. */
  note?: string;
  /** The Uploads group's server answer for In chats. */
  status: "ready" | "pending" | "error";
}

/** The page's In chats search answer (`useUploads(agentId, q)`), absent below 2 characters. */
export interface UploadsSearchAnswer {
  status: "ready" | "pending" | "error";
  items: readonly UploadItem[];
}

/** Lowercase per UTF-16 unit, so indices in the folded text are indices in the name. */
const fold = (s: string) =>
  Array.from(s, (c) => {
    const l = c.toLowerCase();
    return l.length === c.length ? l : c;
  }).join("");

function matchOf(name: string, q: string): readonly [number, number] | null {
  const at = fold(name).indexOf(q);
  return at < 0 ? null : [at, at + q.length];
}

/** The node's ancestors' labels below its root heading, top first. */
function ancestors(model: FilesTreeModel, node: FilesNode): FilesNode[] {
  const out: FilesNode[] = [];
  for (let p = node.parent ? model.nodes.get(node.parent) : undefined; p; ) {
    if (p.kind === "root") break;
    out.unshift(p);
    p = p.parent ? model.nodes.get(p.parent) : undefined;
  }
  return out;
}

/** Depth-first, in tree order. */
function* walkFiles(model: FilesTreeModel, from: string): Generator<FilesNode> {
  const node = model.nodes.get(from);
  if (!node) return;
  if (node.kind === "file") yield node;
  for (const c of node.children ?? []) yield* walkFiles(model, c);
}

function cap(group: Omit<FilesSearchGroup, "capped">): FilesSearchGroup {
  const capped = group.results.length > FILES_SEARCH_CAP;
  return { ...group, results: group.results.slice(0, FILES_SEARCH_CAP), capped };
}

/**
 * Name search (UI-SPEC § 2.5): case-insensitive over the loaded memory and sandbox files and the Saved list; In chats
 * from the server answer the page passes. A root the model does not hold is never searched.
 */
export function searchFilesTree(
  model: FilesTreeModel,
  query: string,
  uploads?: UploadsSearchAnswer,
): { groups: FilesSearchGroup[]; empty: boolean } {
  const q = fold(query.trim());
  if (q === "") return { groups: [], empty: false };
  const local = (from: string, folder: (n: FilesNode) => string): FilesSearchResult[] => {
    const out: FilesSearchResult[] = [];
    for (const n of walkFiles(model, from)) {
      const name = n.root === "memory" && matchOf(n.label, q) ? n.label : n.name;
      const match = matchOf(name, q);
      if (!match || !n.locator) continue;
      out.push({
        id: n.id,
        root: n.locator.root,
        name,
        match,
        folder: folder(n),
        icon: n.icon,
        locator: n.locator,
        ...(n.badge ? { badge: n.badge } : {}),
      });
    }
    return out;
  };
  const groups: FilesSearchGroup[] = [];

  const chats: FilesSearchResult[] = (uploads?.status === "ready" ? uploads.items : []).flatMap((item) => {
    return [
      {
        id: `attachment:${item.attachmentId}`,
        root: "attachment" as const,
        name: item.filename,
        match: matchOf(item.filename, q),
        folder: `in «${chatTitle(item, model.agentName)}»`,
        icon: fileIcon(item.filename),
        locator: { root: "attachment" as const, agentId: model.agentId, ref: item.attachmentId },
      },
    ];
  });
  const savedResults = local("group:saved", (n) =>
    [
      "Saved",
      ...ancestors(model, n)
        .filter((a) => a.kind === "folder")
        .map((a) => a.name),
    ].join(" › "),
  );
  const uploadsStatus = uploads?.status ?? "ready";
  const uploadResults = [...chats, ...savedResults];
  if (uploadResults.length > 0 || uploadsStatus !== "ready") {
    groups.push(cap({ root: "uploads", label: "Uploads", results: uploadResults, status: uploadsStatus }));
  }
  if (model.nodes.has("root:sandbox")) {
    const results = local("root:sandbox", (n) =>
      ancestors(model, n)
        .map((a) => a.name)
        .join(" › "),
    );
    if (results.length > 0) {
      groups.push(
        cap({ root: "sandbox", label: "Sandbox", results, note: SANDBOX_SEARCH_NOTE, status: "ready" }),
      );
    }
  }
  if (model.nodes.has("root:memory")) {
    const results = local("root:memory", (n) =>
      ancestors(model, n)
        .map((a) => a.label)
        .join(" › "),
    );
    if (results.length > 0) groups.push(cap({ root: "memory", label: "Memory", results, status: "ready" }));
  }
  return { groups, empty: groups.length === 0 };
}

// ---------------------------------------------------------------- phone levels (UI-SPEC § 2.4)

export interface FilesLevel {
  /** The level's node (`null` on level 0). */
  node: FilesNode | null;
  title: string;
  /** The level Back goes to: `FILES_HOME_ID` for a root, the parent's id deeper, `null` on level 0 (All chats). */
  backId: string | null;
  backLabel: string;
  rows: FilesNode[];
}

/** One phone level: the roots on level 0, else the children of a root, group, scope or folder. */
export function filesLevel(model: FilesTreeModel, nodeId: string | null): FilesLevel {
  const node = nodeId && nodeId !== FILES_HOME_ID ? model.nodes.get(nodeId) : undefined;
  const pick = (ids: readonly string[]) =>
    ids.map((id) => model.nodes.get(id)).filter((n): n is FilesNode => n !== undefined);
  if (!node || node.kind === "file" || node.kind === "more" || node.kind === "status") {
    return { node: null, title: "Docs", backId: null, backLabel: "All chats", rows: pick(model.rootIds) };
  }
  const parent = node.parent ? model.nodes.get(node.parent) : undefined;
  return {
    node,
    title: node.label,
    backId: parent ? parent.id : FILES_HOME_ID,
    backLabel: `Back to ${parent ? parent.label : "Docs"}`,
    rows: pick(node.children ?? []),
  };
}
