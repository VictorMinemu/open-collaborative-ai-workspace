import type { HrMyTimeDay } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  clockKindLabel,
  correctionErrorText,
  correctionLines,
  dateTimeShort,
  dayShort,
  dayTags,
  sourceLabel,
  tagLabel,
  timeIn,
  viaText,
  weekRangeLabel,
} from "./hr-time-format";

/** 07.20-11 (D-21, D-33, PD-25): the words of My time, the day sheet and the correction dialog. */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("hr-time-format", () => {
  it("names taps, sources and tags in plain words", () => {
    expect(clockKindLabel("clock_in")).toBe("In");
    expect(clockKindLabel("break_start")).toBe("Break start");
    expect(clockKindLabel("break_end")).toBe("Break end");
    expect(clockKindLabel("clock_out")).toBe("Out");
    expect(sourceLabel("sidebar")).toBe("Sidebar");
    expect(sourceLabel("panel")).toBe("Panel");
    expect(sourceLabel("agent")).toBe("HR agent");
    expect(sourceLabel("correction")).toBe("Correction");
    expect(tagLabel("missing_out")).toBe("Missing out");
    expect(tagLabel("open")).toBe("Open");
    expect(tagLabel("corrected")).toBe("Corrected");
    expect(tagLabel("requested")).toBe("Fix requested");
  });

  it("writes calendar days without a zone or a locale", () => {
    expect(dayShort("2026-11-30")).toBe("Mon 30 Nov");
    expect(dayShort("2026-12-06")).toBe("Sun 6 Dec");
    expect(weekRangeLabel("2026-11-30")).toBe("30 Nov – 6 Dec 2026");
    expect(weekRangeLabel("2026-12-28")).toBe("28 Dec 2026 – 3 Jan 2027");
  });

  it("shows instants in the person's zone", () => {
    expect(timeIn("2026-12-01T08:15:00.000Z", "Europe/Madrid")).toBe("09:15");
    expect(timeIn("2026-12-01T14:15:00.000Z", "America/Bogota")).toBe("09:15");
    expect(dateTimeShort("2026-12-01T08:15:00.000Z", "Europe/Madrid")).toBe("1 Dec 09:15");
  });

  it("says how a correction came in", () => {
    expect(viaText("panel")).toBe("from the panel");
    expect(viaText("agent")).toBe("via the HR agent");
    expect(viaText("job")).toBe("by the daily check");
  });

  it("writes a change as before → after, with the API's words", () => {
    const before = {
      events: [
        { id: ID(1), kind: "clock_in" as const, time: "09:20", nextDay: false },
        { id: ID(2), kind: "break_start" as const, time: "13:00", nextDay: false },
      ],
    };
    expect(
      correctionLines({
        before,
        change: {
          add: [
            { kind: "clock_in", time: "08:55", nextDay: false },
            { kind: "clock_out", time: "01:10", nextDay: true },
          ],
          voidIds: [ID(1), ID(2)],
        },
      }),
    ).toEqual(["In: 09:20 → 08:55", "Break start: 13:00 → removed", "Out: none → 01:10 (next day)"]);
    expect(correctionLines({ before, change: { add: [], voidIds: [ID(9)] } })).toEqual(["An event: removed"]);
  });

  it("explains the API's refusals in words", () => {
    expect(correctionErrorText("future_time", "x")).toBe(
      "One of the times is still in the future. Use a time that has passed.",
    );
    expect(correctionErrorText("correction_invalid", "x")).toMatch(/order/);
    expect(correctionErrorText("not_on_day", "x")).toMatch(/changed meanwhile/);
    expect(correctionErrorText("something_else", "The server said no")).toBe("The server said no");
  });

  it("tags a day from the server's facts only", () => {
    const day = (d: Partial<HrMyTimeDay>): HrMyTimeDay => ({
      date: "2026-11-30",
      workedMinutes: 0,
      closed: false,
      open: false,
      scheduled: true,
      expectedMinutes: 480,
      ...d,
    });
    const ctx = {
      today: "2026-12-04",
      unclosed: ["2026-11-30"],
      corrected: new Set(["2026-12-01"]),
      requested: new Set(["2026-12-02"]),
    };
    expect(dayTags(day({ open: true, workedMinutes: 180 }), ctx)).toEqual(["missing_out"]);
    expect(dayTags(day({ date: "2026-12-04", open: true }), ctx)).toEqual(["open"]);
    expect(dayTags(day({ date: "2026-12-01", closed: true }), ctx)).toEqual(["corrected"]);
    expect(dayTags(day({ date: "2026-12-02", closed: true }), ctx)).toEqual(["requested"]);
    expect(dayTags(day({ date: "2026-12-03", closed: true }), ctx)).toEqual([]);
  });
});
