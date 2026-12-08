import { describe, expect, it } from "vitest";
import { nextHrRunAt, periodOfRun } from "./schedule";

/**
 * 07.19-12 (HRC-06; D-08, D-28): the organization's monthly calc instant in its own time zone. Same cron-parser and DST
 * semantics as automations (a time inside a spring-forward gap runs one hour later; an overlap runs at its first
 * occurrence), pinned here against the installed cron-parser.
 */

const MADRID = { calcDay: 24, calcTime: "09:00", timeZone: "Europe/Madrid" };
const at = (iso: string) => new Date(iso);

describe("nextHrRunAt", () => {
  it("is the next 24th at 09:00 Madrid time (08:00Z in winter)", () => {
    expect(nextHrRunAt(MADRID, at("2026-12-01T00:00:00Z")).toISOString()).toBe("2026-12-24T08:00:00.000Z");
  });

  it("is strictly after `after`: from the instant itself it is the following month's", () => {
    expect(nextHrRunAt(MADRID, at("2026-12-24T08:00:00Z")).toISOString()).toBe("2027-01-24T08:00:00.000Z");
  });

  it("from just past the instant (a late tick) it is the following month's", () => {
    expect(nextHrRunAt(MADRID, at("2026-12-24T08:00:30Z")).toISOString()).toBe("2027-01-24T08:00:00.000Z");
  });

  it("is 07:00Z in summer (CEST)", () => {
    expect(nextHrRunAt(MADRID, at("2027-06-01T00:00:00Z")).toISOString()).toBe("2027-06-24T07:00:00.000Z");
  });

  it("in UTC at 23:30 is 23:30Z", () => {
    const utc = { calcDay: 24, calcTime: "23:30", timeZone: "UTC" };
    expect(nextHrRunAt(utc, at("2026-12-01T00:00:00Z")).toISOString()).toBe("2026-12-24T23:30:00.000Z");
  });

  it("another time zone: the 10th at 09:00 Mexico City (UTC-6) is 15:00Z", () => {
    const mx = { calcDay: 10, calcTime: "09:00", timeZone: "America/Mexico_City" };
    expect(nextHrRunAt(mx, at("2026-12-01T00:00:00Z")).toISOString()).toBe("2026-12-10T15:00:00.000Z");
  });

  it("a calc time inside a DST gap runs one hour later (02:30 on 2027-03-28 Madrid → 03:30 CEST)", () => {
    const gap = { calcDay: 28, calcTime: "02:30", timeZone: "Europe/Madrid" };
    expect(nextHrRunAt(gap, at("2027-03-01T00:00:00Z")).toISOString()).toBe("2027-03-28T01:30:00.000Z");
  });

  it("a calc time inside a DST overlap runs once, at its first occurrence (02:30 on 2029-10-28 Madrid, CEST)", () => {
    const overlap = { calcDay: 28, calcTime: "02:30", timeZone: "Europe/Madrid" };
    const first = nextHrRunAt(overlap, at("2029-10-01T00:00:00Z"));
    expect(first.toISOString()).toBe("2029-10-28T00:30:00.000Z");
    expect(nextHrRunAt(overlap, first).toISOString()).toBe("2029-11-28T01:30:00.000Z");
  });
});

describe("periodOfRun", () => {
  it("is the local month of the instant", () => {
    expect(periodOfRun(MADRID, at("2026-12-24T08:00:00Z"))).toBe("2026-12");
  });

  it("follows the organization's zone, not UTC", () => {
    // 2026-12-31T23:30Z is already 2027-01-01 00:30 in Madrid.
    expect(periodOfRun(MADRID, at("2026-12-31T23:30:00Z"))).toBe("2027-01");
    expect(periodOfRun({ ...MADRID, timeZone: "UTC" }, at("2026-12-31T23:30:00Z"))).toBe("2026-12");
  });
});
