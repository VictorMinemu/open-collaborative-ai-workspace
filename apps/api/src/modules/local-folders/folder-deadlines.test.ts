import { FOLDER_LIMITS as L } from "@ocw/contracts";
import { expect, it } from "vitest";
import { folderServiceDeadline } from "./deadlines";

it("issues staging and execution leases inside the independent daemon limits despite clock skew", () => {
  const start = Date.UTC(2026, 11, 14);
  for (const [phase, duration] of [
    ["stage", L.claimMs],
    ["execution", L.executionMs],
  ] as const) {
    const deadline = folderServiceDeadline(start, phase);
    expect(deadline).toBeLessThan(start + duration);
    for (const offset of [-2000, -351, 0, 33, 2000]) {
      const apparent = deadline - (start + offset);
      expect(apparent).toBeGreaterThan(L.renewMs);
      expect(apparent).toBeLessThanOrEqual(duration);
    }
    // Reading the same grant again cannot add time. A renewal is anchored
    // only to the confirmed last contact.
    expect(folderServiceDeadline(start, phase)).toBe(deadline);
    expect(folderServiceDeadline(start + L.renewMs, phase) - deadline).toBe(L.renewMs);
    expect(Number.isNaN(folderServiceDeadline(Number.NaN, phase))).toBe(true);
  }
});
