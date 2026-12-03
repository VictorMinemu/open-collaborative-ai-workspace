import { describe, expect, it } from "vitest";
import { m4aBytes, mp3Bytes, oggOpusBytes, pngBytes, wavBytes, webmBytes } from "../../testing-dictation";
import { audioEssence, matchesAudio } from "./audio";

/** 07.13.1.1.5 (D-05): the content type allowlist before the body, the magic bytes after it. */

describe("audioEssence", () => {
  it("lowercases, drops parameters and keeps only the five accepted types", () => {
    expect(audioEssence("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(audioEssence("AUDIO/WAV")).toBe("audio/wav");
    expect(audioEssence(" audio/ogg ; codecs=opus")).toBe("audio/ogg");
    expect(audioEssence("audio/mp4")).toBe("audio/mp4");
    expect(audioEssence("audio/mpeg")).toBe("audio/mpeg");
    for (const bad of ["text/plain", "audio/flac", "video/webm", "", undefined])
      expect(audioEssence(bad)).toBeNull();
  });
});

describe("matchesAudio", () => {
  it("each recorder format matches its own type", async () => {
    expect(await matchesAudio("audio/webm", webmBytes("m"))).toBe(true);
    expect(await matchesAudio("audio/ogg", oggOpusBytes("m"))).toBe(true);
    expect(await matchesAudio("audio/mp4", m4aBytes("m"))).toBe(true);
    expect(await matchesAudio("audio/mpeg", mp3Bytes("m"))).toBe(true);
    expect(await matchesAudio("audio/wav", wavBytes({ marker: "m" }))).toBe(true);
  });

  it("mislabelled, non-audio and empty bodies do not", async () => {
    expect(await matchesAudio("audio/webm", wavBytes())).toBe(false);
    expect(await matchesAudio("audio/mp4", pngBytes())).toBe(false);
    expect(await matchesAudio("audio/wav", new Uint8Array())).toBe(false);
  });
});
