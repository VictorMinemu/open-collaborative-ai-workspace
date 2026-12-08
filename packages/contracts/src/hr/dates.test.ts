import { describe, expect, it } from "vitest";
import {
  addDays,
  addMonthsClamped,
  daysInMonth,
  isoWeekday,
  monthsBetween,
  periodDays,
  periodOf,
  weekDays,
  weekStart,
} from "./dates";

describe("HR dates", () => {
  it("knows the days of each month, leap years included", () => {
    expect(daysInMonth("2027-02")).toBe(28);
    expect(daysInMonth("2028-02")).toBe(29);
    expect(daysInMonth("2100-02")).toBe(28);
    expect(daysInMonth("2000-02")).toBe(29);
    expect(daysInMonth("2026-01")).toBe(31);
    expect(daysInMonth("2026-04")).toBe(30);
  });

  it("adds months from the anchor and clamps to the month's last day", () => {
    expect(addMonthsClamped("2026-08-31", 6)).toBe("2027-02-28");
    expect(addMonthsClamped("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonthsClamped("2027-01-31", 13)).toBe("2028-02-29");
    expect(addMonthsClamped("2026-06-15", 6)).toBe("2026-12-15");
    expect(addMonthsClamped("2026-12-15", 0)).toBe("2026-12-15");
    expect(addMonthsClamped("2026-03-31", -1)).toBe("2026-02-28");
  });

  it("lists every date of a period and finds a date's period", () => {
    const days = periodDays("2026-12");
    expect(days).toHaveLength(31);
    expect(days[0]).toBe("2026-12-01");
    expect(days[30]).toBe("2026-12-31");
    expect(periodDays("2028-02")).toHaveLength(29);
    expect(periodOf("2026-12-24")).toBe("2026-12");
  });

  it("adds days across month and year ends and counts whole months", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(monthsBetween("2026-01-31", "2026-04-01")).toBe(3);
    expect(monthsBetween("2026-06-15", "2026-01-01")).toBe(-5);
  });

  it("throws on invalid dates and periods", () => {
    expect(() => periodOf("2026-02-30")).toThrow(RangeError);
    expect(() => periodOf("2026-2-01")).toThrow(RangeError);
    expect(() => addMonthsClamped("2026-13-01", 1)).toThrow(RangeError);
    expect(() => daysInMonth("2026-13")).toThrow(RangeError);
    expect(() => periodDays("26-12")).toThrow(RangeError);
    expect(() => addDays("2027-02-29", 1)).toThrow(RangeError);
  });

  it("knows the ISO weekday without a Date (07.20, D-23)", () => {
    expect(isoWeekday("2026-12-07")).toBe(1);
    expect(isoWeekday("2027-03-28")).toBe(7);
    expect(isoWeekday("2024-02-29")).toBe(4);
    expect(isoWeekday("2000-01-01")).toBe(6);
    expect(isoWeekday("1970-01-01")).toBe(4);
    expect(weekStart("2026-12-10")).toBe("2026-12-07");
    expect(weekStart("2026-12-07")).toBe("2026-12-07");
    expect(weekStart("2027-01-03")).toBe("2026-12-28");
    expect(weekDays("2026-12-07")).toEqual([
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
      "2026-12-13",
    ]);
    expect(() => isoWeekday("2026-02-30")).toThrow(RangeError);
  });
});
