// 07.25 (D-34, D-48): the optional preview origin comes from one `GET <apiUrl>/health`; anything but a clean http(s)
// origin, and any failure, leaves only the web and API origins allowed for the preview frame.
import { describe, expect, it } from "vitest";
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
