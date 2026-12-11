// Electron hardening shared by every window: no webviews, no new windows, navigation pinned to
// the configured web origin, external links only via the OS browser after the http(s) allowlist,
// and a deny-by-default permission policy. Its one device exception is the microphone for dictation
// (07.13.1.1.5 D-07): audio only, the web origin only, and only while macOS allows it (media-permission.ts).
// Its one subframe exception is the HTML preview route (07.25 D-34): an app window may frame exactly
// `/api/v1/files/preview` on the web, API or preview origin (`isAllowedPreviewFrame`, injected by the main
// process as `allowSubframe`); that frame gets no permission, because it is not on the web origin.

import {
  type IpcMainInvokeEvent,
  session,
  shell,
  systemPreferences,
  type WebContents,
  type WebPreferences,
} from "electron";
import { isAllowedNavigation, isSafeExternalUrl } from "../shared/urls";
import { mediaCheckAllowed, mediaRequestDecision, microphoneAccess } from "./media-permission";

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
  };
}

function openExternalSafely(url: string): void {
  if (isSafeExternalUrl(url)) void shell.openExternal(url);
}

/**
 * Pin a window's navigation. `allowedOrigin()` is read on every event so a server change applies
 * immediately; `null` means "no remote navigation at all" (local onboarding page). `allowSubframe(url)`
 * (07.25 D-34) lets a subframe, never the main frame, load one more URL: the HTML preview route.
 */
export function restrictNavigation(
  contents: WebContents,
  allowedOrigin: () => string | null,
  allowSubframe?: (url: string) => boolean,
): void {
  const guard = (event: { preventDefault: () => void }, url: string) => {
    const origin = allowedOrigin();
    if (origin && isAllowedNavigation(url, origin)) return;
    event.preventDefault();
    openExternalSafely(url);
  };
  contents.on("will-navigate", guard);
  contents.on("will-redirect", guard);
  contents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) return; // covered by will-navigate
    const origin = allowedOrigin();
    if (origin && isAllowedNavigation(event.url, origin)) return;
    if (allowSubframe?.(event.url)) return;
    event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: "deny" };
  });
}

/** Global guards for any web contents the app ever creates. */
export function installGlobalGuards(app: Electron.App, webOrigin: () => string | null): void {
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      openExternalSafely(url);
      return { action: "deny" };
    });
  });

  const allowedForWeb = new Set(["clipboard-sanitized-write", "fullscreen", "notifications"]);
  const isWebOrigin = (url: string | undefined) => {
    const origin = webOrigin();
    return !!url && !!origin && isAllowedNavigation(url, origin);
  };
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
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
  if (!frame || frame.parent !== null) return false;
  return urlOk(frame.url);
}
