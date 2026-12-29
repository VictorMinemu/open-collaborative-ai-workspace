// 07.25 (D-34, D-48): the optional preview origin comes from one `GET <apiUrl>/health`; anything but a clean http(s)
// origin, and any failure, leaves only the web and API origins allowed for the preview frame.
import { once } from "node:events";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { viewerProbe } from "../../e2e/support/preview-probe";
import { previewOrigin } from "./preview-origin";

const API = "http://localhost:4000";

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  }) as typeof fetch;
  return { fn, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const health = (filePreviewOrigin: unknown, status = 200) =>
  fakeFetch(() =>
    json(status, {
      status: "ok",
      version: "1.0.0",
      checks: { db: "ok", redis: "ok" },
      filePreviewOrigin,
    }),
  );

describe("previewOrigin", () => {
  it("an https origin from /health is returned normalised", async () => {
    expect(await previewOrigin(API, health("https://Preview.Example.com").fn)).toBe(
      "https://preview.example.com",
    );
    expect(await previewOrigin(API, health("https://preview.example.com/").fn)).toBe(
      "https://preview.example.com",
    );
    expect(await previewOrigin(API, health("https://preview.example.com:8443").fn)).toBe(
      "https://preview.example.com:8443",
    );
    expect(await previewOrigin(API, health("http://localhost:4100").fn)).toBe("http://localhost:4100");
  });

  it("the field is read on a 503 too (the API sends it whatever the checks say)", async () => {
    expect(await previewOrigin(API, health("https://preview.example.com", 503).fn)).toBe(
      "https://preview.example.com",
    );
  });

  it("null is returned as null", async () => {
    expect(await previewOrigin(API, health(null).fn)).toBeNull();
  });

  it("a non-origin value is ignored", async () => {
    for (const value of [
      "https://preview.example.com/path",
      "https://preview.example.com/?x=1",
      "https://preview.example.com/#frag",
      "https://user:pw@preview.example.com",
      "https://user@preview.example.com",
      "javascript:alert(1)",
      "ftp://x",
      "file:///etc/passwd",
      "preview.example.com",
      "",
      42,
      true,
      { origin: "https://preview.example.com" },
      ["https://preview.example.com"],
    ]) {
      expect(await previewOrigin(API, health(value).fn)).toBeNull();
    }
    const missing = fakeFetch(() => json(200, { status: "ok", version: "1.0.0" }));
    expect(await previewOrigin(API, missing.fn)).toBeNull();
    const notObject = fakeFetch(() => json(200, ["https://preview.example.com"]));
    expect(await previewOrigin(API, notObject.fn)).toBeNull();
  });

  it("a failed fetch leaves web and API origins only", async () => {
    const down = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    expect(await previewOrigin(API, down.fn)).toBeNull();
    const notJson = fakeFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
    expect(await previewOrigin(API, notJson.fn)).toBeNull();
    const redirect = fakeFetch(
      () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    );
    expect(await previewOrigin(API, redirect.fn)).toBeNull();
    // A redirect is never read, even with a body that names an origin.
    const redirectWithBody = fakeFetch(() => json(307, { filePreviewOrigin: "https://evil.example" }));
    expect(await previewOrigin(API, redirectWithBody.fn)).toBeNull();
  });

  it("a timeout leaves web and API origins only", async () => {
    // Never answers on its own: settles only when the request's signal aborts.
    const hang = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    expect(await previewOrigin(API, hang.fn, 20)).toBeNull();
  });

  it("calls exactly <apiUrl>/health once with redirect manual and a timeout signal", async () => {
    const { fn, calls } = health("https://preview.example.com");
    await previewOrigin(API, fn);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API}/health`);
    expect(calls[0]?.init?.redirect).toBe("manual");
    expect(calls[0]?.init?.method ?? "GET").toBe("GET");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });
});

import { previewOriginReader, previewOrigins } from "./preview-origin";

it("accepts the app viewer only on a successful, small health response from the current server", async () => {
  const web = "https://workspace.test",
    api = "https://api.test",
    viewer = "https://viewer.test";
  const ok = { status: "ok", appViewerOrigin: viewer, filePreviewOrigin: "https://files.test" };
  const test = fakeFetch(() => json(200, ok));
  expect(await previewOrigins(api, web, test.fn)).toEqual({ files: "https://files.test", viewer });
  expect(test.calls).toHaveLength(1);
  expect(test.calls[0]?.init?.credentials).toBe("omit");
  for (const origin of [
    api,
    web,
    ok.filePreviewOrigin,
    "http://viewer.test",
    "https://viewer.test/#",
    "https://viewer.test/a/..",
    "https://user@viewer.test",
    "https://viewer.test:443",
    "https://*.test",
    "https://viewer.test.",
    null,
  ]) {
    expect(
      (await previewOrigins(api, web, fakeFetch(() => json(200, { ...ok, appViewerOrigin: origin })).fn))
        .viewer,
    ).toBeNull();
  }
  for (const [status, payload] of [
    [307, ok],
    [503, ok],
    [200, { ...ok, status: "error" }],
    [200, { ...ok, s: "x".repeat(65536) }],
  ] as const) {
    expect((await previewOrigins(api, web, fakeFetch(() => json(status, payload)).fn)).viewer).toBeNull();
  }
  const delayed = Promise.withResolvers<Response>();
  const reader = previewOriginReader();
  const waiting = reader.refresh(api, web, fakeFetch(() => delayed.promise).fn);
  expect(reader.current.viewer).toBeNull();
  await reader.refresh(
    "https://other.test",
    web,
    fakeFetch(() => json(200, { ...ok, appViewerOrigin: "https://next.test" })).fn,
  );
  delayed.resolve(json(200, ok));
  await waiting;
  expect(reader.current.viewer).toBe("https://next.test");
  reader.clear();
  expect(reader.current).toEqual({ files: null, viewer: null });
});

import { createInstalledViewers } from "./preview-origin";

describe("installed Files grants", () => {
  const files = "https://files.example";
  const web = "https://workspace.example",
    api = "https://api.example";
  const target = `${files}/api/v1/files/preview?t=fpv1.e30.${"a".repeat(43)}`;
  const grant = () => ({ url: target, expiresAt: new Date(Date.now() + 100000).toISOString() });
  it("pins a fresh mint to the exact current server, consumes it once and checks the lease again", async () => {
    let current = true;
    const source = health(files);
    const frames = await createInstalledViewers(api, web, source.fn);
    expect(frames.sources()).toEqual([`${files}/api/v1/files/preview`, `${api}/api/v1/apps/frame`]);
    expect(frames.claim(target)).toBeNull();
    expect(await frames.approvePreview(grant(), () => current)).toBe(true);
    expect(source.calls).toHaveLength(2);
    for (const call of source.calls) expect(call.init?.credentials).toBe("omit");
    for (const value of [`${target}&file=1`, `${target}#part`, target.replace(files, api), `${files}/other`])
      expect(frames.claim(value)).toBeNull();
    const active = frames.claim(target);
    expect(active?.()).toBe(true);
    expect(frames.claim(target)).toBeNull();
    current = false;
    expect(active?.()).toBe(false);
    expect(await frames.approvePreview(grant(), () => current)).toBe(false);
  });
  it("keeps a single-domain desktop installation working without allowing other resource kinds", async () => {
    const frames = await createInstalledViewers(api, web, health(null).fn);
    expect(frames.sources()).toEqual([`${api}/api/v1/files/preview`, `${api}/api/v1/apps/frame`]);
    const url = target.replace(files, api);
    expect(await frames.approvePreview({ ...grant(), url }, () => true)).toBe(true);
    expect(frames.claim(url)?.()).toBe(true);
    for (const value of [
      grant(),
      { ...grant(), url: `${api}/api/v1/files/document` },
      { ...grant(), url, expiresAt: new Date(0).toISOString() },
    ])
      expect(await frames.approvePreview(value, () => true)).toBe(false);
  });
  it("discards late, stale and replaced origins", async () => {
    const late = Promise.withResolvers<Response>();
    let n = 0;
    const source = fakeFetch(() =>
      ++n === 1 ? json(200, { status: "ok", filePreviewOrigin: files }) : late.promise,
    );
    const frames = await createInstalledViewers(api, web, source.fn);
    let current = true;
    const waiting = frames.approvePreview(grant(), () => current);
    current = false;
    late.resolve(json(200, { status: "ok", filePreviewOrigin: files }));
    expect(await waiting).toBe(false);
    expect(frames.claim(target)).toBeNull();
    for (const bad of [
      health(files, 503),
      health("https://files.example/demo"),
      health("http://files.example"),
      health("https://*.example"),
      health("https://user@files.example"),
    ]) {
      expect((await createInstalledViewers(api, web, bad.fn)).sources()).toEqual([
        `${api}/api/v1/apps/frame`,
      ]);
    }
    const replaced = await createInstalledViewers(api, web, health("https://new.example").fn);
    expect(await replaced.approvePreview(grant(), () => true)).toBe(false);
  });
});

describe("made app pages (ADR-0173)", () => {
  const api = "https://api.example";
  const url = `${api}/api/v1/apps/frame?t=mapp1.e30.${"a".repeat(43)}`;
  const open = () => createInstalledViewers(api, "https://workspace.example", health(null).fn);
  it("admits the exact minted address once, for the member it was minted for", async () => {
    const frames = await open();
    expect(frames.claim(url)).toBeNull();
    let current = true;
    expect(frames.approveApp(url, () => current)).toBe(true);
    for (const other of [`${url}&x=1`, `${url}#x`, url.replace("/frame?", "/frames?")])
      expect(frames.claim(other)).toBeNull();
    const active = frames.claim(url);
    expect(active?.()).toBe(true);
    expect(frames.claim(url)).toBeNull();
    current = false;
    expect(active?.()).toBe(false);
    expect(frames.approveApp(url, () => current)).toBe(false);
  });
  it("refuses another server, another path and anything that is not a page token", async () => {
    const frames = await open();
    for (const bad of [
      url.replace(api, "https://other.example"),
      url.replace("/apps/frame", "/files/preview"),
      `${api}/api/v1/apps/frame?t=fpv1.e30.${"a".repeat(43)}`,
      `${url}&next=https://other.example`,
      "",
    ])
      expect(frames.approveApp(bad, () => true)).toBe(false);
  });
});

it("accounts for exactly one bodyless private viewer discovery on the specified loopback API", async () => {
  const server = createServer();
  try {
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    const host = `127.0.0.1:${address.port}`;
    const origin = `http://${host}`;
    const metadata = viewerProbe(origin);
    const read = { method: "GET", url: "/health", headers: { host } };
    for (const other of [
      { method: "POST" },
      { url: "/api/v1/me" },
      { url: "/health?v=1" },
      { url: "/health/" },
    ]) {
      expect(metadata.accepts({ ...read, ...other })).toBe(false);
    }
    for (const key of [
      "authorization",
      "cookie",
      "x-ocw-viewer",
      "origin",
      "transfer-encoding",
      "content-length",
      "x-ocw-workspace",
      "x-ocw-client",
      "proxy-authorization",
      "referer",
    ]) {
      expect(metadata.accepts({ ...read, headers: { host, [key]: "1" } })).toBe(false);
    }
    expect(metadata.accepts({ ...read, headers: { host: "127.0.0.1:1" } })).toBe(false);
    expect(metadata.seen()).toBe(false);
    server.on("request", (req, res) => {
      res.statusCode = metadata.accepts(req) ? 200 : 403;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "ok", filePreviewOrigin: null }));
    });
    const approved = await createInstalledViewers(origin, origin);
    expect(approved.sources()).toEqual([`${origin}/api/v1/files/preview`, `${origin}/api/v1/apps/frame`]);
    expect(metadata.seen()).toBe(true);
    expect(metadata.accepts(read)).toBe(false);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
