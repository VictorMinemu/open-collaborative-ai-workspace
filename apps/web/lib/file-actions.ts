import { type FileShareAccessRequest, MEMORY_LIMITS, type ViewerKind } from "@ocw/contracts";
import {
  type FileLocator,
  parseSkillFileRef,
  type SharedFileLocator,
  type SkillFileLocator,
} from "./file-refs";
import { ROOT_FILE_NOTE } from "./memory-edit";

/**
 * The one action model of Files (07.25 D-21, D-22, D-28, D-32, D-41, D-44; UI-SPEC § 11.1-11.3, R6, R21). Every
 * `FileActionMenu`, the viewer header, the dock, the window, the Sandbox tab, the memory tree and the chat attachments
 * render from `fileActions(item, ctx)`: the visible actions in D-21's order, each enabled or disabled with its reason
 * sentence. Pure and presentation only (T-0725-11-I): the item's permissions come from the server's answer (its source
 * fills them), and the API decides every act again.
 */

/** How a file is shown (equal to contracts' `ViewerKind`). */
export type FileViewerKind = ViewerKind;

/** The personal or team agent a file belongs to, as the viewer knows it. */
export interface FileAgent {
  id: string;
  name: string;
  /** One of the viewer's own personal agents (a team bot is not). */
  personal: boolean;
  enabled: boolean;
}

/** Every locator a viewer can show: a Files root's, or a skill file's (07.27 R6, the skill page's own root). */
export type ViewerLocator = FileLocator | SkillFileLocator | SharedFileLocator;

/** One file as its source (plan 21) describes it to the viewer. */
export interface FileItem<L extends ViewerLocator = FileLocator> {
  locator: L;
  name: string;
  size: number;
  contentType: string;
  viewerKind: FileViewerKind;
  /** The version a text write carries back (memory revision, sandbox sha256, Saved row version), else null. */
  version: string | number | null;
  /** The breadcrumb parts ("Uploads", "In chats"; "Sandbox", "reports"). */
  location: string[];
  /** The text can be edited in place here (a text file within the edit limit, in a root that allows it). */
  editable: boolean;
  /** The viewer may rename, move and delete it (memory `write`, a sandbox they manage, their own Saved file). */
  canChange: boolean;
  /** The viewer may only read it (the editor opens read-only). */
  readOnly: boolean;
  /** The memory scope's root file (`MEMORY.md`): edited, never renamed, moved or deleted. */
  rootFile?: boolean;
  agent: FileAgent | null;
  /** The message a chat attachment belongs to. */
  message?: { conversationId: string; messageId: string; title: string };
  previewUrl?: string;
  /** The file was deleted while it was open. */
  deleted?: boolean;
  /**
   * Memory only (07.26 D-17): the server says the file holds content from another assistant (`outside_content`). It
   * changes labels and offers Mark as reviewed; the API decides taint, loading and the review act on its own.
   */
  outsideContent?: boolean;
}

/** Where the actions show (UI-SPEC § 3.3). */
export type FileHost = "files" | "dock" | "window" | "sandbox-tab" | "dialog" | "chat" | "memory" | "skill";

/** A skill page's file (07.27 R6). */
export function isSkillItem(item: FileItem<ViewerLocator>): item is FileItem<SkillFileLocator> {
  return item.locator.root === "skill";
}

/** A Files root's file (the four roots of 07.25). */
export function isFilesItem(item: FileItem<ViewerLocator>): item is FileItem {
  return item.locator.root !== "skill" && item.locator.root !== "shared";
}

/** The place a file's actions are asked for. */
export interface FileHostContext {
  host: FileHost;
  /** The menu is inside the viewer of this file (its header, the dock, the window, the lightbox): no Open. */
  inViewer: boolean;
  /** The dock already shows this file: no Open in panel. */
  dockShowsIt: boolean;
  /** Windows can open here (viewport ≥ 768, 07.23 § 7.6). */
  windows: boolean;
  /** The message the menu sits in, if any: Go to message is hidden there. */
  messageId: string | null;
  /** The memory module is on for the viewer. */
  memoryOn: boolean;
  /** The viewer's Saved files are at their quota. */
  savedFull: boolean;
  /** The viewer has a personal agent (Saved files live in Files, an agent's view). */
  hasPersonalAgent: boolean;
  /** The chat the file was opened from, and whether the viewer may post in it. */
  openedFrom: { conversationId: string; title: string; canPost: boolean } | null;
}

/** D-21's items plus the two root-specific extras (`go`, `copy-path`), in menu order. */
export type FileActionId =
  | "open"
  | "panel"
  | "window"
  | "go"
  | "download"
  | "ask"
  | "save"
  | "memory"
  | "send"
  | "share"
  | "copy-path"
  | "review"
  | "rename"
  | "move"
  | "delete";

export type ShareIntent = {
  target: FileShareAccessRequest;
  memoryRef?: string;
  open: (target: FileShareAccessRequest) => void;
};
function matchesShareSource(item: FileItem, intent: ShareIntent | null | undefined) {
  if (!intent?.open || item.deleted || !("ref" in intent.target)) return false;
  const { root, ref } = item.locator;
  const target = intent.target.ref;
  if (target.root !== root) return false;
  switch (target.root) {
    case "saved":
      return target.savedFileId === ref;
    case "attachment":
      return target.attachmentId === ref;
    case "memory":
      return !item.outsideContent && intent.memoryRef === ref;
    default:
      return false;
  }
}
export function dispatchFileShare(item: FileItem, intent: ShareIntent | null | undefined) {
  if (intent && matchesShareSource(item, intent)) intent.open(intent.target);
}

export interface FileAction {
  id: FileActionId;
  enabled: boolean;
  /** Why it can't run here (only when disabled), already worded for the viewer. */
  reason?: string;
}

/**
 * Every reason sentence (UI-SPEC § 11.3, the binding copy; D-28 replaces the memory wording). `{Agent}` is the item's
 * agent name.
 */
export const FILE_REASONS = Object.freeze({
  deleted: "This file was deleted.",
  askNotOwn: "Ask about files in your own agent's chats.",
  askOff: "{Agent} is turned off.",
  saveSandbox: "Only chat files can be saved here. Ask {Agent} to send it in a chat.",
  saveFull: "Your saved files are full. Delete some to save more.",
  saveNoAgent: "Files needs a personal agent. Create one in Agent.",
  memoryNotText: "Only text files can go to memory.",
  memoryTooLarge: "Memory files can be up to 256 KB.",
  sendSandbox: "Only chat and saved files can be sent. Ask {Agent} to send it in a chat.",
  sendMemory: "Memory files can't be sent. Open it and copy the text.",
  partOfMessage: "Part of a message.",
  readOnly: "You can read this file but not change it.",
  rootFile: ROOT_FILE_NOTE,
  reviewReadOnly: "You can read this memory but not change it.",
  skillRoot: "Every skill needs a SKILL.md at its root.",
});

export type FileReasonKey = keyof typeof FILE_REASONS;

/** A reason with `{Agent}` filled in (a file without an agent says "the agent"). */
function reason(key: FileReasonKey, item: FileItem): string {
  return FILE_REASONS[key].replaceAll("{Agent}", item.agent?.name ?? "the agent");
}

/** Save to memory takes Markdown and plain text (D-32). */
const MEMORY_EXTENSIONS = [".md", ".txt"];

function isMemoryText(name: string): boolean {
  const lower = name.toLowerCase();
  return MEMORY_EXTENSIONS.some((ext) => lower.endsWith(ext) && lower.length > ext.length);
}

/** Why Ask can't run for this file, or null when it can (§ 9.1, D-41: only the viewer's personal agents, when on). */
export function askRefusal(item: FileItem): FileReasonKey | null {
  if (item.deleted) return "deleted";
  if (!item.agent?.personal) return "askNotOwn";
  if (!item.agent.enabled) return "askOff";
  return null;
}

/** Why Rename…, Move… and Delete… can't run, or null. */
function changeRefusal(item: FileItem): FileReasonKey | null {
  if (item.deleted) return "deleted";
  if (item.locator.root === "attachment") return "partOfMessage";
  if (!item.canChange) return "readOnly";
  if (item.locator.root === "memory" && item.rootFile) return "rootFile";
  return null;
}

/** Why Mark as reviewed can't run on a flagged memory file, or null (07.26 D-17; the root file may be reviewed). */
function reviewRefusal(item: FileItem): FileReasonKey | null {
  if (item.deleted) return "deleted";
  if (!item.canChange) return "reviewReadOnly";
  return null;
}

/** Why Save to Files can't run on a chat attachment, or null (Saved and Memory never offer it). */
function saveRefusal(item: FileItem, ctx: FileHostContext): FileReasonKey | null {
  if (item.deleted) return "deleted";
  if (item.locator.root === "sandbox") return "saveSandbox";
  if (!ctx.hasPersonalAgent) return "saveNoAgent";
  if (ctx.savedFull) return "saveFull";
  return null;
}

function memoryRefusal(item: FileItem): FileReasonKey | null {
  if (item.deleted) return "deleted";
  if (!isMemoryText(item.name)) return "memoryNotText";
  if (item.size > MEMORY_LIMITS.fileBytes) return "memoryTooLarge";
  return null;
}

/** D-44: only Garage objects (chat attachments and Saved files) are copied into a chat. */
function sendRefusal(item: FileItem): FileReasonKey | null {
  if (item.deleted) return "deleted";
  if (item.locator.root === "sandbox") return "sendSandbox";
  if (item.locator.root === "memory") return "sendMemory";
  return null;
}

/**
 * The actions this file offers here, in D-21's order (Open, Open in panel, Open in window, Go to message | Download,
 * Ask about this, Save to Files, Save to memory…, Send to a chat…, Copy path | Mark as reviewed, Rename…, Move…,
 * Delete…). Hidden actions
 * are absent (§ 11.2); disabled ones carry their reason (§ 11.3). Download, Open, Open in panel and Open in window are
 * never disabled. Memory offers no person proposals (D-28).
 */
export function fileActions(
  viewerItem: FileItem<ViewerLocator>,
  ctx: FileHostContext,
  sharing?: ShareIntent | null,
): FileAction[] {
  if (!isFilesItem(viewerItem)) return isSkillItem(viewerItem) ? skillFileActions(viewerItem) : [];
  const item = viewerItem;
  const actions: FileAction[] = [];
  const add = (id: FileActionId, refusal: FileReasonKey | null = null) => {
    actions.push(refusal ? { id, enabled: false, reason: reason(refusal, item) } : { id, enabled: true });
  };
  const { root, agentId } = item.locator;
  const deleted: FileReasonKey | null = item.deleted ? "deleted" : null;

  // open: the viewer, the dock and the window need an agent's Files view (the `/memory` page has none).
  if (!ctx.inViewer) add("open");
  if (agentId !== null && ctx.host !== "window" && !ctx.dockShowsIt) add("panel");
  if (agentId !== null && ctx.host !== "window" && ctx.windows) add("window");
  if (item.message && item.message.messageId !== ctx.messageId) add("go", deleted);

  // share
  add("download");
  add("ask", askRefusal(item));
  if (root === "attachment" || root === "sandbox") add("save", saveRefusal(item, ctx));
  if (root !== "memory" && ctx.memoryOn) add("memory", memoryRefusal(item));
  add("send", sendRefusal(item));
  if (sharing !== undefined && root !== "sandbox") {
    if (matchesShareSource(item, sharing)) add("share");
    else
      actions.push({
        id: "share",
        enabled: false,
        reason: "Only eligible files you can share are available.",
      });
  }
  if (root === "memory") add("copy-path", deleted);

  // change (07.26 D-17: Mark as reviewed first, only on a memory file the server flagged as imported)
  if (root === "memory" && item.outsideContent === true) add("review", reviewRefusal(item));
  const change = changeRefusal(item);
  add("rename", change);
  add("move", change);
  add("delete", change);
  return actions;
}

/**
 * A skill file's actions (07.27 R6, UI-SPEC § 2.4): Download and Copy path, and on the maintainer's working copy
 * Rename… and Delete… (never on the root `SKILL.md`). No Ask, Save, Send or Move: a skill file stays in its skill.
 */
function skillFileActions(item: FileItem<SkillFileLocator>): FileAction[] {
  const actions: FileAction[] = [
    { id: "download", enabled: true },
    { id: "copy-path", enabled: true },
  ];
  const parsed = parseSkillFileRef(item.locator.ref);
  if (parsed?.version !== "working" || !item.canChange) return actions;
  const refusal: FileReasonKey | null = item.deleted
    ? "deleted"
    : parsed.path === "SKILL.md"
      ? "skillRoot"
      : null;
  for (const id of ["rename", "delete"] as const) {
    actions.push(refusal ? { id, enabled: false, reason: FILE_REASONS[refusal] } : { id, enabled: true });
  }
  return actions;
}

/**
 * The context of an act that reads only the item (07.26 D-17): a control inside the open viewer (the imported strip)
 * runs one act on the file it shows, so nothing here hides or opens anything else.
 */
export function viewerActionContext(host: FileHost): FileHostContext {
  return {
    host,
    inViewer: true,
    dockShowsIt: true,
    windows: false,
    messageId: null,
    memoryOn: true,
    savedFull: false,
    hasPersonalAgent: true,
    openedFrom: null,
  };
}

/** Where an Ask about this file goes (§ 9.2, R21). */
export type AskTarget =
  | { kind: "chat"; conversationId: string; title: string }
  | { kind: "new"; agentId: string }
  | null;

/**
 * The only decision of whether the Ask composer shows and where the question goes (D-19, D-41): the chat the file was
 * opened from when the viewer can post in it, else a new chat with the file's personal agent, else null (no composer;
 * the menu's Ask about this shows the reason).
 */
export function askTarget(item: FileItem, ctx: FileHostContext): AskTarget {
  if (askRefusal(item) || !item.agent) return null;
  const from = ctx.openedFrom;
  if (from?.canPost) return { kind: "chat", conversationId: from.conversationId, title: from.title };
  return { kind: "new", agentId: item.agent.id };
}
