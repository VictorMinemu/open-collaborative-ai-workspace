/** Synthetic, deterministic 16-bit mono PCM only. No local audio devices or recordings. */
export function fixtureAudio(
  seconds: number,
  kind: "tone" | "silence" | "retry" | "bad-size" | "wrong-type" | "stereo" | "truncated" = "tone",
) {
  if (!Number.isSafeInteger(seconds * 16000) || seconds <= 0 || seconds > 7200)
    throw new RangeError("Invalid fixture duration");
  const bytes = seconds * 32000;
  const audio = Buffer.alloc(44 + bytes);
  audio.write(kind === "wrong-type" ? "OggS" : "RIFF", 0);
  audio.writeUInt32LE(36 + bytes, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(kind === "stereo" ? 2 : 1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(kind === "bad-size" ? 1 : bytes, 40);
  if (kind !== "silence") {
    const wave = Buffer.alloc(64);
    for (let i = 0; i < 32; i++) wave.writeInt16LE(Math.round(1024 * Math.sin((Math.PI * i) / 16)), i * 2);
    audio.fill(wave, 44);
    const segment = 300 * 32000;
    for (let offset = 44; offset + 20 <= audio.length; offset += segment) {
      const fail = kind === "retry" && offset + segment >= audio.length;
      audio.write(fail ? "FAKE:MEETING_RETRY" : "FAKE:MEETING", offset);
    }
  }
  return kind === "truncated" ? audio.subarray(0, -1) : audio;
}
