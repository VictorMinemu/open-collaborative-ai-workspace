import type { WorkspaceBridge, WorkspaceSocketEvent } from "@ocw/contracts";
import { contextBridge, ipcRenderer } from "electron";
import { WorkspaceChannels } from "../shared/channels";

// At preload time the current navigation may still be committing. Restrict
// each operation to the installed document. Main validates the live frame,
// session and complete schema before doing any work.
const installed = () => location.href === "ocw-app://workspace/login";
function fits(input: unknown, maximum: number) {
  try {
    return installed() && JSON.stringify(input).length <= maximum;
  } catch {
    return false;
  }
}
if (process.isMainFrame === true) {
  const bridge: WorkspaceBridge = {
    request: async (input) => {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        !fits(input, "viewer" in input && input.viewer ? 131072 : 4096)
      )
        return { status: 400, data: null };
      return ipcRenderer.invoke(WorkspaceChannels.request, input);
    },
    socket: async (input) =>
      fits(input, 65536) && (await ipcRenderer.invoke(WorkspaceChannels.socket, input)) === true,
    subscribe(listener) {
      const receive = (_event: unknown, input: WorkspaceSocketEvent) => {
        if (installed()) listener(input);
      };
      ipcRenderer.on(WorkspaceChannels.event, receive);
      return () => {
        ipcRenderer.removeListener(WorkspaceChannels.event, receive);
      };
    },
  };
  // ADR-0116: only the main window opens a connector sign-in's loopback (main refuses every other window too).
  if (process.argv.includes("--ocw-main-window"))
    bridge.connectorLoopback = async (command) => {
      if (!fits(command, 256)) return null;
      return ipcRenderer.invoke(WorkspaceChannels.connectorLoopback, command).catch(() => null);
    };
  contextBridge.exposeInMainWorld("ocwWorkspace", Object.freeze(bridge));
  // No destination or private reference appears on the command line. The
  // immutable proof entry does not install the ordinary window router.
  if (process.argv.includes("--ocw-main-window")) {
    contextBridge.exposeInMainWorld(
      "ocwRoutes",
      Object.freeze({
        subscribe(listener: (path: string) => void) {
          const receive = (_event: unknown, path: unknown) => {
            if (installed() && typeof path === "string" && path.length <= 128) listener(path);
          };
          ipcRenderer.on(WorkspaceChannels.route, receive);
          return () => {
            ipcRenderer.removeListener(WorkspaceChannels.route, receive);
          };
        },
      }),
    );
  } else if (process.argv.includes("--ocw-detached-window")) {
    contextBridge.exposeInMainWorld(
      "ocwRoutes",
      Object.freeze({
        initial: async () => (installed() ? ipcRenderer.invoke(WorkspaceChannels.route) : null),
      }),
    );
  }
}
