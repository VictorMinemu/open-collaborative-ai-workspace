import "./workspace";
import { folderBridge } from "./folders";
// Preload for the main window (the installed workspace). Adds the narrow
// `window.ocwDesktop` API; no generic IPC passthrough. The main process re-validates the sender
// and every argument.

import { INSTALLED_WORKSPACE_ORIGIN, LocalSessionEditorResult, WorkspaceHistory } from "@ocw/contracts";
import { contextBridge, ipcRenderer } from "electron";
import { Channels } from "../shared/channels";
import { SessionEditorInput } from "../shared/ipc";

type Listener = (value: unknown) => void;

function subscribe(channel: string, callback: Listener): () => void {
  if (typeof callback !== "function") throw new TypeError("A listener must be a function");
  const listener = (_event: Electron.IpcRendererEvent, value: unknown) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

function editorBridge() {
  if (
    process.isMainFrame !== true ||
    !process.argv.includes("--ocw-main-window") ||
    process.argv.includes("--ocw-detached-window")
  )
    return {};

  // Transient user activation alone can belong to another control. Snapshot the
  // clicked button in the isolated world and accept it only during that dispatch.
  let click:
    | { event: MouseEvent; actionId: string; editor: string; sessionId: string; checkoutGeneration: string }
    | undefined;
  window.addEventListener(
    "click",
    (event) => {
      click = undefined;
      if (!event.isTrusted || event.button !== 0 || !(event.target instanceof Element)) return;
      const button = event.target.closest("button[data-ocw-editor-action]");
      if (!(button instanceof HTMLButtonElement) || button.disabled || !button.isConnected) return;
      const { ocwEditorAction, ocwSessionEditor, ocwSessionId, ocwCheckoutGeneration } = button.dataset;
      if (!ocwEditorAction || !ocwSessionEditor || !ocwSessionId || !ocwCheckoutGeneration) return;
      click = {
        event,
        actionId: ocwEditorAction,
        editor: ocwSessionEditor,
        sessionId: ocwSessionId,
        checkoutGeneration: ocwCheckoutGeneration,
      };
      setTimeout(() => {
        if (click?.event === event) click = undefined;
      }, 0);
    },
    true,
  );

  function current(sessionId: string) {
    if (window.location.href !== `${INSTALLED_WORKSPACE_ORIGIN}/login`) return null;
    const route = WorkspaceHistory.parse(window.history.state);
    if (!route.viewer || route.href.split("?")[0] !== `/work-zone/${sessionId}` || /[\\#]/.test(route.href))
      return null;
    return route;
  }

  const unavailable = { status: "unavailable" } as const;
  return {
    async sessionEditor(...args: [SessionEditorInput]): Promise<LocalSessionEditorResult> {
      const pressed = click;
      click = undefined;
      try {
        if (args.length !== 1) return unavailable;
        const input = SessionEditorInput.parse(args[0]);
        const open = input.kind === "editorOpen";
        if (
          open &&
          (!pressed ||
            pressed.event.eventPhase === 0 ||
            !navigator.userActivation.isActive ||
            pressed.actionId !== input.actionId ||
            pressed.sessionId !== input.sessionId ||
            pressed.checkoutGeneration !== input.checkoutGeneration ||
            pressed.editor !== input.editor)
        )
          return unavailable;
        const route = current(input.sessionId);
        if (!route) return unavailable;
        const result = LocalSessionEditorResult.parse(
          await ipcRenderer.invoke(Channels.sessionEditor, {
            input,
            route: { viewer: route.viewer, sessionId: input.sessionId },
          }),
        );
        const after = current(input.sessionId);
        if (
          after?.viewer !== route.viewer ||
          after.href !== route.href ||
          result.status !== (open ? "opened" : "available")
        )
          return unavailable;
        return result;
      } catch {
        return unavailable;
      }
    },
  };
}

/**
 * The main window draws its own title bar (window-chrome.ts). Every platform shows the app update in it (ADR-0162):
 * a finished view to draw, and one action of a closed list to send back. Windows and Linux also get the OCW menu and
 * the native buttons' colours.
 */
function titleBarBridge() {
  const menu = process.platform === "win32" || process.platform === "linux";
  if (
    process.isMainFrame !== true ||
    (!menu && process.platform !== "darwin") ||
    !process.argv.includes("--ocw-main-window") ||
    process.argv.includes("--ocw-detached-window")
  )
    return {};
  return {
    appUpdate: (): Promise<unknown> => ipcRenderer.invoke(Channels.appUpdate),
    appUpdateAction: (action: unknown): Promise<void> =>
      typeof action === "string"
        ? ipcRenderer.invoke(Channels.appUpdateAction, action)
        : Promise.reject(new TypeError("appUpdateAction expects an action")),
    /** Subscribe to the title bar's app update; returns an unsubscribe function. */
    onAppUpdate: (callback: Listener) => subscribe(Channels.appUpdateChanged, callback),
    ...(menu
      ? {
          showAppMenu: (at: unknown): Promise<void> => {
            const { x, y } = (at ?? {}) as { x?: unknown; y?: unknown };
            return typeof x === "number" && typeof y === "number"
              ? ipcRenderer.invoke(Channels.showAppMenu, { x: Math.round(x), y: Math.round(y) })
              : Promise.reject(new TypeError("showAppMenu expects { x, y }"));
          },
          setTitleBarTheme: (theme: unknown): Promise<void> =>
            theme === "light" || theme === "dark"
              ? ipcRenderer.invoke(Channels.setTitleBarTheme, theme)
              : Promise.resolve(),
        }
      : {}),
  };
}

const api = Object.freeze({
  ...editorBridge(),
  ...titleBarBridge(),
  ...folderBridge(process.isMainFrame === true, process.argv, (channel, ...args) =>
    ipcRenderer.invoke(channel, ...args),
  ),
  isDesktop: true as const,
  platform: process.platform,
  /** Current runtime status (state, label, device name, project count, detected runtimes). */
  status: (): Promise<unknown> => ipcRenderer.invoke(Channels.status),
  /** Native folder picker → validated git repo → registered with the local runtime. */
  addProject: (options?: { name?: string }): Promise<unknown> =>
    ipcRenderer.invoke(
      Channels.addProject,
      options && typeof options.name === "string" ? { name: options.name } : undefined,
    ),
  /** ADR-0128: the native picker for New project; answers a reference and the folder's name, never a path. */
  chooseProjectFolder: (deviceId: unknown): Promise<unknown> =>
    typeof deviceId === "string"
      ? ipcRenderer.invoke(Channels.chooseProjectFolder, { deviceId })
      : Promise.reject(new TypeError("chooseProjectFolder expects a device id")),
  /** ADR-0185: links this computer after the main process asks the person; answers a state, never a code. */
  pairComputer: (input: unknown): Promise<unknown> => {
    const language = (input as { language?: unknown } | null | undefined)?.language;
    return language === "en" || language === "es"
      ? ipcRenderer.invoke(Channels.pairComputer, { language })
      : Promise.reject(new TypeError("pairComputer expects a language"));
  },
  /** Projects registered on this computer (names and ids only, never paths). */
  listProjects: (): Promise<unknown> => ipcRenderer.invoke(Channels.listProjects),
  /** Dock/taskbar badge = unread mentions (0 clears). Whole numbers only; the main process validates again. */
  setBadgeCount: (count: unknown): Promise<void> =>
    Number.isInteger(count) ? ipcRenderer.invoke(Channels.setBadgeCount, count) : Promise.resolve(),
  /** ChatGPT sign-in without pasting (05-07): a one-shot 127.0.0.1 listener in the main process. */
  chatgptLoopbackPrepare: (): Promise<unknown> => ipcRenderer.invoke(Channels.chatgptLoopbackPrepare),
  /** Opens the authorize page in the system browser; resolves with the loopback URL (or why it did not). */
  chatgptLoopbackAwait: (flowToken: unknown, authorizeUrl: unknown): Promise<unknown> =>
    typeof flowToken === "string" && typeof authorizeUrl === "string"
      ? ipcRenderer.invoke(Channels.chatgptLoopbackAwait, { flowToken, authorizeUrl })
      : Promise.reject(new TypeError("chatgptLoopbackAwait expects two strings")),
  chatgptLoopbackCancel: (flowToken: unknown): Promise<void> =>
    typeof flowToken === "string"
      ? ipcRenderer.invoke(Channels.chatgptLoopbackCancel, { flowToken })
      : Promise.resolve(),
  /**
   * 07.23 (D-18): open (or focus) the desktop window for one agent chat. Only the conversation id crosses; the main
   * process checks it and builds the same-origin URL itself.
   */
  openChatWindow: (conversationId: unknown): Promise<unknown> =>
    typeof conversationId === "string"
      ? ipcRenderer.invoke(Channels.openChatWindow, conversationId)
      : Promise.reject(new TypeError("openChatWindow expects a conversation id")),
  /**
   * 07.25 (D-24, D-48): open (or focus) the desktop window for one file. Only an untrusted file locator crosses; the main
   * process checks every key and builds the same-origin URL itself.
   */
  openFileWindow: (args: unknown): Promise<unknown> =>
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? ipcRenderer.invoke(Channels.openFileWindow, args)
      : Promise.reject(new TypeError("openFileWindow expects a file locator")),
  /** Subscribe to status changes; returns an unsubscribe function. */
  onStatus: (callback: Listener): (() => void) => subscribe(Channels.statusChanged, callback),
});

if (process.isMainFrame === true) contextBridge.exposeInMainWorld("ocwDesktop", api);
