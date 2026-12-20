import { expect, it } from "vitest";
import { readMeetingAudio } from "./meeting-audio";

function wav(seconds: number, rate = 16000, channels = 1) {
  const n = seconds * rate * 2 * channels,
    buf = Buffer.alloc(44 + n);
  buf.write("RIFF");
  buf.writeUInt32LE(n + 36, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(n, 40);
  return buf;
}
it("opens a 301-second PCM file as two bounded, individually measured WAV windows", async () => {
  const buf = wav(301);
  buf.writeInt16LE(1234, 44 + 300 * 32000 - 2);
  buf.writeInt16LE(-678, 44 + 300 * 32000);
  const blob = new Blob([buf], { type: "audio/wav" });
  Object.defineProperty(blob, "arrayBuffer", {
    value: () => {
      throw new Error("Unbounded read");
    },
  });
  const opened = await readMeetingAudio(blob);
  expect(opened).toMatchObject({ parts: 2, totalFrames: 4816000 });
  const a = Buffer.from(await opened.part(0));
  const b = Buffer.from(await opened.part(1));
  expect([a.length, b.length]).toEqual([9600044, 32044]);
  expect(a.readUInt32LE(4)).toBe(a.length - 8);
  expect(b.readUInt32LE(40)).toBe(b.length - 44);
  expect(a.readInt16LE(a.length - 2)).toBe(1234);
  expect(b.readInt16LE(44)).toBe(-678);
  await expect(opened.part(2)).rejects.toThrow();
  await expect(opened.part(1, AbortSignal.abort())).rejects.toThrow();
});
it("converts bounded stereo samples and validates the entire container before processing", async () => {
  const original = wav(1, 48000, 2);
  for (let i = 44; i < original.length; i += 4) {
    original.writeInt16LE(2000, i);
    original.writeInt16LE(1000, i + 2);
  }
  const file = await readMeetingAudio(new Blob([original]));
  const converted = Buffer.from(await file.part(0));
  expect(converted.length).toBe(32044);
  expect(converted.readUInt32LE(24)).toBe(16000);
  expect(converted.readUInt16LE(22)).toBe(1);
  expect(converted.readInt16LE(44)).toBe(1500);
  for (const pos of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const broken = wav(1);
    broken[pos] = broken[pos]! ^ 1;
    await expect(readMeetingAudio(new Blob([broken]))).rejects.toThrow();
  }
  await expect(readMeetingAudio(new Blob([wav(1).subarray(0, -1)]))).rejects.toThrow();
  await expect(readMeetingAudio(new Blob(["not audio"], { type: "audio/wav" }))).rejects.toThrow();
  const oversized = new Blob();
  Object.defineProperty(oversized, "size", { value: 230400045 });
  await expect(readMeetingAudio(oversized)).rejects.toThrow();
});
