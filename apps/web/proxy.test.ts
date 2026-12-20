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
      "https://*.example",
      "https://bad.example,other",
      "https://bad.example;",
      "https://user@api.example",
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
  it("allows a private export form at the configured API path even after client navigation", () => {
    vi.stubEnv("OCW_S3_PUBLIC_URL", "https://storage.example.com");
    vi.stubEnv("OCW_FILE_PREVIEW_ORIGIN", "https://preview.example.com");
    for (const api of ["https://api.example.com", "http://127.0.0.1:6990", "http://localhost:4000"]) {
      vi.stubEnv("OCW_PUBLIC_API_URL", api + "/");
      for (const page of ["/settings/profile", "/chat"]) {
        expect(
          policyOf(page)
            ?.split("; ")
            .filter((s) => s.startsWith("form-action")),
        ).toEqual(["form-action 'self' " + api + "/api/v1/me/exports/"]);
      }
    }
  });

  it("keeps forms same-origin when the API cannot receive a private download", () => {
    for (const api of [
      "",
      "not a url",
      "http://remote.example",
      "https://x@api.example",
      "https://api.example/sub",
      "https://api.example?query",
      "https://api.example#fragment",
      "https://*.example",
      "https://api.example,other",
      "https://api.example;",
    ]) {
      vi.stubEnv("OCW_PUBLIC_API_URL", api);
      expect(
        policyOf("/settings/profile")
          ?.split("; ")
          .filter((s) => s.startsWith("form-action")),
      ).toEqual(["form-action 'self'"]);
    }
  });

  it("passes the request through with the exact frame-src directive, read from the environment on every request", () => {
    vi.stubEnv("OCW_PUBLIC_API_URL", "https://api.one.example/");
    vi.stubEnv("OCW_FILE_PREVIEW_ORIGIN", "");
    const first = proxy(new NextRequest(`http://localhost:3000/agent/${BOT}/files`));
    expect(first.headers.get("x-middleware-next")).toBe("1");
    expect(first.headers.get("location")).toBeNull();
    expect(first.headers.get("content-security-policy")?.split("; ").at(-1)).toBe(
      "frame-src 'self' https://api.one.example",
    );

    vi.stubEnv("OCW_PUBLIC_API_URL", "https://api.two.example");
    vi.stubEnv("OCW_FILE_PREVIEW_ORIGIN", "https://preview.two.example");
    expect(policyOf(`/agent/${BOT}/files`)?.split("; ").at(-1)).toBe(
      "frame-src 'self' https://api.two.example https://preview.two.example",
    );
  });

  it("defaults the API to http://localhost:4000 like the root layout", () => {
    vi.stubEnv("OCW_PUBLIC_API_URL", undefined);
    vi.stubEnv("OCW_FILE_PREVIEW_ORIGIN", undefined);
    expect(policyOf("/")?.split("; ").at(-1)).toBe("frame-src 'self' http://localhost:4000");
  });

  it("enforces the member policy with existing file framing and no report-only fallback", () => {
    vi.stubEnv("OCW_PUBLIC_API_URL", "https://api.example.com");
    const res = proxy(new NextRequest("http://localhost:3000/chat"));
    expect(res.headers.get("content-security-policy-report-only")).toBeNull();
    expect(res.headers.get("content-security-policy")).toContain("frame-src 'self' https://api.example.com");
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

it("overwrites spoofed rendering headers and issues a fresh enforcing nonce for every document", () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("OCW_PUBLIC_API_URL", "https://api.example.test");
  vi.stubEnv("OCW_PUBLIC_WEB_URL", "https://web.example.test");
  vi.stubEnv("OCW_APP_VIEWER_ORIGIN", "https://render.test");
  vi.stubEnv("OCW_S3_PUBLIC_URL", "https://storage.test");
  const headers = { "x-nonce": "spoofed", "content-security-policy": "script-src *" };
  const policies = new Set<string>();
  for (const page of ["/chat", "/mini-apps", "/agent/a/files/sandbox/report.pdf"]) {
    const response = proxy(new NextRequest("https://web.example.test" + page, { headers }));
    const policy = response.headers.get("content-security-policy") ?? "";
    const nonce = response.headers.get("x-middleware-request-x-nonce");
    expect(nonce).toMatch(/^[a-zA-Z0-9+/]{22,}={0,2}$/);
    expect(policy).toBe(response.headers.get("x-middleware-request-content-security-policy"));
    expect(policy).toContain(`'nonce-${nonce}'`);
    expect(policy).toContain("frame-src 'self' https://api.example.test https://render.test");
    expect(policy).toContain("wss://api.example.test");
    expect(policy).toContain("https://storage.test");
    expect(policy).toContain("'wasm-unsafe-eval'");
    expect(policy).not.toMatch(/'unsafe-eval'|spoofed|script-src \*/);
    policies.add(policy);
  }
  expect(policies.size).toBe(3);
});
