// Next 16.3.6 ships the proxy matcher helper under its pre-rename name; the proxy docs already call it
// `unstable_doesProxyMatch`, so the test uses that name and only this import changes when Next renames the export.
import { unstable_doesMiddlewareMatch as unstable_doesProxyMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "./next.config";
import { config, frameSrcPolicy, proxy } from "./proxy";

/**
 * The web's `frame-src` policy (07.25-10; D-35, D-15): every page may frame only itself, the API and the optional
 * preview origin, so an HTML preview cannot navigate its own frame to an attacker's URL. The proxy reads the
 * deployment's URLs on every request (one image serves any deployment) and skips only the static folders.
 */

const BOT = "00000000-0000-4000-8000-000000000001";
const SAVED = "00000000-0000-4000-8000-0000000000aa";

const matches = (url: string) => unstable_doesProxyMatch({ config, nextConfig, url });
const policyOf = (path: string) =>
  proxy(new NextRequest(`http://localhost:3000${path}`)).headers.get("content-security-policy");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("frameSrcPolicy", () => {
  it("frame-src lists self, the API origin and the preview origin when set", () => {
    expect(
      frameSrcPolicy({ apiUrl: "https://api.example.com/", previewOrigin: "https://preview.example.com" }),
    ).toBe("frame-src 'self' https://api.example.com https://preview.example.com");
    expect(frameSrcPolicy({ apiUrl: "https://api.example.com/base/", previewOrigin: null })).toBe(
      "frame-src 'self' https://api.example.com",
    );
    expect(
      frameSrcPolicy({ apiUrl: "http://localhost:4000", previewOrigin: "http://localhost:4000/x" }),
    ).toBe("frame-src 'self' http://localhost:4000");
  });

  it("a malformed or non-http value is skipped", () => {
    for (const bad of [
      "",
      "   ",
      "not a url",
      "javascript:alert(1)",
      "data:text/html,x",
      "ftp://files.example.com",
      "/api",
    ]) {
      expect(frameSrcPolicy({ apiUrl: "https://api.example.com", previewOrigin: bad }), bad).toBe(
        "frame-src 'self' https://api.example.com",
      );
      expect(frameSrcPolicy({ apiUrl: bad, previewOrigin: null }), bad).toBe("frame-src 'self'");
    }
  });

  it("no other directive is added, even from a value that tries to smuggle one in", () => {
    const policy = frameSrcPolicy({
      apiUrl: "https://api.example.com; script-src *",
      previewOrigin: "https://preview.example.com;default-src *",
    });
    expect(policy.startsWith("frame-src ")).toBe(true);
    expect(policy).not.toContain(";");
    expect(policy).not.toContain("script-src");
    expect(policy).not.toContain("default-src");
  });
});

describe("proxy", () => {
  it("passes the request through with exactly the frame-src header, read from the environment on every request", () => {
    vi.stubEnv("OCW_PUBLIC_API_URL", "https://api.one.example/");
    vi.stubEnv("OCW_FILE_PREVIEW_ORIGIN", "");
    const first = proxy(new NextRequest(`http://localhost:3000/agent/${BOT}/files`));
    expect(first.headers.get("x-middleware-next")).toBe("1");
    expect(first.headers.get("location")).toBeNull();
    expect(first.headers.get("content-security-policy")).toBe("frame-src 'self' https://api.one.example");

    vi.stubEnv("OCW_PUBLIC_API_URL", "https://api.two.example");
    vi.stubEnv("OCW_FILE_PREVIEW_ORIGIN", "https://preview.two.example");
    expect(policyOf(`/agent/${BOT}/files`)).toBe(
      "frame-src 'self' https://api.two.example https://preview.two.example",
    );
  });

  it("defaults the API to http://localhost:4000 like the root layout", () => {
    vi.stubEnv("OCW_PUBLIC_API_URL", undefined);
    vi.stubEnv("OCW_FILE_PREVIEW_ORIGIN", undefined);
    expect(policyOf("/")).toBe("frame-src 'self' http://localhost:4000");
  });

  it("sets no Content-Security-Policy-Report-Only and nothing but the one directive", () => {
    vi.stubEnv("OCW_PUBLIC_API_URL", "https://api.example.com");
    const res = proxy(new NextRequest("http://localhost:3000/chat"));
    expect(res.headers.get("content-security-policy-report-only")).toBeNull();
    expect(res.headers.get("content-security-policy")).not.toContain(";");
  });
});

describe("config.matcher", () => {
  it("the matcher skips /_next and /pdfjs", () => {
    for (const url of [
      "/_next/static/chunks/a.js",
      "/_next/image?url=%2Fx.png&w=64&q=75",
      "/pdfjs/6.5.438/pdf.worker.min.mjs",
      "/pdfjs/6.5.438/wasm/openjpeg.wasm",
      "/emojibase/17.0.0/en/data.json",
      "/favicon.ico",
      "/robots.txt",
    ]) {
      expect(matches(url), url).toBe(false);
    }
  });

  it("a Files route whose last segment has an extension still gets the policy", () => {
    for (const url of [
      "/",
      "/chat",
      `/agent/${BOT}/files`,
      `/agent/${BOT}/files/sandbox/report.html`,
      `/agent/${BOT}/files/sandbox/reports/q3.pdf`,
      `/agent/${BOT}/files/memory/${SAVED}/notes.md`,
      `/agent/${BOT}/files/saved/${SAVED}`,
      `/agent/${BOT}/files/sandbox/report.html?window=1`,
      // Names that only start like a skipped folder are pages, not static files.
      `/agent/${BOT}/files/sandbox/pdfjs/notes.txt`,
      "/robots.txt.html",
    ]) {
      expect(matches(url), url).toBe(true);
    }
  });
});
