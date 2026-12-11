import { describe, expect, it } from "vitest";
import { isPreviewHostAllowed, PREVIEW_PATH } from "./preview-host";

const ORIGIN = "https://preview.example.com";
const PREVIEW_HOST = "preview.example.com";
const APP_HOST = "app.example.com";

describe("isPreviewHostAllowed (07.25-06, D-35)", () => {
  it("no preview origin lets everything through", () => {
    for (const [host, method, url] of [
      [PREVIEW_HOST, "GET", "/api/v1/me"],
      [PREVIEW_HOST, "POST", PREVIEW_PATH],
      [APP_HOST, "GET", PREVIEW_PATH],
      [undefined, "DELETE", "/health"],
    ] as const) {
      expect(isPreviewHostAllowed(host, method, url, null), `${host} ${method} ${url}`).toBe(true);
    }
  });

  it("on the preview host only GET /api/v1/files/preview passes (with any query string)", () => {
    expect(PREVIEW_PATH).toBe("/api/v1/files/preview");
    expect(isPreviewHostAllowed(PREVIEW_HOST, "GET", "/api/v1/files/preview", ORIGIN)).toBe(true);
    expect(isPreviewHostAllowed(PREVIEW_HOST, "GET", "/api/v1/files/preview?t=abc.def", ORIGIN)).toBe(true);
    expect(isPreviewHostAllowed(PREVIEW_HOST, "GET", "/api/v1/files/preview?", ORIGIN)).toBe(true);
    expect(isPreviewHostAllowed(PREVIEW_HOST, "GET", "/api/v1/files/preview?a=/health", ORIGIN)).toBe(true);
  });

  it("HEAD, POST and OPTIONS on the preview host are refused", () => {
    for (const method of ["HEAD", "POST", "OPTIONS", "PUT", "PATCH", "DELETE", "get"]) {
      expect(isPreviewHostAllowed(PREVIEW_HOST, method, PREVIEW_PATH, ORIGIN), method).toBe(false);
    }
  });

  it("/api/v1/files/preview-token, /api/v1/files/preview/x, /api/v1/files/previewx, /health and /api/v1/me on the preview host are refused", () => {
    for (const url of [
      "/api/v1/files/preview-token",
      "/api/v1/files/preview/x",
      "/api/v1/files/preview/",
      "/api/v1/files/previewx",
      "/health",
      "/api/v1/me",
      "/",
      "/docs",
      // Unexpected spellings are simply not the preview path: never decoded, never normalised.
      "/api/v1/files/%70review",
      "/api/v1/./files/preview",
      "//api/v1/files/preview",
      "/API/v1/files/preview",
      "/api/v1/files/preview;x",
      "/api/v1/files/preview#x",
    ]) {
      expect(isPreviewHostAllowed(PREVIEW_HOST, "GET", url, ORIGIN), url).toBe(false);
    }
  });

  it("host comparison ignores case and requires the same port (default ports match)", () => {
    expect(isPreviewHostAllowed("Preview.Example.COM", "GET", "/health", ORIGIN)).toBe(false);
    expect(isPreviewHostAllowed("preview.example.com:443", "GET", "/health", ORIGIN)).toBe(false);
    expect(isPreviewHostAllowed("preview.example.com:443", "GET", PREVIEW_PATH, ORIGIN)).toBe(true);
    // Another port is another host: not the preview host, so its routes answer and the preview path does not.
    expect(isPreviewHostAllowed("preview.example.com:8443", "GET", "/health", ORIGIN)).toBe(true);
    expect(isPreviewHostAllowed("preview.example.com:8443", "GET", PREVIEW_PATH, ORIGIN)).toBe(false);
    // An origin with an explicit port.
    const local = "http://preview.localhost:4998";
    expect(isPreviewHostAllowed("preview.localhost:4998", "GET", "/api/v1/me", local)).toBe(false);
    expect(isPreviewHostAllowed("PREVIEW.localhost:4998", "GET", PREVIEW_PATH, local)).toBe(true);
    expect(isPreviewHostAllowed("preview.localhost", "GET", "/api/v1/me", local)).toBe(true);
  });

  it("the preview path on any other host is refused when an origin is set", () => {
    expect(isPreviewHostAllowed(APP_HOST, "GET", PREVIEW_PATH, ORIGIN)).toBe(false);
    expect(isPreviewHostAllowed(APP_HOST, "GET", `${PREVIEW_PATH}?t=x`, ORIGIN)).toBe(false);
    expect(isPreviewHostAllowed(APP_HOST, "POST", PREVIEW_PATH, ORIGIN)).toBe(false);
    // The app's other routes keep answering there, the token mint among them (only the preview host loses it).
    expect(isPreviewHostAllowed(APP_HOST, "POST", "/api/v1/files/preview-token", ORIGIN)).toBe(true);
    expect(isPreviewHostAllowed(APP_HOST, "GET", "/api/v1/me", ORIGIN)).toBe(true);
    expect(isPreviewHostAllowed(APP_HOST, "GET", "/health", ORIGIN)).toBe(true);
  });

  it("on another host a spelling the router still matches to the preview route is refused too", () => {
    // The router decodes `%70` and resolves `./`; the matched route pattern closes what the raw path cannot see.
    expect(isPreviewHostAllowed(APP_HOST, "GET", "/api/v1/files/%70review", ORIGIN, PREVIEW_PATH)).toBe(
      false,
    );
    expect(isPreviewHostAllowed(APP_HOST, "GET", "/api/v1/me", ORIGIN, "/api/v1/me")).toBe(true);
    expect(isPreviewHostAllowed(APP_HOST, "GET", "/nope", ORIGIN, undefined)).toBe(true);
    // Without an origin the route lives on the app's hosts (the default install).
    expect(isPreviewHostAllowed(APP_HOST, "GET", "/api/v1/files/%70review", null, PREVIEW_PATH)).toBe(true);
  });

  it("a request without a Host header (or with one that does not parse) is treated as not the preview host", () => {
    expect(isPreviewHostAllowed(undefined, "GET", "/health", ORIGIN)).toBe(true);
    expect(isPreviewHostAllowed("", "GET", "/health", ORIGIN)).toBe(true);
    expect(isPreviewHostAllowed(undefined, "GET", PREVIEW_PATH, ORIGIN)).toBe(false);
    for (const host of ["preview.example.com/x", "user@preview.example.com", "preview example.com", "[::1"]) {
      expect(isPreviewHostAllowed(host, "GET", "/health", ORIGIN), host).toBe(true);
      expect(isPreviewHostAllowed(host, "GET", PREVIEW_PATH, ORIGIN), host).toBe(false);
    }
  });
});
