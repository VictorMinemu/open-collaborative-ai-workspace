// Window chrome for Windows and Linux: the main workspace window draws its own title bar (like Discord or VS Code)
// and keeps only the native minimise / maximise / close buttons, drawn by Electron's Window Controls Overlay.
// macOS keeps its native title bar and application menu.

import { INSTALLED_WORKSPACE_ORIGIN } from "@ocw/contracts";

/** Height in CSS pixels of the drawn title bar; the web title bar uses the same value (`h-8`). */
export const TITLE_BAR_HEIGHT = 32;

/** The sidebar colours of the web theme (globals.css `--sidebar`), so the native buttons blend in. */
const OVERLAY = {
  dark: { color: "#070709", symbolColor: "#c4c4cc" },
  light: { color: "#f9f9fa", symbolColor: "#3f3f46" },
} as const;

export type TitleBarTheme = keyof typeof OVERLAY;

/** Whether this platform's main window draws its own title bar. */
export function drawsTitleBar(platform: NodeJS.Platform): boolean {
  return platform === "win32" || platform === "linux";
}

export function titleBarOverlay(theme: TitleBarTheme) {
  return { ...OVERLAY[theme], height: TITLE_BAR_HEIGHT };
}

/** BrowserWindow options for the main workspace window; empty on macOS. */
export function mainWindowChrome(
  platform: NodeJS.Platform,
  theme: TitleBarTheme,
): Pick<Electron.BrowserWindowConstructorOptions, "titleBarStyle" | "titleBarOverlay"> {
  if (!drawsTitleBar(platform)) return {};
  return { titleBarStyle: "hidden", titleBarOverlay: titleBarOverlay(theme) };
}

/**
 * Only the installed document in the main frame of the main window may open the menu or recolour the buttons. Both
 * are harmless without a signed-in person (the menu still needs a click), so the login screen can use them too.
 */
export function isMainChromeSender(
  event: { sender: unknown; senderFrame: { url: string; parent: unknown; detached?: boolean } | null },
  expected: unknown,
): boolean {
  const frame = event.senderFrame;
  return (
    !!expected &&
    event.sender === expected &&
    !!frame &&
    frame.parent === null &&
    frame.detached !== true &&
    frame.url === `${INSTALLED_WORKSPACE_ORIGIN}/login`
  );
}
