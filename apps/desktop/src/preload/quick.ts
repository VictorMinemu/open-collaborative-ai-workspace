import "./workspace";
import { contextBridge, ipcRenderer } from "electron";
import { Channels } from "../shared/channels";

// Keep the sandboxed preload small. The main process validates the top frame, exact URL and schemas again.
const chatId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
if (process.isMainFrame === true)
  contextBridge.exposeInMainWorld(
    "ocwQuick",
    Object.freeze({
      openInApp: (id: unknown): Promise<void> =>
        typeof id === "string" && chatId.test(id)
          ? ipcRenderer.invoke(Channels.quickChatOpenInApp, id)
          : Promise.reject(new TypeError("Expected a conversation id")),
      hide: (): Promise<void> => ipcRenderer.invoke(Channels.quickChatHide),
      setSize: (size: unknown): Promise<void> =>
        size === "compact" || size === "expanded"
          ? ipcRenderer.invoke(Channels.quickChatSize, size)
          : Promise.reject(new TypeError("Expected a quick chat size")),
    }),
  );
