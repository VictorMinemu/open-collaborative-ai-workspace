import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { computeMonth, HR_ENGINE_VERSION, HrEngineInput } from "./engine";

/**
 * Phase 07.20 (PD-02, research Pitfall 7, T-07.20-07-01): a stored 07.19 snapshot recomputes byte for byte. The
 * snapshot (fictional ids and amounts) covers monthly with a raise and a gated step, monthly deduct with manual missed
 * days, daily with manual days and paid absences across a rate change, hourly, per unit with km, an invoice external,
 * a person without terms, a corrected terms row, adjustments, and a via-intermediary route with FX, commission and a
 * route issue. `output-0719.json` was produced by the 07.19 engine before any 07.20 engine change; the files are
 * Biome-formatted, so the comparison is on the compact serialization (same keys, same order, same values).
 */

const read = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

describe("computeMonth: golden 07.19 month", () => {
  it("parses the stored 07.19 snapshot and recomputes the stored output byte for byte", () => {
    const input = HrEngineInput.parse(read("snapshot-0719.json"));
    expect(input.engineVersion).toBe(HR_ENGINE_VERSION);
    expect(JSON.stringify(computeMonth(input))).toBe(JSON.stringify(read("output-0719.json")));
  });

  it("carries no 07.20 time field, so the 07.19 code paths are the ones under test", () => {
    const input = read("snapshot-0719.json") as Record<string, unknown>;
    for (const key of ["timeCutoff", "timeFrom", "timeRules", "calendars"])
      expect(input).not.toHaveProperty(key);
    const people = input.people as Record<string, unknown>[];
    for (const person of people) {
      for (const key of ["time", "absenceDays", "calendarId"]) expect(person).not.toHaveProperty(key);
    }
  });
});
