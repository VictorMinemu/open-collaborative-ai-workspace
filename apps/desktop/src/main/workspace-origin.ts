import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { INSTALLED_WORKSPACE_ORIGIN as origin, PRODUCT_NAME } from "@ocw/contracts";
import { BrowserWindow, dialog, protocol, type Session, session } from "electron";
import { z } from "zod";
import { WorkspaceChannels as WORKSPACE_IPC } from "../shared/channels";
import { deriveApiUrl, normalizeServerUrl } from "../shared/urls";
import { connectorLoopbackCommand } from "./connector-loopback";
import { createInstalledViewers, type InstalledViewers } from "./preview-origin";
import { guardInstalledFrames, installedActions, installedPreferences } from "./security";
import type { WorkspaceSessionPersistence } from "./workspace-session-store";
import {
  createWorkspaceTransport,
  type WorkspaceAttachment,
  type WorkspacePromptSource,
} from "./workspace-transport";

const scheme = "ocw-app";

export const LOGIN = `${origin}/login`;

/**
 * Whether a navigation that is starting ends the workspace document, and with it the lease. Electron emits
 * did-start-navigation before will-navigate. A main-frame http(s) navigation (the workspace itself is ocw-app:) is always
 * refused there and never commits: installedActions hands it to the system browser (ADR-0116). Ending the lease
 * first denied that handoff and left the window without a transport. Anything else still ends it.
 */
export function endsWorkspaceDocument(
  event: { url: string; isMainFrame: boolean; isSameDocument: boolean },
  current: string,
): boolean {
  if (!event.isMainFrame) return false;
  if (event.isSameDocument && event.url === LOGIN && current === LOGIN) return false;
  try {
    const { protocol } = new URL(event.url);
    return protocol !== "https:" && protocol !== "http:";
  } catch {
    return true;
  }
}

export function registerWorkspaceScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
  ]);
}

export function workspacePartition(server: string) {
  if (normalizeServerUrl(server) !== server) throw new Error("Invalid workspace origin");
  return `ocw-workspace-${createHash("sha256").update(server).digest("hex")}`;
}

const manifest = z.strictObject({
  version: z.literal(1),
  files: z
    .array(
      z.strictObject({
        name: z
          .string()
          .max(180)
          .regex(
            /^(?:index\.html|assets\/[A-Za-z0-9_-]+\.(?:js|css|woff2)|assets\/workspace-icon\.png|emojibase\/17\.0\.0\/en\/(?:data|messages)\.json|pdfjs\/6\.5\.438\/(?:pdf\.worker\.min\.mjs|cmaps\/(?:[A-Za-z0-9_-]+\.bcmap|LICENSE)|standard_fonts\/(?:[A-Za-z0-9_-]+\.(?:ttf|pfb)|LICENSE_[A-Z]+)|iccs\/(?:CGATS001Compat-v2-micro\.icc|LICENSE)|wasm\/(?:(?:jbig2|openjpeg|qcms_bg)\.wasm|(?:jbig2|openjpeg)_nowasm_fallback\.js|LICENSE_[A-Z0-9_]+)))$/,
          ),
        size: z
          .int()
          .positive()
          .max(8 * 1024 * 1024),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .min(3)
    .max(512),
});

const policy = (sources: readonly string[]) =>
  [
    "default-src 'none'",
    "script-src 'self'",
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    sources.length ? `frame-src ${sources.join(" ")}` : "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");

function read(root: string, name: string, limit: number) {
  let parent = root;
  for (const part of name.split("/").slice(0, -1)) {
    parent = join(parent, part);
    if (!lstatSync(parent).isDirectory()) throw new Error("Invalid resource folder");
  }
  const path = join(root, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error("Invalid packaged asset");
  return readFileSync(path);
}

function contentType(name: string) {
  if (name === "index.html") return "text/html; charset=utf-8";
  if (name.endsWith(".js") || name.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (name.endsWith(".css")) return "text/css; charset=utf-8";
  if (name.endsWith(".woff2")) return "font/woff2";
  if (name.endsWith(".ttf")) return "font/ttf";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".json")) return "application/json; charset=utf-8";
  if (name.endsWith(".wasm")) return "application/wasm";
  return "application/octet-stream";
}

// Read and verify the complete bounded inventory once. URL strings are never
// decoded into filesystem paths, even when Chromium normalizes a navigation.
export function loadWorkspaceAssets(root: string) {
  if (!lstatSync(root).isDirectory() || !lstatSync(join(root, "assets")).isDirectory())
    throw new Error("Invalid workspace directory");
  const { files } = manifest.parse(JSON.parse(read(root, "assets.json", 96 * 1024).toString("utf8")));
  const cache = new Map<string, { content: Uint8Array<ArrayBuffer>; type: string }>();
  let total = 0,
    appCount = 0,
    dataCount = 0;
  for (const { name, size, sha256 } of files) {
    const url = name === "index.html" ? LOGIN : `${origin}/${name}`;
    if (name === "index.html" || name.startsWith("assets/")) appCount++;
    else dataCount++;
    if (appCount > 256 || dataCount > 256) throw new Error("Workspace resource limit exceeded");
    total += size;
    if (total > 32 * 1024 * 1024 || cache.has(url)) throw new Error("Invalid workspace inventory");
    const data = read(root, name, size);
    if (data.byteLength !== size || createHash("sha256").update(data).digest("hex") !== sha256)
      throw new Error("Corrupt workspace asset");
    const type = contentType(name);
    cache.set(url, { content: Uint8Array.from(data), type });
  }
  if (
    !cache.has(LOGIN) ||
    ![
      "assets/workspace-icon.png",
      "pdfjs/6.5.438/pdf.worker.min.mjs",
      "pdfjs/6.5.438/standard_fonts/LiberationSans-Regular.ttf",
      "pdfjs/6.5.438/cmaps/Adobe-Japan1-0.bcmap",
      "pdfjs/6.5.438/wasm/jbig2.wasm",
      "emojibase/17.0.0/en/data.json",
      "emojibase/17.0.0/en/messages.json",
    ].every((name) => cache.has(`${origin}/${name}`)) ||
    ![".css", ".js"].every((ext) => files.some((f) => f.name.startsWith("assets/") && f.name.endsWith(ext)))
  )
    throw new Error("Incomplete workspace inventory");
  return (url: string, method: string, viewers?: InstalledViewers) => {
    const file = method === "GET" ? cache.get(url) : undefined;
    if (!file) return new Response(null, { status: 404 });
    return new Response(file.content, {
      headers: {
        "Content-Type": file.type,
        "Content-Security-Policy": policy(viewers?.sources() ?? []),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      },
    });
  };
}

function isolate(ses: Session) {
  ses.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on("will-download", (event) => event.preventDefault());
}

const bound = new WeakMap<Session, { viewers?: InstalledViewers }>();
let assets: ReturnType<typeof loadWorkspaceAssets> | undefined;
type WorkspaceWindow = {
  server: string;
  api: string;
  options: Omit<Electron.BrowserWindowConstructorOptions, "webPreferences" | "show">;
  live(): boolean;
} & (
  | {
      role: "main";
      invalidate(): void;
      authenticated(): void;
      promptOrigin?: WorkspacePromptSource;
      /** ADR-0138: only the main workspace window restores and saves its sealed sign-in. */
      persist?: WorkspaceSessionPersistence;
    }
  | { role: "quick" | "chat" | "file"; path: string; attachment: WorkspaceAttachment }
  | { role: "login" | "offline" }
);

export function createInstalledWindow(input: WorkspaceWindow) {
  const { server, api, role } = input;
  const key = workspacePartition(server);
  if (normalizeServerUrl(api) !== api) throw new Error("Invalid workspace API");
  const detached = "attachment" in input;
  const partition = detached ? `${key}-${role}-${randomUUID()}` : key;
  const ses = session.fromPartition(partition, { cache: false });
  if (ses === session.defaultSession || ses.isPersistent()) throw new Error("Invalid workspace session");
  if (!bound.has(ses)) {
    const context: { viewers?: InstalledViewers } = {};
    assets ??= loadWorkspaceAssets(join(__dirname, "../renderer/workspace"));
    const respond = assets;
    isolate(ses);
    ses.protocol.handle(scheme, (req) => respond(req.url, req.method, context.viewers));
    bound.set(ses, context);
  }
  const context = bound.get(ses)!;
  const win = new BrowserWindow({
    ...input.options,
    show: false,
    webPreferences: installedPreferences(role, join(__dirname, "../preload"), ses),
  });
  const contents = win.webContents;
  let committed = false;
  let transport: ReturnType<typeof createWorkspaceTransport> | undefined;
  const live = () =>
    !win.isDestroyed() &&
    !contents.isDestroyed() &&
    contents.session === ses &&
    input.live() &&
    (!detached || input.attachment.valid());
  const current = () => committed && live();
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());

  async function load() {
    const viewers = role !== "offline" ? await createInstalledViewers(api, server) : undefined;
    if (!live()) throw new Error("The workspace has changed");
    context.viewers = viewers;
    win.once("closed", () => {
      if (context.viewers === viewers) context.viewers = undefined;
    });
    const resetFrames = guardInstalledFrames(contents, current, viewers);
    if (role !== "offline") {
      const secure = createWorkspaceTransport({
        server,
        api,
        contents,
        renderer: ses,
        defaultSession: session.defaultSession,
        ...(detached ? { attachment: input.attachment } : {}),
        ...(input.role === "main" ? { promptOrigin: input.promptOrigin } : {}),
        ...(input.role === "main" && input.persist ? { persist: input.persist } : {}),
        live: current,
        invalidate() {
          resetFrames();
          if (input.role === "main") input.invalidate();
        },
        authenticated() {
          if (input.role === "main" && current()) input.authenticated();
        },
        approvePreview: viewers?.approvePreview,
        approveViewer: viewers?.approveViewer,
        approveApp: viewers?.approveApp,
        async chooseSave(name) {
          const valid = secure.authorize({
            sender: contents,
            senderFrame: contents.mainFrame,
          } as Electron.IpcMainInvokeEvent);
          if (!valid) return;
          const selected = await dialog.showSaveDialog(win, {
            title: "Save a workspace file",
            defaultPath: name,
          });
          if (selected.canceled || !valid()) return;
          return selected.filePath;
        },
        network: () => session.fromPartition(`${key}-network-${randomUUID()}`, { cache: false }),
      });
      transport = secure;
      if (role !== "login")
        installedActions(contents, role, () =>
          secure.authorize({
            sender: contents,
            senderFrame: contents.mainFrame,
          } as Electron.IpcMainInvokeEvent),
        );
      contents.on("did-start-navigation", (event) => {
        if (!endsWorkspaceDocument(event, contents.getURL())) return;
        committed = false;
        secure.navigate();
      });
      contents.on("did-navigate", (_event, url) => {
        committed = url === LOGIN;
      });
      contents.once("render-process-gone", () => secure.close());
      contents.once("destroyed", () => secure.close());
      if (detached)
        contents.ipc.handle(WORKSPACE_IPC.route, (event) => (secure.trusted(event) ? input.path : null));
      contents.ipc.handle(WORKSPACE_IPC.socket, (event, input: unknown) => secure.socket(event, input));
      contents.ipc.handle(WORKSPACE_IPC.request, (event, input: unknown) => secure.request(event, input));
      // ADR-0116: a connector sign-in's release reaches only this machine's loopback; only the authorized member's
      // main window (where Connections and account dialogs live) may open one.
      if (role === "main")
        contents.ipc.handle(WORKSPACE_IPC.connectorLoopback, (event, input: unknown) => {
          const valid = secure.authorize(event);
          return valid ? connectorLoopbackCommand(input, valid) : null;
        });
    }
    await win.loadURL(LOGIN);
    if (!live() || contents.getURL() !== LOGIN) throw new Error("Workspace navigation failed");
  }
  async function start() {
    try {
      await load();
    } catch {
      if (!win.isDestroyed()) win.destroy();
      throw new Error("Cannot open the installed workspace");
    }
  }
  return {
    win,
    start,
    attach: () => transport?.attach() ?? null,
    sessionEditor(...args: Parameters<ReturnType<typeof createWorkspaceTransport>["sessionEditor"]>) {
      if (role !== "main" || !transport) return Promise.resolve({ status: "unavailable" } as const);
      return transport.sessionEditor(...args);
    },
    approveOwnPairing(...args: Parameters<ReturnType<typeof createWorkspaceTransport>["approveOwnPairing"]>) {
      if (role !== "main" || !transport) return Promise.resolve(false);
      return transport.approveOwnPairing(...args);
    },
    folderIdentity(event: Electron.IpcMainInvokeEvent, deviceId: string, signal: AbortSignal) {
      if (role !== "main" || !transport) throw Error("Folder access unavailable");
      return transport.folderIdentity(event, deviceId, signal);
    },
    authorize: (event: Electron.IpcMainInvokeEvent) => transport?.authorize(event) ?? null,
    route(path: string) {
      if (role === "main" && transport?.attach()) contents.send(WORKSPACE_IPC.route, path);
    },
  };
}

let active: BrowserWindow | undefined;
export async function openWorkspaceLogin(server: string, mode: "installed" | "offline" = "installed") {
  if (mode === "offline" && server !== "https://workspace.invalid")
    throw new Error("Invalid offline workspace");
  if (active && !active.isDestroyed()) active.destroy();
  const binding = createInstalledWindow({
    server,
    api: deriveApiUrl(server),
    role: mode === "offline" ? "offline" : "login",
    options: { title: PRODUCT_NAME, width: 1100, height: 760 },
    live: () => active === binding.win,
  });
  active = binding.win;
  binding.win.once("closed", () => {
    if (active === binding.win) active = undefined;
  });
  await binding.start();
  binding.win.show();
  return binding.win;
}
