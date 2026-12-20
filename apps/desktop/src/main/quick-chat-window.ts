import { INSTALLED_WORKSPACE_ORIGIN } from "@ocw/contracts";
import { QuickChatOpenInAppArgs, type QuickChatSize } from "../shared/ipc";
import { normalizeServerUrl } from "../shared/urls";

export const QUICK_CHAT_SIZES = {
  compact: { width: 640, height: 168 },
  expanded: { width: 640, height: 520 },
} as const;
export const QUICK_CHAT_WINDOW_OPTIONS = Object.freeze({
  ...QUICK_CHAT_SIZES.compact,
  frame: false,
  alwaysOnTop: true,
  resizable: false,
  skipTaskbar: true,
  fullscreenable: false,
  minimizable: false,
  maximizable: false,
  autoHideMenuBar: true,
  show: false,
});

function httpOrigin(origin: string | null) {
  if (!origin) return null;
  try {
    return normalizeServerUrl(origin);
  } catch {
    return null;
  }
}
export function quickChatUrl(origin: string | null) {
  const base = httpOrigin(origin);
  return base ? "/agent/quick?window=quick" : null;
}
export function mainChatUrl(origin: string | null, id: string) {
  const base = httpOrigin(origin);
  const checked = QuickChatOpenInAppArgs.safeParse(id);
  return base && checked.success ? `/agent/c/${checked.data.toLowerCase()}` : null;
}

/** A hidden window may outlive the main window's login. Only inspect cookie metadata.
 * Chromium reports an overwrite as a removal followed by an insert. The insert distinguishes
 * a new session from an expiry refresh, which must preserve the current question.
 */
export function quickSessionChanged(
  origins: readonly (string | null | undefined)[],
  cookie: { name: string; domain?: string | undefined },
  cause: string,
  removed: boolean,
) {
  if (!/^(?:__Secure-|__Host-)?ocw\.session_token$/u.test(cookie.name)) return false;
  if (removed ? cause === "overwrite" : cause !== "inserted") return false;
  const domain = cookie.domain?.toLowerCase();
  if (!domain) return false;
  return origins.some((value) => {
    const origin = httpOrigin(value ?? null);
    if (!origin) return false;
    const host = new URL(origin).hostname;
    return domain.startsWith(".") ? host === domain.slice(1) || host.endsWith(domain) : host === domain;
  });
}

export function isQuickSender(
  event: { sender: unknown; senderFrame: { url: string; parent: unknown } | null },
  expected: unknown,
  origin: string | null,
) {
  const url = quickChatUrl(origin);
  return (
    !!url &&
    !!expected &&
    event.sender === expected &&
    event.senderFrame?.parent === null &&
    event.senderFrame.url === `${INSTALLED_WORKSPACE_ORIGIN}/login`
  );
}

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Popup {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isVisible(): boolean;
  show(): void;
  focus(): void;
  hide(): void;
  close(): void;
  setBounds(value: Bounds): void;
  on(event: "closed" | "blur" | "focus", callback: () => void): unknown;
}
export function createQuickChatWindow<W extends Popup>({
  origin,
  create,
  workArea,
}: {
  origin: () => string | null;
  create: (url: string) => W;
  workArea: () => Bounds;
}) {
  let active: W | null = null;
  let loaded: string | null = null;
  let size: QuickChatSize = "compact";
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  function current() {
    return active && !active.isDestroyed() ? active : null;
  }
  function hide() {
    clearTimeout(blurTimer);
    current()?.hide();
  }
  function close() {
    clearTimeout(blurTimer);
    const old = current();
    active = null;
    loaded = null;
    old?.close();
  }
  function position(win: W) {
    const area = workArea();
    const { width, height } = QUICK_CHAT_SIZES[size];
    win.setBounds({
      x: area.x + Math.round((area.width - width) / 2),
      y: area.y + Math.round((area.height - height) / 2),
      width,
      height,
    });
  }
  function setSize(next: QuickChatSize) {
    const win = current();
    if (!win || size === next) return;
    size = next;
    position(win);
  }
  function toggle() {
    const workspace = httpOrigin(origin());
    const url = quickChatUrl(workspace);
    if (!url || (loaded && workspace !== loaded)) close();
    if (!url) return;
    let win = current();
    if (win?.isVisible() && win.isFocused()) {
      hide();
      return;
    }
    if (!win) {
      size = "compact";
      win = create(url);
      loaded = workspace;
      active = win;
      const opened = win;
      opened.on("closed", () => {
        if (active === opened) {
          clearTimeout(blurTimer);
          active = null;
          loaded = null;
        }
      });
      opened.on("focus", () => clearTimeout(blurTimer));
      opened.on("blur", () => {
        clearTimeout(blurTimer);
        blurTimer = setTimeout(() => {
          if (current() === opened && !opened.isFocused()) hide();
        }, 300);
      });
    }
    clearTimeout(blurTimer);
    position(win);
    win.show();
    win.focus();
  }
  return { current, hide, close, setSize, toggle };
}
