// Electron hardening shared by every window: no webviews, no new windows, navigation pinned to
// the configured web origin, external links only via the OS browser after the http(s) allowlist,
// and a deny-by-default permission policy. Its one device exception is the microphone for dictation
// (07.13.1.1.5 D-07): audio only, the web origin only, and only while macOS allows it (media-permission.ts).
// Files and mini apps have separate subframe-only routes. Neither participates in IPC, opening
// an OS browser, device requests or the trusted frame's navigation decisions.

import { join } from "node:path";
import { INSTALLED_WORKSPACE_ORIGIN as origin } from "@ocw/contracts";
import {
  type IpcMainInvokeEvent,
  type Session,
  session,
  shell,
  systemPreferences,
  type WebContents,
  type WebPreferences,
} from "electron";
import { isAllowedNavigation, isSafeExternalUrl } from "../shared/urls";
import { mediaCheckAllowed, mediaRequestDecision, microphoneAccess } from "./media-permission";
import type { InstalledViewers } from "./preview-origin";

export function hardenedPreferences(preload: string): WebPreferences {
  return {
    preload,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    spellcheck: true,
    safeDialogs: true,
    devTools: false,
    plugins: false,
    experimentalFeatures: false,
  };
}

export function installedPreferences(
  role: "main" | "quick" | "chat" | "file" | "login" | "offline",
  preloadDir: string,
  session: Session,
): WebPreferences {
  const file = {
    main: "main",
    quick: "quick",
    chat: "workspace",
    file: "workspace",
    login: "workspace",
    offline: null,
  }[role];
  if (file === undefined) throw new Error("Unknown workspace window");
  const { preload, ...base } = hardenedPreferences(file ? join(preloadDir, `${file}.cjs`) : "");
  const detached = role === "quick" || role === "file" || role === "chat";
  return {
    ...base,
    ...(file ? { preload } : {}),
    additionalArguments: role === "main" ? ["--ocw-main-window"] : detached ? ["--ocw-detached-window"] : [],
    session,
    spellcheck: false,
  };
}

function openExternalSafely(url: string): void {
  if (isSafeExternalUrl(url)) void shell.openExternal(url);
}

/**
 * Pin a window's navigation. `allowedOrigin()` is read on every event so a server change applies
 * immediately. Only a trusted top frame may initiate an external handoff. Neither a
 * redirect nor a popup without verifiable attribution may do that on a child frame's behalf.
 */
export function restrictNavigation(
  contents: WebContents,
  allowedOrigin: () => string | null,
  allowSubframe?: (url: string) => boolean,
): void {
  contents.on("will-navigate", (event, url) => {
    const origin = allowedOrigin();
    const fromChild = event.initiator && event.initiator !== contents.mainFrame;
    if (!fromChild && origin && isAllowedNavigation(url, origin)) return;
    event.preventDefault();
    if (event.initiator === contents.mainFrame && origin && isAllowedNavigation(contents.getURL(), origin))
      openExternalSafely(url);
  });
  contents.on("will-redirect", (event, url) => {
    const origin = allowedOrigin();
    if (
      !event.isMainFrame ||
      (event.initiator && event.initiator !== contents.mainFrame) ||
      !origin ||
      !isAllowedNavigation(url, origin)
    )
      event.preventDefault();
  });
  contents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) return;
    if (event.initiator && event.initiator !== contents.mainFrame) return event.preventDefault();
    if (event.frame?.parent && event.frame.parent !== contents.mainFrame) return event.preventDefault();
    const origin = allowedOrigin();
    if (origin && isAllowedNavigation(event.url, origin)) return;
    if (allowSubframe?.(event.url)) return;
    event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url, referrer }) => {
    const origin = allowedOrigin();
    const top = contents.mainFrame;
    const alone = top.framesInSubtree?.length === 1;
    const trusted =
      origin &&
      isAllowedNavigation(contents.getURL(), origin) &&
      (referrer.url ? isAllowedNavigation(referrer.url, origin) : alone);
    // The local onboarding page has no child frames and owns its release link.
    if (trusted || (!origin && alone && contents.getURL().startsWith("file:"))) openExternalSafely(url);
    return { action: "deny" };
  });
}

/** Global guards for any web contents the app ever creates. */
export function installGlobalGuards(app: Electron.App, webOrigin: () => string | null): void {
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
  });

  const allowedForWeb = new Set(["clipboard-sanitized-write", "fullscreen", "notifications"]);
  const isWebOrigin = (url: string | undefined) => {
    const origin = webOrigin();
    return !!url && !!origin && isAllowedNavigation(url, origin);
  };
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (!details.isMainFrame) return callback(false);
    const requestingUrl = details.requestingUrl ?? contents.getURL();
    const media = mediaRequestDecision({
      permission,
      mediaTypes: "mediaTypes" in details ? details.mediaTypes : undefined,
      requestingUrl,
      isWebOrigin,
    });
    if (media === "deny") return callback(false);
    if (media === "allow-audio") {
      const darwin = process.platform === "darwin";
      microphoneAccess({
        platform: process.platform,
        status: darwin ? systemPreferences.getMediaAccessStatus("microphone") : "granted",
        ask: () => systemPreferences.askForMediaAccess("microphone"),
      }).then(callback, () => callback(false));
      return;
    }
    callback(allowedForWeb.has(permission) && isWebOrigin(requestingUrl));
  });
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    if (!details.isMainFrame) return false;
    const media = mediaCheckAllowed({
      permission,
      mediaType: details.mediaType,
      requestingOrigin,
      isWebOrigin,
    });
    if (media !== null) return media;
    return allowedForWeb.has(permission) && isWebOrigin(requestingOrigin);
  });
  // Device APIs (USB/HID/serial/bluetooth) are never granted.
  session.defaultSession.setDevicePermissionHandler(() => false);
}

/** True if an IPC call comes from the top frame of `expected` at an allowed URL. */
export function isTrustedSender(
  event: IpcMainInvokeEvent,
  expected: WebContents | null | undefined,
  urlOk: (url: string) => boolean,
): boolean {
  if (!expected || event.sender !== expected) return false;
  const frame = event.senderFrame;
  if (!frame || frame !== expected.mainFrame || frame.parent !== null) return false;
  return urlOk(frame.url);
}

const login = `${origin}/login`;

/** Permission callbacks belong to the actual installed partition and the
 * current member. No child or previous navigation inherits a prompt. */
export function installedActions(
  contents: WebContents,
  role: "main" | "chat" | "file" | "quick",
  authorize: () => (() => boolean) | null,
) {
  const renderer = contents.session;
  const allowed = new Set([
    "clipboard-sanitized-write",
    "fullscreen",
    ...(role === "main" ? ["notifications"] : []),
  ]);
  contents.on("will-navigate", (event, url) => {
    event.preventDefault();
    if (event.initiator === contents.mainFrame && authorize()?.()) openExternalSafely(url);
  });
  contents.setWindowOpenHandler(({ url, referrer }) => {
    const top = contents.mainFrame;
    if (top.framesInSubtree.length === 1 && (!referrer.url || referrer.url === login) && authorize()?.())
      openExternalSafely(url);
    return { action: "deny" };
  });
  renderer.setPermissionRequestHandler((source, permission, answer, details) => {
    if (
      source !== contents ||
      source.session !== renderer ||
      !details.isMainFrame ||
      details.requestingUrl !== login
    )
      return answer(false);
    const valid = authorize();
    if (!valid?.()) return answer(false);
    const media = mediaRequestDecision({
      permission,
      mediaTypes: "mediaTypes" in details ? details.mediaTypes : undefined,
      requestingUrl: details.requestingUrl,
      isWebOrigin: (url) => url === login,
    });
    if (media !== "allow-audio") return answer(media === "not-media" && allowed.has(permission));
    if (role === "file") return answer(false);
    void microphoneAccess({
      platform: process.platform,
      status:
        process.platform === "darwin" ? systemPreferences.getMediaAccessStatus("microphone") : "granted",
      ask: () => systemPreferences.askForMediaAccess("microphone"),
    }).then(
      (granted) => answer(granted && valid()),
      () => answer(false),
    );
  });
  renderer.setPermissionCheckHandler((source, permission, requestingOrigin, details) => {
    if (source !== contents || source.session !== renderer || !details.isMainFrame || !authorize()?.())
      return false;
    const isWebOrigin = (url: string | undefined) => url === origin || url === `${origin}/`;
    if (!isWebOrigin(requestingOrigin)) return false;
    const media = mediaCheckAllowed({
      permission,
      mediaType: details.mediaType,
      requestingOrigin,
      isWebOrigin,
    });
    return media === null ? allowed.has(permission) : media && role !== "file";
  });
}

/** The installed renderer is never the authenticated network partition.
 * Permission follows a navigation from its exact parent to a direct child
 * and then exactly one GET in that child. A redirect cannot reuse it. */
export function guardInstalledFrames(contents: WebContents, live: () => boolean, viewers?: InstalledViewers) {
  const web = contents.session.webRequest;
  type Permission = { node: number; url: string; resource: string; active: () => boolean };
  const opening = new Map<number, Permission>();
  const requests = new Map<number, Permission>();
  const current = () => {
    if (!live() || contents.isDestroyed()) return false;
    const top = contents.mainFrame;
    return (
      !top.detached &&
      !top.parent &&
      top.origin === origin &&
      top.url === login &&
      contents.getURL() === login
    );
  };
  const reset = () => {
    opening.clear();
    requests.clear();
    viewers?.clear();
  };
  contents.once("destroyed", reset);
  contents.on("will-frame-navigate", (event) => {
    // The top frame is will-navigate's, which refuses it and hands a link to the system browser (`installedActions`).
    // Electron never emits will-navigate for a navigation refused here.
    if (event.isMainFrame) return;
    const top = contents.mainFrame;
    if (
      !current() ||
      !event.frame ||
      event.frame.parent !== top ||
      event.initiator !== top ||
      event.frame.detached
    )
      return event.preventDefault();
    const node = event.frame.frameTreeNodeId;
    opening.delete(node);
    for (const [id, entry] of opening) if (!entry.active()) opening.delete(id);
    const active = viewers?.claim(event.url);
    if (!active || opening.size >= 16) return event.preventDefault();
    // Different Electron callbacks can expose the navigation URL or its
    // fragment-free resource. Compare both exact spellings of the original
    // approval. Never discard a fragment supplied by a later request.
    opening.set(node, { node, url: event.url, resource: event.url.split("#")[0]!, active });
  });
  type Detail = Pick<
    Electron.OnBeforeRequestListenerDetails,
    "webContentsId" | "frame" | "url" | "method" | "initiatorOrigin"
  >;
  const matches = (req: Detail, entry: Permission | undefined): entry is Permission =>
    !!entry &&
    current() &&
    entry.active() &&
    (entry.url === req.url || entry.resource === req.url) &&
    req.method === "GET" &&
    req.webContentsId === contents.id &&
    req.initiatorOrigin === origin &&
    !!req.frame &&
    !req.frame.detached &&
    req.frame.frameTreeNodeId === entry.node &&
    req.frame.parent === contents.mainFrame;
  web.onBeforeRequest((req, done) => {
    if (req.resourceType === "subFrame") {
      const node = req.frame?.frameTreeNodeId;
      const entry = node === undefined ? undefined : opening.get(node);
      if (!matches(req, entry)) return done({ cancel: true });
      opening.delete(entry.node);
      requests.set(req.id, entry);
      return done({ cancel: false });
    }
    const local =
      req.resourceType === "mainFrame"
        ? req.url === login
        : (!req.initiatorOrigin || req.initiatorOrigin === origin) &&
          (req.url.startsWith(`${origin}/`) ||
            ((req.resourceType === "image" || req.resourceType === "media") &&
              req.url.startsWith(`blob:${origin}/`)));
    done({ cancel: !local });
  });
  web.onBeforeSendHeaders((req, done) => {
    if (req.resourceType !== "subFrame") return done({ requestHeaders: req.requestHeaders });
    if (!matches(req, requests.get(req.id))) return done({ cancel: true });
    const headers = { ...req.requestHeaders };
    for (const key of Object.keys(headers)) {
      if (/^(?:cookie|cookie2|authorization|proxy-authorization|referer)$/i.test(key)) delete headers[key];
    }
    done({ requestHeaders: headers });
  });
  web.onHeadersReceived((req, done) => {
    if (req.resourceType !== "subFrame") return done({ cancel: false });
    if (!matches(req, requests.get(req.id)) || req.statusCode !== 200) return done({ cancel: true });
    const headers = new Map(
      Object.entries(req.responseHeaders ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    const policies = headers.get("content-security-policy");
    const rules = policies?.[0]?.split(";").map((value) => value.trim()) ?? [];
    const allowed =
      !headers.has("location") &&
      !headers.has("set-cookie") &&
      !headers.has("set-cookie2") &&
      /^text\/html(?:;|$)/i.test(headers.get("content-type")?.[0] ?? "") &&
      policies?.length === 1 &&
      rules.includes("sandbox allow-scripts") &&
      rules.includes("default-src 'none'") &&
      rules.includes("connect-src 'none'") &&
      rules.some((rule) => rule.startsWith("frame-ancestors ") && rule.split(/\s+/).includes(origin));
    done({ cancel: !allowed });
  });
  web.onCompleted(({ id }) => {
    requests.delete(id);
  });
  web.onErrorOccurred(({ id }) => {
    requests.delete(id);
  });
  return reset;
}
