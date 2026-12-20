import { expect, it } from "vitest";
import { fixtureAudio } from "./chmu-meetings";

it("creates deterministic PCM windows with sample-exact durations in memory", () => {
  const audio = fixtureAudio(301);
  expect(audio.length).toBe(301 * 32000 + 44);
  const boundary = 44 + 300 * 32000;
  expect(audio.subarray(boundary, boundary + 12).toString()).toBe("FAKE:MEETING");
  const retry = fixtureAudio(301, "retry");
  expect(retry.subarray(44, 62).toString()).not.toContain("RETRY");
  expect(retry.subarray(boundary, boundary + 18).toString()).toBe("FAKE:MEETING_RETRY");
  expect(audio.readUInt32LE(4)).toBe(audio.length - 8);
  expect(audio.readUInt32LE(40)).toBe(301 * 32000);
  expect(audio.readUInt32LE(24)).toBe(16000);
  expect(audio.readUInt16LE(22)).toBe(1);
  expect(audio.readUInt16LE(34)).toBe(16);
  expect(audio.subarray(44, 1024).equals(fixtureAudio(1).subarray(44, 1024))).toBe(true);
  expect(
    fixtureAudio(1, "silence")
      .subarray(44)
      .every((value) => value === 0),
  ).toBe(true);
  for (const issue of ["wrong-type", "bad-size", "truncated", "stereo", "retry"] as const)
    expect(fixtureAudio(1, issue).equals(fixtureAudio(1))).toBe(false);
  expect(() => fixtureAudio(7201)).toThrow();
});
