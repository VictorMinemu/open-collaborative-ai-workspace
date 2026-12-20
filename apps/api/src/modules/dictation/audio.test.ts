import { describe, expect, it } from "vitest";
import { m4aBytes, mp3Bytes, oggOpusBytes, pngBytes, wavBytes, webmBytes } from "../../testing-dictation";
import { audioEssence, matchesAudio, measuredAudioMs } from "./audio";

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

describe("measuredAudioMs: the server's own measure of a clip (review CR-01)", () => {
  it("WAV: every byte after the data chunk's header at the header's sample rate, size and channels", () => {
    expect(measuredAudioMs("audio/wav", wavBytes({ seconds: 10 }))).toBe(10_000);
    // 8 kHz, 8-bit: 8 000 bytes a second, so the same bytes last twice as long as 16-bit 8 kHz would.
    expect(
      measuredAudioMs("audio/wav", wavBytes({ seconds: 400, sampleRate: 8_000, bitsPerSample: 8 })),
    ).toBe(400_000);
    // A data chunk that declares fewer bytes than follow it is measured by what follows.
    const lying = Buffer.from(wavBytes({ seconds: 4 }));
    lying.writeUInt32LE(32, 40);
    expect(measuredAudioMs("audio/wav", new Uint8Array(lying))).toBe(4_000);
  });

  it("WAV without a usable PCM header is not measurable (refused as unsupported)", () => {
    const noFmt = Buffer.from(wavBytes());
    noFmt.write("junk", 12, "ascii");
    expect(measuredAudioMs("audio/wav", new Uint8Array(noFmt))).toBeNull();
    const zeroRate = Buffer.from(wavBytes());
    zeroRate.writeUInt32LE(0, 24);
    expect(measuredAudioMs("audio/wav", new Uint8Array(zeroRate))).toBeNull();
    const mp3InWav = Buffer.from(wavBytes());
    mp3InWav.writeUInt16LE(0x55, 20);
    expect(measuredAudioMs("audio/wav", new Uint8Array(mp3InWav))).toBeNull();
    expect(measuredAudioMs("audio/wav", new Uint8Array(12))).toBeNull();
  });

  it("compressed types: the byte estimate at the type's ceiling", () => {
    expect(measuredAudioMs("audio/webm", new Uint8Array(600_000))).toBe(100_000);
    expect(measuredAudioMs("audio/ogg", new Uint8Array(6_000))).toBe(1_000);
    expect(measuredAudioMs("audio/mp4", new Uint8Array(16_000))).toBe(1_000);
  });
});

import { meetingFrames } from "./audio";

describe("meeting segments use a strict direct 16 kHz PCM frame count", () => {
  it("accepts complete mono samples at the boundary, not a claimed or rounded duration", () => {
    expect(meetingFrames(wavBytes({ seconds: 300 }))).toBe(4800000);
    expect(meetingFrames(wavBytes({ seconds: 1 / 16000 }))).toBe(1);
    for (const audio of [
      wavBytes({ seconds: 301 }),
      wavBytes({ seconds: 0 }),
      wavBytes({ seconds: 1, sampleRate: 8000 }),
      wavBytes({ seconds: 1, bitsPerSample: 8 }),
      wavBytes().slice(0, -1),
      wavBytes({ marker: "bad" }),
      webmBytes(),
    ])
      expect(meetingFrames(audio)).toBeNull();
  });
  it("refuses unsound RIFF sizes, extra channels, format changes and unsupported cut points", () => {
    for (const position of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
      const b = wavBytes();
      b[position] = b[position]! ^ 1;
      expect(meetingFrames(b)).toBeNull();
    }
  });
});
