import { describe, expect, it } from "vitest";
import {
  deriveApiUrl,
  isAllowedNavigation,
  isAllowedPreviewFrame,
  isLocalHost,
  isSafeExternalUrl,
  normalizeServerUrl,
  PREVIEW_FRAME_PATH,
  redactRemote,
  UrlError,
} from "./urls";

describe("normalizeServerUrl", () => {
  it("adds http:// to bare local hosts and strips paths", () => {
    expect(normalizeServerUrl("localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeServerUrl(" http://192.168.1.20:3000/chat?x=1 ")).toBe("http://192.168.1.20:3000");
    expect(normalizeServerUrl("https://ocw.example.com/")).toBe("https://ocw.example.com");
  });

  it("requires https for public hosts", () => {
    expect(() => normalizeServerUrl("http://ocw.example.com")).toThrow(UrlError);
  });

  it("rejects other schemes, credentials and garbage", () => {
    expect(() => normalizeServerUrl("file:///etc/passwd")).toThrow(UrlError);
    expect(() => normalizeServerUrl("javascript:alert(1)")).toThrow(UrlError);
    expect(() => normalizeServerUrl("https://user:pw@ocw.example.com")).toThrow(UrlError);
    expect(() => normalizeServerUrl("")).toThrow(UrlError);
    expect(() => normalizeServerUrl("http://")).toThrow(UrlError);
  });
});

describe("isLocalHost", () => {
  it("recognises loopback, private ranges and .local", () => {
    for (const h of [
      "localhost",
      "127.0.0.1",
      "10.0.0.5",
      "172.20.1.1",
      "192.168.0.2",
      "mac.local",
      "[::1]",
    ]) {
      expect(isLocalHost(h)).toBe(true);
    }
    for (const h of ["example.com", "172.32.0.1", "8.8.8.8"]) expect(isLocalHost(h)).toBe(false);
  });
});

describe("deriveApiUrl", () => {
  it("maps the Stage A web port 3000 to API port 4000", () => {
    expect(deriveApiUrl("http://localhost:3000")).toBe("http://localhost:4000");
  });
  it("keeps the same origin otherwise (reverse proxy)", () => {
    expect(deriveApiUrl("https://ocw.example.com")).toBe("https://ocw.example.com");
  });
});

describe("isAllowedNavigation", () => {
  const origin = "http://localhost:3000";
  it("allows same-origin navigation", () => {
    expect(isAllowedNavigation("http://localhost:3000/chat/abc", origin)).toBe(true);
  });
  it("blocks other origins, ports, schemes and invalid URLs", () => {
    expect(isAllowedNavigation("http://localhost:4000/docs", origin)).toBe(false);
    expect(isAllowedNavigation("https://localhost:3000/", origin)).toBe(false);
    expect(isAllowedNavigation("https://evil.example.com/", origin)).toBe(false);
    expect(isAllowedNavigation("file:///etc/passwd", origin)).toBe(false);
    expect(isAllowedNavigation("javascript:alert(1)", origin)).toBe(false);
    expect(isAllowedNavigation("not a url", origin)).toBe(false);
  });
});

describe("isSafeExternalUrl", () => {
  it("allows only http(s) without credentials", () => {
    expect(isSafeExternalUrl("https://github.com/x")).toBe(true);
    expect(isSafeExternalUrl("http://example.com")).toBe(true);
    expect(isSafeExternalUrl("file:///Applications/Calculator.app")).toBe(false);
    expect(isSafeExternalUrl("smb://server/share")).toBe(false);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("https://a:b@example.com")).toBe(false);
  });
});

describe("redactRemote", () => {
  it("strips credentials from https remotes and leaves ssh remotes alone", () => {
    expect(redactRemote("https://user:ghp_secret@github.com/o/r.git")).toBe("https://github.com/o/r.git");
    expect(redactRemote("git@github.com:o/r.git")).toBe("git@github.com:o/r.git");
    expect(redactRemote(null)).toBeNull();
  });
});

describe("isAllowedPreviewFrame (07.25 D-34): the one subframe exception", () => {
  const origins = {
    webOrigin: "http://localhost:3000",
    apiOrigin: "http://localhost:4000",
    previewOrigin: null,
  };

  it("is the exact preview route", () => {
    expect(PREVIEW_FRAME_PATH).toBe("/api/v1/files/preview");
  });

  it("an API preview URL is allowed", () => {
    expect(isAllowedPreviewFrame("http://localhost:4000/api/v1/files/preview?t=fpv1.x.y", origins)).toBe(
      true,
    );
    expect(isAllowedPreviewFrame("http://localhost:4000/api/v1/files/preview", origins)).toBe(true);
  });

  it("an API URL outside the preview path is refused", () => {
    for (const path of [
      "/api/v1/me",
      "/api/v1/files/preview-token",
      "/api/v1/files/preview/x",
      "/api/v1/files/previewx",
      "/api/v1/files/preview/",
      "/API/v1/files/preview",
      "/health",
      "/",
    ]) {
      expect(isAllowedPreviewFrame(`http://localhost:4000${path}?t=fpv1.x.y`, origins)).toBe(false);
    }
  });

  it("a foreign origin with the preview path is refused", () => {
    for (const url of [
      "https://evil.example/api/v1/files/preview?t=fpv1.x.y",
      "http://localhost:4001/api/v1/files/preview",
      "https://localhost:4000/api/v1/files/preview",
      "http://127.0.0.1:4000/api/v1/files/preview",
    ]) {
      expect(isAllowedPreviewFrame(url, origins)).toBe(false);
    }
  });

  it("the preview origin is allowed only when configured", () => {
    const url = "https://preview.example.com/api/v1/files/preview?t=fpv1.x.y";
    expect(isAllowedPreviewFrame(url, origins)).toBe(false);
    expect(isAllowedPreviewFrame(url, { ...origins, previewOrigin: "https://preview.example.com" })).toBe(
      true,
    );
    // A configured origin is compared by origin, whatever trailing slash it was written with.
    expect(isAllowedPreviewFrame(url, { ...origins, previewOrigin: "https://preview.example.com/" })).toBe(
      true,
    );
  });

  it("credentials, non-http schemes and unparsable URLs are refused", () => {
    for (const url of [
      "http://u:p@localhost:4000/api/v1/files/preview",
      "http://u@localhost:4000/api/v1/files/preview",
      "file:///api/v1/files/preview",
      "javascript:alert(1)",
      "about:blank",
      "about:srcdoc",
      "data:text/html,<p>x</p>",
      "blob:http://localhost:4000/0b6f2a4e-6a1d-4c7e-9a2b-3f1e5d7c9a10",
      "",
      "not a url",
    ]) {
      expect(isAllowedPreviewFrame(url, origins)).toBe(false);
    }
  });

  it("the web origin with the preview path is allowed (single-domain installs behind Caddy)", () => {
    expect(isAllowedPreviewFrame("http://localhost:3000/api/v1/files/preview?t=fpv1.x.y", origins)).toBe(
      true,
    );
    const single = {
      webOrigin: "https://ocw.example.com",
      apiOrigin: "https://ocw.example.com",
      previewOrigin: null,
    };
    expect(isAllowedPreviewFrame("https://ocw.example.com/api/v1/files/preview?t=fpv1.x.y", single)).toBe(
      true,
    );
  });

  it("allows nothing when no origin is configured, and ignores an unparsable one", () => {
    const none = { webOrigin: null, apiOrigin: null, previewOrigin: null };
    expect(isAllowedPreviewFrame("http://localhost:4000/api/v1/files/preview", none)).toBe(false);
    const broken = { webOrigin: "not a url", apiOrigin: "http://localhost:4000", previewOrigin: "" };
    expect(isAllowedPreviewFrame("http://localhost:4000/api/v1/files/preview", broken)).toBe(true);
    expect(isAllowedPreviewFrame("http://localhost:3000/api/v1/files/preview", broken)).toBe(false);
  });
});

import { isAllowedMiniAppFrame } from "./urls";

it("admits only the exact verified ABI URL and a fresh member selector", () => {
  const viewer = "https://viewer.test",
    path = "/api/v1/mini-apps/viewer/abi-1",
    fragment = "#member.3c10e044-92c3-4842-8161-87ef4efebc3c";
  expect(isAllowedMiniAppFrame(viewer + path + fragment, viewer)).toBe(true);
  expect(isAllowedMiniAppFrame(viewer + path + fragment, null)).toBe(false);
  for (const value of [
    viewer + path,
    viewer + path + "?" + fragment,
    viewer + path + "?q=1" + fragment,
    viewer + "/a/.." + path + fragment,
    viewer + path + fragment.replace("member", "public"),
    viewer + path + fragment + "x",
    "https://forms.test" + path + fragment,
    "https://x@viewer.test" + path + fragment,
    viewer + "/api/v1/files/preview" + fragment,
  ]) {
    expect(isAllowedMiniAppFrame(value, viewer), value).toBe(false);
  }
});
