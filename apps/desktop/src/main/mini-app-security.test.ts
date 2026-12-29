import { EventEmitter } from "node:events";
import { MINI_APP_VIEWER_PATH } from "@ocw/contracts";
import type { App, IpcMainInvokeEvent, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { isAllowedMiniAppFrame } from "../shared/urls";
import { createInstalledViewers } from "./preview-origin";
import {
  guardInstalledFrames,
  hardenedPreferences,
  installedActions,
  installGlobalGuards,
  isTrustedSender,
  restrictNavigation,
} from "./security";

const hooks = vi.hoisted(() => ({
  open: vi.fn(),
  request: vi.fn(),
  check: vi.fn(),
  device: vi.fn(),
}));
vi.mock("electron", () => ({
  session: {
    defaultSession: {
      setPermissionRequestHandler: hooks.request,
      setPermissionCheckHandler: hooks.check,
      setDevicePermissionHandler: hooks.device,
    },
  },
  shell: { openExternal: hooks.open },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
}));

const web = "https://workspace.example";
const viewer = "https://viewer.example";
const childUrl = `${viewer}/api/v1/mini-apps/viewer/abi-1#member.3c10e044-92c3-4842-8161-87ef4efebc3c`;

function fixture() {
  const app = new EventEmitter();
  const mainFrame = { url: `${web}/mini-apps`, parent: null };
  const child = { url: childUrl, parent: mainFrame };
  const windowOpen = vi.fn();
  const contents = Object.assign(new EventEmitter(), {
    mainFrame,
    getURL: () => mainFrame.url,
    setWindowOpenHandler: windowOpen,
  });
  const wc = contents as unknown as WebContents;
  installGlobalGuards(app as unknown as App, () => web);
  app.emit("web-contents-created", {}, wc);
  restrictNavigation(
    wc,
    () => web,
    (url) => isAllowedMiniAppFrame(url, viewer),
  );
  return { wc, contents, mainFrame, child, windowOpen };
}
it("keeps the trusted top frame and its exact child distinct in IPC and navigation", () => {
  const { wc, contents, mainFrame, child, windowOpen } = fixture();
  expect(hardenedPreferences("preload")).toMatchObject({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    webSecurity: true,
  });
  const sender = (senderFrame: unknown) =>
    isTrustedSender({ sender: wc, senderFrame } as IpcMainInvokeEvent, wc, (url) =>
      url.startsWith(`${web}/`),
    );
  expect(sender(mainFrame)).toBe(true);
  expect(sender(child)).toBe(false);
  expect(sender({ ...mainFrame })).toBe(false);
  const event = (name: string, url: string, isMainFrame: boolean, initiator: unknown) => {
    const preventDefault = vi.fn();
    contents.emit(
      name,
      { url, isMainFrame, initiator, frame: isMainFrame ? mainFrame : child, preventDefault },
      url,
    );
    return preventDefault.mock.calls.length > 0;
  };
  expect(event("will-frame-navigate", childUrl, false, mainFrame)).toBe(false);
  expect(event("will-frame-navigate", `${web}/login`, false, child)).toBe(true);
  expect(event("will-frame-navigate", childUrl, false, child)).toBe(true);
  expect(event("will-navigate", `${web}/teams`, true, child)).toBe(true);
  expect(event("will-redirect", childUrl, true, mainFrame)).toBe(true);
  expect(event("will-redirect", `${web}/login`, false, child)).toBe(true);
  const popup = windowOpen.mock.calls.at(-1)?.[0];
  expect(popup({ url: "https://outside.example/", referrer: { url: child.url } })).toEqual({
    action: "deny",
  });
  expect(hooks.open).not.toHaveBeenCalled();
  expect(popup({ url: "https://outside.example/", referrer: { url: mainFrame.url } })).toEqual({
    action: "deny",
  });
  expect(hooks.open).toHaveBeenCalledOnce();
});
it("withholds prompts, device grants, webviews and permission checks from all viewer frames", () => {
  const { wc, contents } = fixture();
  const callback = vi.fn();
  const request = hooks.request.mock.calls.at(-1)?.[0];
  for (const url of [web, childUrl]) {
    request(wc, "notifications", callback, { requestingUrl: url, isMainFrame: false });
    expect(callback).toHaveBeenLastCalledWith(false);
  }
  request(wc, "notifications", callback, { requestingUrl: web, isMainFrame: true });
  expect(callback).toHaveBeenLastCalledWith(true);
  expect(hooks.check.mock.calls.at(-1)?.[0](wc, "notifications", viewer, {})).toBe(false);
  expect(hooks.device.mock.calls.at(-1)?.[0]()).toBe(false);
  const preventDefault = vi.fn();
  contents.emit("will-attach-webview", { preventDefault });
  expect(preventDefault).toHaveBeenCalled();
});

it("admits only the registered current viewer correlation in its own installed partition", async () => {
  const api = "https://api.example";
  let current = true;
  let published = viewer;
  const fetcher = vi.fn(async () =>
    Response.json({ status: "ok", filePreviewOrigin: "https://files.example", appViewerOrigin: published }),
  );
  const policy = await createInstalledViewers(api, web, fetcher);
  const resource = viewer + MINI_APP_VIEWER_PATH;
  expect(policy.sources()).toEqual([
    "https://files.example/api/v1/files/preview",
    resource,
    "https://api.example/api/v1/apps/frame",
  ]);
  const id = crypto.randomUUID(),
    target = `${resource}#desktop.${id}`;
  expect(await policy.approveViewer(undefined, () => current)).toBe(viewer);
  expect(policy.claim(target)).toBeNull();
  expect(await policy.approveViewer(id, () => current)).toBe(viewer);
  for (const rejected of [
    resource,
    `${resource}#member.${id}`,
    `${resource}#public.${id}`,
    `${resource}#desktop.${crypto.randomUUID()}`,
    target.replace(viewer, web),
    `${resource}?foo#desktop.${id}`,
  ])
    expect(policy.claim(rejected)).toBeNull();
  const active = policy.claim(target);
  expect(active?.()).toBe(true);
  expect(policy.claim(target)).toBeNull();
  current = false;
  expect(active?.()).toBe(false);
  expect(await policy.approveViewer(id, () => current)).toBeNull();
  current = true;
  published = "https://other.example";
  expect(await policy.approveViewer(id, () => current)).toBeNull();
  expect(policy.claim(target)).toBeNull();
});

it("rechecks installed media decisions after the OS answer and confines links to the active top frame", async () => {
  const { wc, contents, mainFrame, child, windowOpen } = fixture();
  const request = vi.fn(),
    check = vi.fn();
  Object.assign(contents, {
    session: { setPermissionRequestHandler: request, setPermissionCheckHandler: check },
  });
  mainFrame.url = "ocw-app://workspace/login";
  let current = true;
  installedActions(wc, "main", () => (current ? () => current : null));
  const answer = vi.fn();
  const call = request.mock.calls[0]![0];
  const media = { mediaTypes: ["audio"], requestingUrl: mainFrame.url, isMainFrame: true };
  call(wc, "media", answer, { ...media, isMainFrame: false });
  call(wc, "media", answer, { ...media, mediaTypes: ["video"] });
  call(wc, "media", answer, { ...media, requestingUrl: web });
  expect(answer.mock.calls).toEqual([[false], [false], [false]]);
  call(wc, "media", answer, media);
  current = false;
  await Promise.resolve();
  expect(answer).toHaveBeenNthCalledWith(4, false);
  const allowed = check.mock.calls[0]![0];
  expect(allowed(wc, "media", "ocw-app://workspace", { isMainFrame: true, mediaType: "audio" })).toBe(false);
  current = true;
  expect(allowed(wc, "media", "ocw-app://workspace", { isMainFrame: true, mediaType: "audio" })).toBe(true);
  expect(allowed(wc, "media", "ocw-app://workspace", { isMainFrame: false, mediaType: "audio" })).toBe(false);
  const open = windowOpen.mock.calls.at(-1)![0];
  hooks.open.mockClear();
  const url = "https://outside.example/";
  Object.assign(mainFrame, { framesInSubtree: [mainFrame, child] });
  expect(open({ url, referrer: { url: childUrl } })).toEqual({ action: "deny" });
  expect(open({ url, referrer: { url: "" } })).toEqual({ action: "deny" });
  expect(hooks.open).not.toHaveBeenCalled();
  Object.assign(mainFrame, { framesInSubtree: [mainFrame] });
  expect(open({ url, referrer: { url: mainFrame.url } })).toEqual({ action: "deny" });
  expect(hooks.open).toHaveBeenCalledOnce();
  current = false;
  open({ url, referrer: { url: mainFrame.url } });
  expect(hooks.open).toHaveBeenCalledOnce();
});

// Electron asks will-frame-navigate first, for the top frame too, and never emits will-navigate once that is refused. The
// frame guard refused every top-frame navigation there, so a sign-in page (location.assign) never reached the browser.
it("hands a top-frame navigation to the system browser and still refuses every other frame", () => {
  const { wc, contents, mainFrame, child } = fixture();
  const webRequest = Object.fromEntries(
    ["onBeforeRequest", "onBeforeSendHeaders", "onHeadersReceived", "onCompleted", "onErrorOccurred"].map(
      (name) => [name, vi.fn()],
    ),
  );
  contents.removeAllListeners();
  Object.assign(contents, {
    isDestroyed: () => false,
    session: { webRequest, setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
  });
  Object.assign(mainFrame, { url: "ocw-app://workspace/login", origin: "ocw-app://workspace" });
  let member = true;
  guardInstalledFrames(wc, () => true);
  installedActions(wc, "main", () => (member ? () => member : null));
  hooks.open.mockClear();
  const navigate = (url: string, isMainFrame: boolean, initiator: unknown) => {
    for (const name of isMainFrame ? ["will-frame-navigate", "will-navigate"] : ["will-frame-navigate"]) {
      const event = {
        url,
        isMainFrame,
        initiator,
        frame: isMainFrame ? mainFrame : child,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      contents.emit(name, event, url);
      if (event.defaultPrevented) return "refused";
    }
    return "committed";
  };
  const provider = "https://accounts.example/authorize?state=s";
  expect(navigate(provider, true, mainFrame)).toBe("refused");
  expect(hooks.open).toHaveBeenCalledExactlyOnceWith(provider);
  hooks.open.mockClear();
  expect(navigate(provider, true, child)).toBe("refused");
  expect(navigate(provider, false, mainFrame)).toBe("refused");
  expect(navigate("ocw-app://workspace/other", true, mainFrame)).toBe("refused");
  expect(navigate("file:///etc/hosts", true, mainFrame)).toBe("refused");
  member = false;
  expect(navigate(provider, true, mainFrame)).toBe("refused");
  expect(hooks.open).not.toHaveBeenCalled();
});
