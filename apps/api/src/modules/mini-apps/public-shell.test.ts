import { createHash } from "node:crypto";
import { MINI_APP_ACTION_PATH, MINI_APP_VIEWER_PATH } from "@ocw/contracts";
import { expect, it } from "vitest";
import { publicMiniAppShell } from "./public-shell.js";

it("serves a standalone page with one pinned style and script and only its fixed viewer as a frame", () => {
  const viewer = "https://viewer.example";
  const { body, policy } = publicMiniAppShell(viewer);
  expect(body).toContain(viewer + MINI_APP_VIEWER_PATH);
  expect(body).toContain(MINI_APP_ACTION_PATH);
  for (const tag of ["style", "script"]) {
    const parts = Array.from(body.matchAll(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">", "g")));
    expect(parts).toHaveLength(1);
    const hash = createHash("sha256")
      .update(parts[0]?.[1] ?? "")
      .digest("base64");
    expect(policy).toContain(tag + "-src 'sha256-" + hash + "'");
  }
  for (const required of [
    "default-src 'none'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "frame-src " + viewer,
    "base-uri 'none'",
    "form-action 'none'",
  ]) {
    expect(policy).toContain(required);
  }
  expect(policy).not.toMatch(/unsafe-inline|unsafe-eval|data:|blob:/);
  expect(body).not.toMatch(
    /srcdoc|innerHTML|cookie|localStorage|sessionStorage|indexedDB|serviceWorker|sendBeacon|analytics|NextData|postMessage\([^)]*["']\*["']/,
  );
  expect(() => publicMiniAppShell("https://invalid.example/path")).toThrow();
});

it("scrubs the fragment synchronously and uses no member request defaults, credentials, cache or redirects", () => {
  const { body } = publicMiniAppShell("https://viewer.example");
  const clear = body.indexOf("history.replaceState(");
  expect(clear).toBeGreaterThan(0);
  expect(clear).toBeLessThan(body.indexOf("fetch("));
  expect(clear).toBeLessThan(body.indexOf('createElement("iframe")'));
  expect(body).toMatch(/credentials:\s*"omit"/);
  expect(body).toMatch(/cache:\s*"no-store"/);
  expect(body).toMatch(/redirect:\s*"error"/);
  expect(body).toContain("This link is unavailable.");
  expect(body).toContain("Public copy");
});
