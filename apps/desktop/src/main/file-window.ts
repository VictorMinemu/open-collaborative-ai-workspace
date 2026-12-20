// 07.25 (D-24, D-48): "Open in window" for one file on the desktop app. The web app's every `window.open` stays denied
// (security.ts). The main window asks over a checked IPC call with a root-specific locator. This
// module builds the same-origin URL of the agent's files route in window mode and keeps one window per file (a second
// ask focuses it). No Electron imports (unit-tested): the main process injects the window factory, which adds the
// hardened preferences and the navigation pin.

import { OpenFileWindowArgs, type OpenFileWindowResult, parseArgs } from "../shared/ipc";
import { normalizeServerUrl } from "../shared/urls";
import type { ChatWindowHandle } from "./chat-window";

/**
 * UI-SPEC § 3.3.3: 720 × 860. The viewer is responsive down to the phone layout, so the chat window's minimum of
 * 360 × 480 is kept. No web preferences here (main adds them).
 */
export const FILE_WINDOW_OPTIONS = Object.freeze({
  width: 720,
  height: 860,
  minWidth: 360,
  minHeight: 480,
  autoHideMenuBar: true,
});

/** The web route's root: the dock calls the uploads root `attachment`. */
type RouteRoot = "memory" | "sandbox" | "uploads" | "saved";

/** Checked args in the one form the URL and the window key are built from (lower-case id, route root). */
type CheckedFile =
  | { agentId: string; root: RouteRoot; ref: string }
  | Extract<OpenFileWindowArgs, { root: "shared" }>;
function normalise(args: OpenFileWindowArgs): CheckedFile {
  if (args.root === "shared") return { ...args, itemId: args.itemId.toLowerCase() };
  return {
    agentId: args.agentId.toLowerCase(),
    root: args.root === "attachment" ? "uploads" : args.root,
    ref: args.ref,
  };
}

function filePath(args: CheckedFile): string {
  if (args.root === "shared")
    return `/agent/files/shared/${args.itemId}/${args.generation}/${args.version}?window=1`;
  const segments = args.ref.split("/").map(encodeURIComponent).join("/");
  return `/agent/${args.agentId}/files/${args.root}/${segments}?window=1`;
}

function baseOrigin(origin: string | null): string | null {
  if (!origin) return null;
  try {
    return normalizeServerUrl(origin);
  } catch {
    return null;
  }
}

/** Encode each validated root-relative segment for the installed router. */
export function fileWindowUrl(origin: string | null, args: unknown): string | null {
  const base = baseOrigin(origin);
  if (!base) return null;
  const parsed = OpenFileWindowArgs.safeParse(args);
  if (!parsed.success) return null;
  return filePath(normalise(parsed.data));
}

export interface FileWindows {
  /** Opens the file's window, or focuses it when it is already open. Throws on anything but `OpenFileWindowArgs`. */
  open(args: unknown): OpenFileWindowResult;
  /** Closes every file window (the app quits). */
  closeAll(): void;
}

export function createFileWindows(deps: {
  /** Makes a hardened, navigation-pinned window and starts loading `url` in it. */
  create: (url: string) => ChatWindowHandle;
  /** The configured web origin, read on every call (a server change applies at once); `null` before onboarding. */
  origin: () => string | null;
}): FileWindows {
  const windows = new Map<string, ChatWindowHandle>();

  return {
    open(args) {
      const file = normalise(parseArgs(OpenFileWindowArgs, args));
      const key = filePath(file);
      const open = windows.get(key);
      if (open && !open.isDestroyed()) {
        if (open.isMinimized()) open.restore();
        open.show();
        open.focus();
        return { ok: true, focused: true };
      }
      windows.delete(key);
      const base = baseOrigin(deps.origin());
      if (!base) return { ok: false, reason: "no_server" };
      const win = deps.create(key);
      windows.set(key, win);
      win.once("closed", () => {
        // A late `closed` of a window already replaced never forgets its replacement.
        if (windows.get(key) === win) windows.delete(key);
      });
      return { ok: true, focused: false };
    },
    closeAll() {
      const open = [...windows.values()];
      windows.clear();
      for (const win of open) if (!win.isDestroyed()) win.close();
    },
  };
}
