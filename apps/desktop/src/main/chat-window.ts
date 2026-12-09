// 07.23 (D-06, D-18): "Open in a window" for one agent chat on the desktop app. The web app's every `window.open`
// stays denied (security.ts); instead the main window asks over a checked IPC call with a conversation id only, and
// this module builds the same-origin URL and keeps one window per chat (a second ask focuses it). No Electron imports
// (unit-tested): the main process injects the window factory, which adds the hardened preferences and the navigation
// pin.

import { OpenChatWindowArgs, type OpenChatWindowResult, parseArgs } from "../shared/ipc";

/** UI-SPEC § 7.6: 480 × 760, never smaller than 360 × 480, minimal chrome. No web preferences here (main adds them). */
export const CHAT_WINDOW_OPTIONS = Object.freeze({
  width: 480,
  height: 760,
  minWidth: 360,
  minHeight: 480,
  autoHideMenuBar: true,
});

/** The fixed path of an agent chat in window mode (the web's bare `?window=1` layout, plan 07.23-30). */
const chatPath = (conversationId: string) => `/agent/c/${conversationId}?window=1`;

/**
 * The chat window's URL: the configured web origin (any path, query or fragment dropped) + the fixed agent chat path.
 * `null` when no web origin is configured, it is not an http(s) URL, or the id is not a conversation id: the renderer
 * never contributes anything but the id, and the id never becomes a path.
 */
export function chatWindowUrl(origin: string | null, conversationId: string): string | null {
  if (!origin) return null;
  const id = OpenChatWindowArgs.safeParse(conversationId);
  if (!id.success) return null;
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return null;
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") return null;
  return `${base.origin}${chatPath(id.data.toLowerCase())}`;
}

/** The part of an Electron `BrowserWindow` the registry uses. */
export interface ChatWindowHandle {
  focus(): void;
  show(): void;
  restore(): void;
  isMinimized(): boolean;
  isDestroyed(): boolean;
  close(): void;
  once(event: "closed", listener: () => void): unknown;
}

export interface ChatWindows {
  /** Opens the chat's window, or focuses it when it is already open. Throws on anything but a conversation id. */
  open(conversationId: string): OpenChatWindowResult;
  /** Closes every chat window (the app quits). */
  closeAll(): void;
}

export function createChatWindows(deps: {
  /** Makes a hardened, navigation-pinned window and starts loading `url` in it. */
  create: (url: string) => ChatWindowHandle;
  /** The configured web origin, read on every call (a server change applies at once); `null` before onboarding. */
  origin: () => string | null;
}): ChatWindows {
  const windows = new Map<string, ChatWindowHandle>();

  return {
    open(conversationId) {
      const key = parseArgs(OpenChatWindowArgs, conversationId).toLowerCase();
      const open = windows.get(key);
      if (open && !open.isDestroyed()) {
        if (open.isMinimized()) open.restore();
        open.show();
        open.focus();
        return { ok: true, focused: true };
      }
      windows.delete(key);
      const url = chatWindowUrl(deps.origin(), key);
      if (!url) return { ok: false, reason: "no_server" };
      const win = deps.create(url);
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
