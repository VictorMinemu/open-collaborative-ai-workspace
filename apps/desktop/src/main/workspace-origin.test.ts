import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  endsWorkspaceDocument,
  LOGIN,
  loadWorkspaceAssets,
  registerWorkspaceScheme,
  workspacePartition,
} from "./workspace-origin";

const register = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ protocol: { registerSchemesAsPrivileged: register } }));
const origin = "ocw-app://workspace";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function bundle() {
  const root = mkdtempSync(join(tmpdir(), "workspace-assets-"));
  roots.push(root);
  mkdirSync(join(root, "assets"));
  const files = [
    "index.html",
    "assets/login-C1.js",
    "assets/login-2.css",
    "assets/workspace-icon.png",
    "pdfjs/6.5.438/pdf.worker.min.mjs",
    "pdfjs/6.5.438/standard_fonts/LiberationSans-Regular.ttf",
    "pdfjs/6.5.438/cmaps/Adobe-Japan1-0.bcmap",
    "pdfjs/6.5.438/wasm/jbig2.wasm",
    "emojibase/17.0.0/en/data.json",
    "emojibase/17.0.0/en/messages.json",
  ].map((name) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), name);
    return { name, size: name.length, sha256: createHash("sha256").update(name).digest("hex") };
  });
  function save() {
    writeFileSync(join(root, "assets.json"), JSON.stringify({ version: 1, files }));
  }
  save();
  return { root, files, save };
}
it("registers a standard secure scheme without disabling CSP, isolation or CORS", () => {
  registerWorkspaceScheme();
  expect(register).toHaveBeenCalledExactlyOnceWith([
    {
      scheme: "ocw-app",
      privileges: { secure: true, standard: true, supportFetchAPI: true, corsEnabled: true },
    },
  ]);
});
it("uses one private in-memory partition per remote workspace", () => {
  const first = workspacePartition("https://one.example");
  expect(first).toMatch(/^ocw-workspace-[a-f0-9]{64}$/);
  expect(first).not.toBe(workspacePartition("https://two.example"));
  expect(first).not.toBe(workspacePartition("https://one.example:8443"));
  for (const value of [
    "",
    "https://one.example/path",
    "https://user@one.example",
    "file:///app",
    "http://one.example",
  ])
    expect(() => workspacePartition(value)).toThrow();
});
it("serves immutable bytes on exact routes and refuses mutations, ambiguous names and foreign documents", async () => {
  const { root } = bundle();
  const serve = loadWorkspaceAssets(root);
  writeFileSync(join(root, "assets/login-C1.js"), "replacement");
  const document = serve(LOGIN, "GET");
  expect(document.status).toBe(200);
  expect(await document.text()).toBe("index.html");
  expect(document.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect(document.headers.get("content-security-policy")).toContain("frame-src 'none'");
  expect(document.headers.get("content-security-policy")).toContain("img-src 'self' data: blob:");
  expect(document.headers.get("content-security-policy")).toContain("media-src 'self' blob:");
  expect(document.headers.get("content-security-policy")).toContain("worker-src 'self';");
  expect(document.headers.get("x-content-type-options")).toBe("nosniff");
  expect(document.headers.get("cache-control")).toBe("no-store");
  const js = serve(`${origin}/assets/login-C1.js`, "GET");
  expect(await js.text()).toBe("assets/login-C1.js");
  expect(serve(`${origin}/assets/login-2.css`, "GET").headers.get("content-type")).toContain("text/css");
  for (const method of ["POST", "PUT", "DELETE", "HEAD"]) expect(serve(LOGIN, method).ok).toBe(false);
  for (const input of [
    "https://workspace/login",
    "ocw-app://other/login",
    "ocw-app://workspace:443/login",
    "ocw-app://x@workspace/login",
    "ocw-app://workspace.example/login",
    "ocw-app://workspace./login",
    "/index.html",
    "/assets.json",
    "/login?x",
    "/login#",
    "/assets/../login",
    "/%2e%2e/login",
    "/assets%2flogin-C1.js",
    "/assets%5Clogin-C1.js",
    "/assets/unknown.js",
    "/assets/login-C1.js.map",
    "/assets\\login-C1.js",
    "//login",
    "/login/",
    "/api/v1/me",
  ]) {
    const response = serve(input.startsWith("/") ? origin + input : input, "GET");
    expect(response.ok).toBe(false);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toBe("");
  }
  expect(() => loadWorkspaceAssets(root)).toThrow();
});
it("rejects duplicate, missing, oversized, traversing and substituted entries before creating a window", () => {
  for (const problem of ["extra", "duplicate", "missing", "huge", "digest", "traversal", "link"]) {
    const { root, files, save } = bundle();
    if (problem === "duplicate") files.push(files[0]!);
    if (problem === "missing") files.shift();
    if (problem === "huge") files[0]!.size = 8388609;
    if (problem === "digest") files[0]!.sha256 = "0".repeat(64);
    if (problem === "traversal") files[0]!.name = "../file";
    if (problem === "extra") Object.assign(files[0]!, { route: "/" });
    if (problem === "link") {
      const link = join(root, "index.html");
      const other = join(root, "unlisted.html");
      writeFileSync(other, "index.html");
      rmSync(link);
      symlinkSync(other, link);
    }
    save();
    expect(() => loadWorkspaceAssets(root)).toThrow();
  }
});

it("restricts worker and font resources to exact verified local paths with explicit MIME types", () => {
  const { root, files, save } = bundle();
  const serve = loadWorkspaceAssets(root);
  for (const [path, type] of [
    ["assets/workspace-icon.png", "image/png"],
    ["pdfjs/6.5.438/pdf.worker.min.mjs", "text/javascript"],
    ["pdfjs/6.5.438/standard_fonts/LiberationSans-Regular.ttf", "font/ttf"],
    ["pdfjs/6.5.438/cmaps/Adobe-Japan1-0.bcmap", "application/octet-stream"],
    ["pdfjs/6.5.438/wasm/jbig2.wasm", "application/wasm"],
    ["emojibase/17.0.0/en/data.json", "application/json"],
    ["emojibase/17.0.0/en/messages.json", "application/json"],
  ] as const) {
    expect(serve(`${origin}/${path}`, "GET").headers.get("content-type")).toContain(type);
    expect(serve(`https://workspace/${path}`, "GET").status).toBe(404);
    expect(serve(`${origin}/${path}?v=1`, "GET").status).toBe(404);
  }
  expect(serve(LOGIN, "GET").headers.get("content-security-policy")).toContain("worker-src 'self'");
  expect(serve(`${origin}/pdfjs/6.5.438/wasm/quickjs-eval.js`, "GET").status).toBe(404);
  files.splice(
    files.findIndex((f) => f.name.endsWith(".mjs")),
    1,
  );
  save();
  expect(() => loadWorkspaceAssets(root)).toThrow();
});

import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { createInstalledViewers } from "./preview-origin";
import { guardInstalledFrames } from "./security";

it("allows a single minted direct child while keeping the login document local and every frame credential-free", async () => {
  const api = "https://api.example";
  const views = await createInstalledViewers(api, api, async () =>
    Response.json({ status: "ok", filePreviewOrigin: null }),
  );
  const url = `${api}/api/v1/files/preview?t=fpv1.e30.${"a".repeat(43)}`;
  const { root } = bundle();
  const serve = loadWorkspaceAssets(root);
  const csp = serve(LOGIN, "GET", views).headers.get("content-security-policy");
  expect(csp).toContain(
    "frame-src https://api.example/api/v1/files/preview https://api.example/api/v1/apps/frame;",
  );
  expect(csp).toContain("script-src 'self'");
  expect(serve(LOGIN, "GET").headers.get("content-security-policy")).toContain("frame-src 'none'");
  const mainFrame = { parent: null, origin, url: LOGIN, detached: false },
    child = { parent: mainFrame, frameTreeNodeId: 3 };
  const hooks = {
    onBeforeRequest: vi.fn(),
    onBeforeSendHeaders: vi.fn(),
    onHeadersReceived: vi.fn(),
    onErrorOccurred: vi.fn(),
    onCompleted: vi.fn(),
  };
  const contents = Object.assign(new EventEmitter(), {
    id: 4,
    mainFrame,
    isDestroyed: () => false,
    getURL: () => LOGIN,
    session: { webRequest: hooks },
  });
  let current = true;
  guardInstalledFrames(contents as unknown as WebContents, () => current, views);
  const nav = (target = url, initiator: unknown = mainFrame, frame: unknown = child) => {
    const preventDefault = vi.fn();
    contents.emit("will-frame-navigate", {
      url: target,
      isMainFrame: false,
      initiator,
      frame,
      preventDefault,
    });
    return preventDefault.mock.calls.length === 0;
  };
  const request = {
    url,
    method: "GET",
    id: 1,
    initiatorOrigin: origin,
    resourceType: "subFrame",
    frame: child,
    webContentsId: 4,
  };
  const evaluate = (hook: typeof hooks.onBeforeRequest, extra: Record<string, unknown> = {}) => {
    const done = vi.fn();
    hook.mock.calls[0]?.[0]({ ...request, ...extra }, done);
    expect(done).toHaveBeenCalledOnce();
    return done.mock.calls[0]?.[0];
  };
  expect(nav()).toBe(false);
  const authorize = async () =>
    expect(
      await views.approvePreview(
        { url, expiresAt: new Date(Date.now() + 90000).toISOString() },
        () => current,
      ),
    ).toBe(true);
  await authorize();
  expect(nav(url, child)).toBe(false);
  expect(nav(url, mainFrame, { parent: child })).toBe(false);
  expect(nav(url.replace("/preview?", "/document?"))).toBe(false);
  expect(nav()).toBe(true);
  expect(evaluate(hooks.onBeforeRequest)).toEqual({ cancel: false });
  expect(
    evaluate(hooks.onBeforeSendHeaders, {
      requestHeaders: { Cookie: "fixture", Authorization: "fixture", "Sec-Fetch-Dest": "iframe" },
    }),
  ).toEqual({ requestHeaders: { "Sec-Fetch-Dest": "iframe" } });
  const answer = {
    statusCode: 200,
    responseHeaders: {
      "Content-Type": ["text/html; charset=utf-8"],
      "Content-Security-Policy": [
        `sandbox allow-scripts; default-src 'none'; connect-src 'none'; frame-ancestors ${origin}; base-uri 'none'`,
      ],
    },
  };
  expect(evaluate(hooks.onHeadersReceived, answer)).toEqual({ cancel: false });
  expect(evaluate(hooks.onHeadersReceived, { ...answer, statusCode: 302 })).toEqual({ cancel: true });
  expect(evaluate(hooks.onBeforeRequest, { id: 2 })).toEqual({ cancel: true });
  expect(evaluate(hooks.onBeforeRequest, { resourceType: "mainFrame" })).toEqual({ cancel: true });
  expect(evaluate(hooks.onBeforeRequest, { resourceType: "script" })).toEqual({ cancel: true });
  current = false;
  expect(evaluate(hooks.onHeadersReceived, answer)).toEqual({ cancel: true });
  expect(nav()).toBe(false);
});

it("matches the exact approved viewer fragment and its network form without accepting another correlation", async () => {
  const api = "https://api.example";
  const appViewerOrigin = "https://viewer.example";
  const views = await createInstalledViewers(api, api, async () =>
    Response.json({ status: "ok", filePreviewOrigin: null, appViewerOrigin }),
  );
  const document = `${appViewerOrigin}/api/v1/mini-apps/viewer/abi-1`;
  const mainFrame = { parent: null, origin, url: LOGIN, detached: false };
  const frame = { parent: mainFrame, frameTreeNodeId: 2, detached: false };
  const hooks = {
    onBeforeRequest: vi.fn(),
    onBeforeSendHeaders: vi.fn(),
    onHeadersReceived: vi.fn(),
    onErrorOccurred: vi.fn(),
    onCompleted: vi.fn(),
  };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame,
    id: 4,
    isDestroyed: () => false,
    getURL: () => LOGIN,
    session: { webRequest: hooks },
  });
  guardInstalledFrames(contents as unknown as WebContents, () => true, views);
  for (const retainFragment of [false, true]) {
    const correlation = crypto.randomUUID();
    const url = `${document}#desktop.${correlation}`;
    expect(await views.approveViewer(correlation, () => true)).toBe(appViewerOrigin);
    const preventDefault = vi.fn();
    contents.emit("will-frame-navigate", {
      url,
      isMainFrame: false,
      initiator: mainFrame,
      frame,
      preventDefault,
    });
    expect(preventDefault).not.toHaveBeenCalled();
    const run = (hook: typeof hooks.onBeforeRequest, href: string, extra: Record<string, unknown> = {}) => {
      const done = vi.fn();
      hook.mock.calls[0]?.[0](
        {
          url: href,
          method: "GET",
          id: retainFragment ? 10 : 9,
          initiatorOrigin: origin,
          resourceType: "subFrame",
          frame,
          webContentsId: 4,
          ...extra,
        },
        done,
      );
      expect(done).toHaveBeenCalledOnce();
      return done.mock.calls[0]?.[0];
    };
    for (const other of [
      `${document}#desktop.${crypto.randomUUID()}`,
      `${document}#public.${correlation}`,
      `${url}#`,
      `${document}?v=1`,
    ]) {
      expect(run(hooks.onBeforeRequest, other)).toEqual({ cancel: true });
    }
    expect(run(hooks.onBeforeRequest, url, { initiatorOrigin: "null" })).toEqual({ cancel: true });
    expect(run(hooks.onBeforeRequest, retainFragment ? url : document)).toEqual({ cancel: false });
    expect(run(hooks.onBeforeRequest, url)).toEqual({ cancel: true });
    expect(run(hooks.onBeforeSendHeaders, url, { requestHeaders: { Cookie: "fixture" } })).toEqual({
      requestHeaders: {},
    });
    expect(run(hooks.onBeforeSendHeaders, document, { requestHeaders: {} })).toEqual({ requestHeaders: {} });
  }
});

// Electron emits did-start-navigation before will-navigate. A main-frame navigation off the workspace origin is always
// refused and never commits; ending the lease for it denied the system-browser handoff (ADR-0116) and left the window
// without a transport, so no later link opened either.
it("keeps the workspace document for an external handoff and ends it for any other main-frame navigation", () => {
  const start = (url: string, isMainFrame = true, isSameDocument = false) =>
    endsWorkspaceDocument({ url, isMainFrame, isSameDocument }, LOGIN);
  expect(start("https://idp.example/authorize?state=s")).toBe(false);
  expect(start("http://localhost:4000/connect")).toBe(false);
  expect(start(LOGIN, true, true)).toBe(false);
  expect(start("https://viewer.example/frame", false)).toBe(false);
  expect(start(LOGIN)).toBe(true);
  expect(start(`${origin}/other`)).toBe(true);
  expect(start(`${origin}/other`, true, true)).toBe(true);
  expect(start("about:blank")).toBe(true);
  expect(start("file:///etc/hosts")).toBe(true);
  expect(start("not a url")).toBe(true);
  expect(
    endsWorkspaceDocument({ url: LOGIN, isMainFrame: true, isSameDocument: true }, `${origin}/other`),
  ).toBe(true);
});
