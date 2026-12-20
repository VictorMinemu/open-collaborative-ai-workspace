"use client";

import { Id, SharedFileRef } from "@ocw/contracts";
import { useCallback } from "react";
import { toast } from "sonner";
import { type OcwDesktopApi, useDesktop } from "./desktop";
import {
  FILE_ROOT_KEYS,
  type FileLocator,
  type FileRootKey,
  fileInPath,
  filesPath,
  isFolderRef,
  isValidFileRef,
  locatorKey,
  sharedFilePath,
} from "./file-refs";

/**
 * "Open in window" for a file (07.25 D-24, D-48; UI-SPEC § 3.3.3, R5), the file twin of `chat-window.ts`. On the desktop
 * app the checked IPC call takes `{ agentId, root, ref }` and nothing else: the main process validates it, builds the
 * same-origin URL itself and focuses a window already open for that file (plan 13). On the web it is a same-origin
 * 720 × 860 popup named per file, so a second open focuses the open one. The window renders the bare `?window=1` layout.
 * A locator that is not a well-formed file reference never reaches either (T-0725-11-T).
 */

export const FILE_WINDOW_FEATURES = "popup,width=720,height=860";

/** A file locator that names one file of an agent's Files view. */
export type WindowLocator = FileLocator & { agentId: string };

function isWindowLocator(locator: FileLocator): locator is WindowLocator {
  return (
    Id.safeParse(locator.agentId).success &&
    FILE_ROOT_KEYS.includes(locator.root as FileRootKey) &&
    isValidFileRef(locator.root, locator.ref) &&
    !isFolderRef(locator.ref)
  );
}

/** The window's same-origin path (the desktop main process builds the same one from the locator). */
export const fileWindowPath = (locator: WindowLocator) =>
  `${filesPath(locator.agentId, locator.root, locator.ref)}?window=1`;

/** FNV-1a (32 bits) from a given offset basis: a short, stable, non-cryptographic hash for window names. */
function fnv1a(text: string, basis: number): string {
  let h = basis >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** One name per file (root, agent and ref): opening it again focuses the open window. */
export function fileWindowName(locator: FileLocator): string {
  const key = locatorKey(locator);
  return `ocw-file-${fnv1a(key, 0x811c9dc5)}${fnv1a(key, 0x050c5d1f)}`;
}

/** `opened`, or `focused` (the desktop app already had it open); `blocked`: the browser refused the popup. */
export type FileWindowOutcome = "opened" | "focused" | "blocked" | "failed";

type WindowOpener = (url: string, target: string, features: string) => Window | null;

const browserOpen: WindowOpener = (url, target, features) => window.open(url, target, features);

/** Only the versioned viewer projection can cross this boundary. A rejected
 * desktop request must stay rejected even when a browser popup is available. */
export async function openSharedWindow(
  input: unknown,
  desktopApi: Pick<OcwDesktopApi, "openFileWindow"> | null,
  open: WindowOpener = browserOpen,
): Promise<FileWindowOutcome> {
  const parsed = SharedFileRef.safeParse(input);
  if (!parsed.success) return "failed";
  if (desktopApi) {
    if (!desktopApi.openFileWindow) return "failed";
    try {
      const result = await desktopApi.openFileWindow(parsed.data);
      return !result.ok ? "failed" : result.focused ? "focused" : "opened";
    } catch {
      return "failed";
    }
  }
  const path = sharedFilePath(parsed.data);
  const key = `ocw-shared-${fnv1a(path, 0x811c9dc5)}${fnv1a(path, 0x050c5d1f)}`;
  return open(`${path}?window=1`, key, FILE_WINDOW_FEATURES) ? "opened" : "blocked";
}

export async function openFileWindow(
  locator: FileLocator,
  desktopApi: Pick<OcwDesktopApi, "openFileWindow"> | null,
  open: WindowOpener = browserOpen,
): Promise<FileWindowOutcome> {
  if (!isWindowLocator(locator)) return "failed";
  const desktop = desktopApi?.openFileWindow;
  if (desktop) {
    try {
      const result = await desktop({ agentId: locator.agentId, root: locator.root, ref: locator.ref });
      if (!result.ok) return "failed";
      return result.focused ? "focused" : "opened";
    } catch {
      return "failed";
    }
  }
  return open(fileWindowPath(locator), fileWindowName(locator), FILE_WINDOW_FEATURES) ? "opened" : "blocked";
}

/** The Open in window action: opens (or focuses) the file's window and says so when it can't. */
export function useOpenFileWindow(): (locator: FileLocator) => void {
  const desktop = useDesktop();
  return useCallback(
    (locator: FileLocator) => {
      void openFileWindow(locator, desktop).then((outcome) => {
        if (outcome === "blocked") {
          toast.error("Your browser blocked the window. Allow pop-ups for this site and try again.");
        } else if (outcome === "failed") {
          toast.error("Couldn't open the window. Try again.");
        }
      });
    },
    [desktop],
  );
}

/**
 * The file a `?window=1` page shows: `/agent/<botId>/files/<root>/<ref…>` naming a file (not a folder) with `window=1`,
 * else null (the page renders in the app shell as usual). The path is untrusted and validated.
 */
export function windowFileRef(pathname: string, windowParam: string | null): FileLocator | null {
  if (windowParam !== "1") return null;
  const locator = fileInPath(pathname);
  return locator && !isFolderRef(locator.ref) ? locator : null;
}
