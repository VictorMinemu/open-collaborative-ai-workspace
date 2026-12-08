import { describe, expect, it } from "vitest";
import {
  HrCalendar,
  HrCalendarCreate,
  HrCalendarPatch,
  HrHoliday,
  HrHolidayCreate,
  HrHolidayPaste,
  HrHolidayPasteResult,
  parseHolidayPaste,
} from "./calendar";

/**
 * 07.20 (D-30, PD-17): holiday calendars are entered by hand or pasted; nothing is fetched. The paste parser is pure and
 * bounded, and reports each bad line by its number so a manager can fix exactly that line.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

describe("parseHolidayPaste (D-30)", () => {
  it("reads ISO and DD/MM/YYYY lines, skips blanks and reports a bad date by its line", () => {
    expect(parseHolidayPaste("2027-01-01 New Year\n06/01/2027\tEpiphany\n\n2027-13-01 Bad")).toEqual({
      holidays: [
        { date: "2027-01-01", name: "New Year" },
        { date: "2027-01-06", name: "Epiphany" },
      ],
      errors: [{ line: 4, reason: "date" }],
    });
  });

  it("names a line without a name Holiday and accepts space, tab, ; and , separators", () => {
    expect(
      parseHolidayPaste(
        "2027-05-01\n2027-08-15;Assumption\n2027-10-12, National Day\n2027-12-25 \t Christmas Day",
      ),
    ).toEqual({
      holidays: [
        { date: "2027-05-01", name: "Holiday" },
        { date: "2027-08-15", name: "Assumption" },
        { date: "2027-10-12", name: "National Day" },
        { date: "2027-12-25", name: "Christmas Day" },
      ],
      errors: [],
    });
  });

  it("reads Windows line endings, trims names to 80 characters and refuses impossible dates", () => {
    const result = parseHolidayPaste(`2027-01-01 ${"x".repeat(100)}\r\n30/02/2027 Nope\r\n2027-02-30 Nope`);
    expect(result.holidays).toEqual([{ date: "2027-01-01", name: "x".repeat(80) }]);
    expect(result.errors).toEqual([
      { line: 2, reason: "date" },
      { line: 3, reason: "date" },
    ]);
  });

  it("refuses a repeated date on its second line and keeps the first", () => {
    expect(parseHolidayPaste("2027-01-01 New Year\n01/01/2027 Again")).toEqual({
      holidays: [{ date: "2027-01-01", name: "New Year" }],
      errors: [{ line: 2, reason: "duplicate" }],
    });
  });

  it("refuses more than 100 non-blank lines as a whole", () => {
    const lines = Array.from(
      { length: 101 },
      (_, i) => `${2027 + Math.floor(i / 28)}-01-${String((i % 28) + 1).padStart(2, "0")} Day`,
    );
    expect(parseHolidayPaste(lines.join("\n"))).toEqual({
      holidays: [],
      errors: [{ line: 101, reason: "too_many" }],
    });
    expect(parseHolidayPaste(lines.slice(0, 100).join("\n\n")).holidays).toHaveLength(100);
  });

  it("gives nothing for an empty paste", () => {
    expect(parseHolidayPaste("\n  \n")).toEqual({ holidays: [], errors: [] });
  });
});

describe("calendar DTOs", () => {
  it("bounds calendar names and holiday dates", () => {
    expect(HrCalendarCreate.parse({ name: " Spain " })).toEqual({ name: "Spain" });
    expect(() => HrCalendarCreate.parse({ name: "x".repeat(81) })).toThrow();
    expect(() => HrCalendarCreate.parse({ name: "Spain", extra: 1 })).toThrow();
    expect(() => HrCalendarPatch.parse({})).toThrow();
    expect(HrCalendarPatch.parse({ archived: true })).toEqual({ archived: true });
    expect(HrHolidayCreate.parse({ date: "2027-01-06", name: "Epiphany" })).toEqual({
      date: "2027-01-06",
      name: "Epiphany",
    });
    expect(() => HrHolidayCreate.parse({ date: "2027-02-30", name: "Nope" })).toThrow();
    expect(() => HrHolidayCreate.parse({ date: "2027-01-06", name: "x".repeat(81) })).toThrow();
  });

  it("bounds a paste to 10000 characters", () => {
    expect(HrHolidayPaste.parse({ text: "2027-01-01 New Year" })).toEqual({ text: "2027-01-01 New Year" });
    expect(() => HrHolidayPaste.parse({ text: "x".repeat(10_001) })).toThrow();
    expect(() => HrHolidayPaste.parse({ text: "   " })).toThrow();
  });

  it("round-trips a calendar, a holiday and a paste result", () => {
    const calendar = { id: uuid(1), name: "Spain", archivedAt: null, holidayCount: 12 };
    expect(HrCalendar.parse(calendar)).toEqual(calendar);
    const holiday = { id: uuid(2), calendarId: uuid(1), date: "2027-01-01", name: "New Year" };
    expect(HrHoliday.parse(holiday)).toEqual(holiday);
    const result = { added: 2, skipped: 1, errors: [{ line: 4, reason: "date" }] };
    expect(HrHolidayPasteResult.parse(result)).toEqual(result);
    expect(() => HrHolidayPasteResult.parse({ ...result, errors: [{ line: 0, reason: "date" }] })).toThrow();
  });
});
