import { Id, type SharedFileRef } from "@ocw/contracts";
import {
  FILE_ROOT_KEYS,
  type FileRootKey,
  fileInPath,
  isFolderRef,
  isValidFileRef,
  locatorKey,
  sharedFilePath,
} from "./file-refs";

/**
 * The right dock's pure rules (07.23 D-06, UI-SPEC § 7.1-7.5). One dock in the app shell holds one typed item at a time;
 * the person resizes it between 320 px and half the viewport, collapses it to a strip, and the browser remembers it
 * (`ocw.shell`, never the server). Everything read back from storage is untrusted (T-07.23-30-03): an unknown kind or a
 * malformed id drops the item, a bad width falls back to the default and every width is clamped to the viewport.
 */

/**
 * What the dock holds. Group 1 (07.23): a personal agent's chat. Group 3 (07.25 D-24): a file of an agent's Files view
 * (`root` + a root-relative `ref`, never a host path; a file, never a folder). Reserved, not rendered yet:
 * `work_session` (group K, a Work Zone session). `dock-content.tsx` switches over `kind` exhaustively, so adding a kind
 * here fails the type check until the dock renders it.
 */
export type DockItem =
  | { kind: "agent_chat"; conversationId: string; agentId: string }
  | { kind: "shared"; target: SharedFileRef }
  | { kind: "file"; root: FileRootKey; ref: string; agentId: string };

export type DockItemKind = DockItem["kind"];

export interface DockPrefs {
  item: DockItem | null;
  /** The expanded width in px (clamped to the viewport on read and on every change). */
  width: number;
  collapsed: boolean;
  /** The collapse came from a channel thread panel opening (≥ 1280); its closing re-expands the dock. */
  autoCollapsed: boolean;
}

export const DOCK_MIN_WIDTH = 320;
export const DOCK_DEFAULT_WIDTH = 400;
/** From this viewport width the dock pushes the page; below it overlays; below `DOCK_OVERLAY_FROM` it is a sheet. */
export const DOCK_PUSH_FROM = 1280;
export const DOCK_OVERLAY_FROM = 768;
const KEY_STEP = 16;
const KEY_BIG_STEP = 64;

export const DEFAULT_DOCK_PREFS: DockPrefs = Object.freeze({
  item: null,
  width: DOCK_DEFAULT_WIDTH,
  collapsed: false,
  autoCollapsed: false,
});

export type DockMode = "push" | "overlay" | "sheet";

/** The layout a viewport width gets (§ 7.2): push ≥ 1280, overlay 768-1279, a full-screen sheet below. */
export function dockMode(viewport: number): DockMode {
  if (viewport >= DOCK_PUSH_FROM) return "push";
  if (viewport >= DOCK_OVERLAY_FROM) return "overlay";
  return "sheet";
}

/** The widest the dock may be: half the viewport, never under the minimum. */
export function dockMaxWidth(viewport: number): number {
  return Math.max(DOCK_MIN_WIDTH, Math.round(viewport * 0.5));
}

/** A width inside 320 … round(0.5 × viewport); a non-number is the default. */
export function clampDockWidth(width: number, viewport: number): number {
  const w = Number.isFinite(width) ? Math.round(width) : DOCK_DEFAULT_WIDTH;
  return Math.min(dockMaxWidth(viewport), Math.max(DOCK_MIN_WIDTH, w));
}

/**
 * The separator's keys (§ 7.4, WAI-ARIA window splitter). Its value is the dock's width, so moving the bar left widens
 * the dock: ← +16, → −16, Shift ±64, Home the minimum, End the maximum. Any other key is null (Enter, the collapse key,
 * is the caller's).
 */
export function dockKeyStep(key: string, width: number, shift: boolean, viewport: number): number | null {
  const step = shift ? KEY_BIG_STEP : KEY_STEP;
  switch (key) {
    case "ArrowLeft":
      return clampDockWidth(width + step, viewport);
    case "ArrowRight":
      return clampDockWidth(width - step, viewport);
    case "Home":
      return DOCK_MIN_WIDTH;
    case "End":
      return dockMaxWidth(viewport);
    default:
      return null;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is string => Id.safeParse(v).success;

const isRootKey = (v: unknown): v is FileRootKey => FILE_ROOT_KEYS.includes(v as FileRootKey);

/**
 * A stored item, rebuilt from its known fields only; anything else (unknown kind, bad ids, a file ref that is not a
 * well-formed root-relative file reference, T-0725-11-T) is null.
 */
export function parseDockItem(raw: unknown): DockItem | null {
  if (!isRecord(raw)) return null;
  switch (raw.kind) {
    case "agent_chat":
      return isId(raw.conversationId) && isId(raw.agentId)
        ? { kind: "agent_chat", conversationId: raw.conversationId, agentId: raw.agentId }
        : null;
    case "file":
      return isId(raw.agentId) &&
        isRootKey(raw.root) &&
        typeof raw.ref === "string" &&
        isValidFileRef(raw.root, raw.ref) &&
        !isFolderRef(raw.ref)
        ? { kind: "file", root: raw.root, ref: raw.ref, agentId: raw.agentId }
        : null;
    default:
      return null;
  }
}

/** Stored dock prefs, each field checked on its own; corrupt values fall back to the default. */
export function parseDockPrefs(raw: unknown, viewport: number): DockPrefs {
  if (!isRecord(raw)) return { ...DEFAULT_DOCK_PREFS };
  const collapsed = raw.collapsed === true;
  return {
    item: parseDockItem(raw.item),
    width: clampDockWidth(typeof raw.width === "number" ? raw.width : DOCK_DEFAULT_WIDTH, viewport),
    collapsed,
    autoCollapsed: collapsed && raw.autoCollapsed === true,
  };
}

/**
 * The chat id (lowercase) a pathname shows in the Agent section (`/agent/<botId>/c/<id>` or `/agent/c/<id>`), else
 * null. The path is untrusted: only a well-formed id counts.
 */
export function agentChatInPath(pathname: string): string | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "agent") return null;
  let segment: string | undefined;
  if (parts.length === 3 && parts[1] === "c") segment = parts[2];
  else if (parts.length === 4 && parts[2] === "c") segment = parts[3];
  if (segment === undefined) return null;
  try {
    const id = decodeURIComponent(segment);
    return isId(id) ? id.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * The same-item rule (§ 7.1, U-2; 07.25 R4): the main view already shows the dock's item (the Agent section with that
 * chat open, or the Files page with that file open), so the dock is not rendered and no screen shows it twice.
 */
export function dockShownInMain(pathname: string, item: DockItem | null): boolean {
  if (!item) return false;
  switch (item.kind) {
    case "agent_chat":
      return agentChatInPath(pathname) === item.conversationId.toLowerCase();
    case "shared":
      return pathname === sharedFilePath(item.target);
    case "file": {
      const shown = fileInPath(pathname);
      return shown !== null && locatorKey(shown) === locatorKey(item);
    }
  }
}

/**
 * A channel thread panel opened or closed (≥ 1280, § 7.2, U-3): opening collapses an expanded dock and remembers the
 * collapse was automatic; closing re-expands only an automatic collapse. A manual collapse is never undone. Returns the
 * same object when nothing changes.
 */
export function dockAfterThreadPanel(prefs: DockPrefs, threadOpen: boolean): DockPrefs {
  if (!prefs.item) return prefs;
  if (threadOpen && !prefs.collapsed) return { ...prefs, collapsed: true, autoCollapsed: true };
  if (!threadOpen && prefs.collapsed && prefs.autoCollapsed) {
    return { ...prefs, collapsed: false, autoCollapsed: false };
  }
  return prefs;
}

/**
 * The dock on page load (§ 7.2, U-3): between 768 and 1279 it starts collapsed, so a small laptop opens on its page and
 * the chat is one click away; the push layout and the phone sheet keep what was stored.
 */
export function dockOnLoad(prefs: DockPrefs, mode: DockMode): DockPrefs {
  if (mode !== "overlay" || !prefs.item || prefs.collapsed) return prefs;
  return { ...prefs, collapsed: true, autoCollapsed: false };
}
