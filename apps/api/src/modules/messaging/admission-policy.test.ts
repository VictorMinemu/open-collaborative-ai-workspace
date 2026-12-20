import { expect, it } from "vitest";
import { serviceWindow } from "./admission-policy";

it("uses the same wall time in both folds, never invents a skipped minute, and handles overnight", () => {
  const zone = "America/New_York";
  const check = (iso: string, start = "01:00", end = "02:00", day = 0) =>
    serviceWindow({ zone, windows: [{ day, start, end }] }, new Date(iso));
  expect(check("2026-11-01T05:30:00Z").open).toBe(true);
  expect(check("2026-11-01T06:30:00Z").open).toBe(true);
  expect(check("2026-11-01T07:00:00Z").open).toBe(false);
  expect(check("2026-03-08T07:00:00Z", "02:00", "03:00").open).toBe(false);
  expect(check("2026-03-08T06:00:00Z", "22:00", "01:30", 6)).toMatchObject({ open: true, day: "2026-03-08" });
  expect(check("2026-03-08T06:30:00Z", "22:00", "01:30", 6).open).toBe(false);
});
