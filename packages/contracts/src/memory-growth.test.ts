import { describe, expect, it } from "vitest";
import { MEMORY_LIMITS, memoryRootUsage } from "./memory";

describe("main memory budget", () => {
  it.each([
    [7167, "normal"],
    [7168, "near"],
    [8191, "near"],
    [8192, "full"],
    [8193, "overflow"],
  ] as const)("does not normalize or count code units at %i bytes", (bytes, status) => {
    const content = `é🧭e\u0301${"a".repeat(bytes - 9)}`;
    expect(memoryRootUsage("MeMoRy.md", content)).toEqual({
      bytes,
      remaining: Math.max(0, 8192 - bytes),
      status,
    });
    expect(memoryRootUsage("MEMORY.md", bytes)).toEqual(memoryRootUsage("memory.md", content));
  });
  it("leaves nested files and profiles alone", () => {
    expect(memoryRootUsage("topics/MEMORY.md", "x")).toBeNull();
    expect(memoryRootUsage("PROFILE.md", "x")).toBeNull();
    expect(MEMORY_LIMITS).toMatchObject({ fileBytes: 262144, profileBytes: 4096, turnFileBytes: 8192 });
  });
});
