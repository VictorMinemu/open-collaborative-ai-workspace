// Window chrome: the main workspace window draws its own title bar (like Discord or VS Code) and keeps only the native
// window buttons: Electron's Window Controls Overlay on Windows and Linux, the traffic lights on macOS (ADR-0162, so
// the app update has the same place everywhere). macOS keeps its application menu, so its bar has no menu button.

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
  return platform === "darwin" || drawsWindowButtons(platform);
}

/** Whether the bar also opens the OCW menu and colours the native window buttons. */
export function drawsWindowButtons(platform: NodeJS.Platform): boolean {
  return platform === "win32" || platform === "linux";
}

export function titleBarOverlay(theme: TitleBarTheme) {
  return { ...OVERLAY[theme], height: TITLE_BAR_HEIGHT };
}

/** BrowserWindow options for the main workspace window. */
export function mainWindowChrome(
  platform: NodeJS.Platform,
  theme: TitleBarTheme,
): Pick<Electron.BrowserWindowConstructorOptions, "titleBarStyle" | "titleBarOverlay"> {
  if (!drawsTitleBar(platform)) return {};
  // The overlay only gives the page the traffic lights' area (`titlebar-area-x`) and centres them in the bar.
  if (!drawsWindowButtons(platform))
    return { titleBarStyle: "hidden", titleBarOverlay: { height: TITLE_BAR_HEIGHT } };
  return { titleBarStyle: "hidden", titleBarOverlay: titleBarOverlay(theme) };
}

interface Frame {
  url: string;
  parent: unknown;
  detached?: boolean;
}

/** The installed document in a window's main frame. */
export function isMainChromeFrame(frame: Frame | null): boolean {
  return (
    !!frame &&
    frame.parent === null &&
    frame.detached !== true &&
    frame.url === `${INSTALLED_WORKSPACE_ORIGIN}/login`
  );
}

/**
 * Only the installed document in the main frame of the main window may open the menu, recolour the buttons or see and
 * act on the app update. None needs a signed-in person (the menu still needs a click, and the update shows a version
 * and fixed sentences), so the login screen can use them too.
 */
export function isMainChromeSender(
  event: { sender: unknown; senderFrame: Frame | null },
  expected: unknown,
): boolean {
  return !!expected && event.sender === expected && isMainChromeFrame(event.senderFrame);
}
