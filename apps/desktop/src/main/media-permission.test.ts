import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { isAllowedNavigation } from "../shared/urls";
import { mediaCheckAllowed, mediaRequestDecision, microphoneAccess } from "./media-permission";

/**
 * 07.13.1.1.5 (D-07, T-07.13.1.1.5-02-05): the desktop app grants the `media` permission only for audio and only to the
 * workspace's web origin, so dictation works; video, screen capture and every other origin stay denied. macOS is asked
 * for the microphone the first time, and the app declares why it wants it.
 */

const WEB = "https://ocw.example.com";
const isWebOrigin = (url: string | undefined) => !!url && isAllowedNavigation(url, WEB);

describe("mediaRequestDecision", () => {
  const request = (over: {
    permission?: string;
    mediaTypes?: Array<"video" | "audio">;
    requestingUrl?: string;
  }) =>
    mediaRequestDecision({
      permission: "media",
      mediaTypes: ["audio"],
      requestingUrl: `${WEB}/work-zone/s-1`,
      isWebOrigin,
      ...over,
    });

  it("allows an audio-only request from the workspace", () => {
    expect(request({})).toBe("allow-audio");
  });

  it("denies video, audio with video, empty or missing media types", () => {
    expect(request({ mediaTypes: ["video"] })).toBe("deny");
    expect(request({ mediaTypes: ["audio", "video"] })).toBe("deny");
    expect(request({ mediaTypes: [] })).toBe("deny");
    expect(request({ mediaTypes: undefined })).toBe("deny");
  });

  it("denies audio from another origin, a look-alike host or a non-http scheme", () => {
    expect(request({ requestingUrl: "https://evil.example.com/" })).toBe("deny");
    expect(request({ requestingUrl: "https://ocw.example.com.evil.test/" })).toBe("deny");
    expect(request({ requestingUrl: "http://ocw.example.com/" })).toBe("deny");
    expect(request({ requestingUrl: "file:///etc/passwd" })).toBe("deny");
    expect(request({ requestingUrl: "" })).toBe("deny");
  });

  it("leaves every other permission to the existing allow list", () => {
    expect(request({ permission: "notifications" })).toBe("not-media");
    expect(request({ permission: "display-capture" })).toBe("not-media");
  });
});

describe("mediaCheckAllowed", () => {
  const check = (over: {
    permission?: string;
    mediaType?: "video" | "audio" | "unknown";
    requestingOrigin?: string;
  }) =>
    mediaCheckAllowed({
      permission: "media",
      mediaType: "audio",
      requestingOrigin: WEB,
      isWebOrigin,
      ...over,
    });

  it("allows an audio check from the workspace", () => {
    expect(check({})).toBe(true);
  });

  it("refuses video, unknown, another origin and an empty origin", () => {
    expect(check({ mediaType: "video" })).toBe(false);
    expect(check({ mediaType: "unknown" })).toBe(false);
    expect(check({ mediaType: undefined })).toBe(false);
    expect(check({ requestingOrigin: "https://evil.example.com" })).toBe(false);
    expect(check({ requestingOrigin: "" })).toBe(false);
  });

  it("answers null for every other permission", () => {
    expect(check({ permission: "notifications" })).toBeNull();
    expect(check({ permission: "fullscreen" })).toBeNull();
  });
});

describe("microphoneAccess", () => {
  it("on macOS, granted needs no prompt", async () => {
    const ask = vi.fn(async () => false);
    await expect(microphoneAccess({ platform: "darwin", status: "granted", ask })).resolves.toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it("on macOS, not-determined asks the system once and follows its answer", async () => {
    const yes = vi.fn(async () => true);
    await expect(microphoneAccess({ platform: "darwin", status: "not-determined", ask: yes })).resolves.toBe(
      true,
    );
    expect(yes).toHaveBeenCalledTimes(1);
    const no = vi.fn(async () => false);
    await expect(microphoneAccess({ platform: "darwin", status: "not-determined", ask: no })).resolves.toBe(
      false,
    );
  });

  it("on macOS, denied, restricted and unknown refuse without asking", async () => {
    for (const status of ["denied", "restricted", "unknown"] as const) {
      const ask = vi.fn(async () => true);
      await expect(microphoneAccess({ platform: "darwin", status, ask })).resolves.toBe(false);
      expect(ask).not.toHaveBeenCalled();
    }
  });

  it("on other platforms, allows without asking (the OS has no per-app prompt here)", async () => {
    for (const platform of ["win32", "linux"] as const) {
      const ask = vi.fn(async () => false);
      await expect(microphoneAccess({ platform, status: "granted", ask })).resolves.toBe(true);
      expect(ask).not.toHaveBeenCalled();
    }
  });
});

describe("electron-builder.yml", () => {
  it("declares why the app uses the microphone (NSMicrophoneUsageDescription)", () => {
    const builder = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "electron-builder.yml"),
      "utf8",
    );
    expect(builder).toMatch(
      /^mac:\n(?: {2}.*\n|\s*\n)*? {2}extendInfo:\n {4}NSMicrophoneUsageDescription: "[^"]+"$/m,
    );
  });
});
