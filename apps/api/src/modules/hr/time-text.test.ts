import { describe, expect, it } from "vitest";
import {
  CORRECTION_CONFIRM_SUMMARY,
  CORRECTION_REVIEW_SUMMARY,
  CORRECTION_WAITING_TEXT,
  correctionLines,
  dayLabel,
  requestedByText,
  TIME_NOTICE_TEXTS,
  timeCorrectedText,
} from "./time-text";

/**
 * 07.20-06 (D-21, PD-21, PD-24, PD-27): the fixed words of time corrections. Every sentence is pinned; none carries a
 * time, a reason or an amount, and only the person's own DM sentence names the day.
 */

const ID_IN = "6a1b0c4e-1d2f-4a3b-8c4d-5e6f7a8b9c0d";
const ID_OUT = "7b2c1d5f-2e3a-4b4c-9d5e-6f7a8b9c0d1e";

describe("dayLabel", () => {
  it("names the weekday, the day and the month", () => {
    expect(dayLabel("2026-03-03")).toBe("Tue 3 Mar");
    expect(dayLabel("2026-12-07")).toBe("Mon 7 Dec");
    expect(dayLabel("2027-02-28")).toBe("Sun 28 Feb");
  });
});

describe("the fixed sentences (PD-21, PD-27)", () => {
  it("the person's DM after a manager's correction names only the day", () => {
    expect(timeCorrectedText("2026-03-03")).toBe(
      "An HR manager corrected your clock for Tue 3 Mar. You can see what changed in HR → My time.",
    );
  });

  it("the pointer in a managers' conversation someone else reads", () => {
    expect(CORRECTION_WAITING_TEXT).toBe("A time correction is waiting for an HR manager in HR → Time.");
  });

  it("the card summaries", () => {
    expect(CORRECTION_CONFIRM_SUMMARY).toBe("Confirm this change to your clock, or open it in HR → My time.");
    expect(CORRECTION_REVIEW_SUMMARY).toBe(
      "Approve or reject this time correction, or open it in HR → Time.",
    );
  });

  it("no sentence carries a time, a reason, an amount or a date other than the person's own day", () => {
    const all = [...TIME_NOTICE_TEXTS, timeCorrectedText("2026-03-03").replace("Tue 3 Mar", "")];
    expect(TIME_NOTICE_TEXTS).toEqual(
      expect.arrayContaining([
        CORRECTION_WAITING_TEXT,
        CORRECTION_CONFIRM_SUMMARY,
        CORRECTION_REVIEW_SUMMARY,
      ]),
    );
    for (const text of all) {
      expect(text).not.toMatch(/\d/);
      expect(text).not.toMatch(/reason|because|EUR|USD|€|\$/i);
    }
  });
});

describe("correctionLines (CR-04: before → after per event)", () => {
  const before = {
    events: [
      { id: ID_IN, kind: "clock_in" as const, time: "09:20", nextDay: false },
      { id: ID_OUT, kind: "clock_out" as const, time: "17:00", nextDay: false },
    ],
  };

  it("an added event reads none → time", () => {
    expect(
      correctionLines({
        before: { events: [before.events[0]!] },
        change: { add: [{ kind: "clock_out", time: "18:00", nextDay: false }], voidIds: [] },
      }),
    ).toEqual(["Out: none → 18:00"]);
  });

  it("a replaced event reads old → new; a removed one old → removed; next day is said", () => {
    expect(
      correctionLines({
        before,
        change: {
          add: [
            { kind: "clock_in", time: "08:55", nextDay: false },
            { kind: "break_start", time: "12:00", nextDay: false, breakType: "Meal" },
          ],
          voidIds: [ID_IN, ID_OUT],
        },
      }),
    ).toEqual(["In: 09:20 → 08:55", "Out: 17:00 → removed", "Break start: none → 12:00"]);
    expect(
      correctionLines({
        before,
        change: { add: [{ kind: "clock_out", time: "01:30", nextDay: true }], voidIds: [ID_OUT] },
      }),
    ).toEqual(["Out: 17:00 → 01:30 (next day)"]);
  });
});

describe("requestedByText", () => {
  it("says who asked and how", () => {
    expect(requestedByText("Ana Ruiz", "panel")).toBe("Ana Ruiz, from the panel");
    expect(requestedByText("Ana Ruiz", "agent")).toBe("Ana Ruiz, via the HR agent");
    expect(requestedByText("HR agent", "job")).toBe("The daily check");
  });
});
