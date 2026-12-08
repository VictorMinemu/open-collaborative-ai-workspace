import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ABSENCE_CONFIRM_SUMMARY,
  ABSENCE_REVIEW_SUMMARY,
  ABSENCE_WAITING_TEXT,
  absenceDecidedText,
  absencePolicyText,
  balanceChangeText,
  CORRECTION_CONFIRM_SUMMARY,
  CORRECTION_REVIEW_SUMMARY,
  CORRECTION_WAITING_TEXT,
  correctionLines,
  DIGEST_MAX_LINES,
  dayLabel,
  digestCountText,
  digestLineText,
  digestText,
  managersUnclosedText,
  presenceText,
  rangeLabel,
  requestedByText,
  TIME_NOTICE_TEXTS,
  timeCorrectedText,
  UNCLOSED_PICK_TEXT,
  UNCLOSED_POINTER_TEXT,
  UNCLOSED_REASON,
  unclosedDayText,
  weekDeviationText,
  workingDaysText,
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

describe("time off words (07.20-09: D-28, PD-21, PD-27)", () => {
  it("rangeLabel names one day, a range in a month, across months and across years", () => {
    expect(rangeLabel("2031-03-03", "2031-03-03")).toBe("Mon 3 Mar 2031");
    expect(rangeLabel("2031-03-03", "2031-03-05")).toBe("Mon 3 – Wed 5 Mar 2031");
    expect(rangeLabel("2031-03-31", "2031-04-02")).toBe("Mon 31 Mar – Wed 2 Apr 2031");
    expect(rangeLabel("2031-12-31", "2032-01-02")).toBe("Wed 31 Dec 2031 – Fri 2 Jan 2032");
  });

  it("working days and the balance change", () => {
    expect(workingDaysText(6)).toBe("3 working days");
    expect(workingDaysText(2)).toBe("1 working day");
    expect(workingDaysText(1)).toBe("half a working day");
    expect(workingDaysText(5)).toBe("2.5 working days");
    expect(balanceChangeText(44, 38)).toBe("22 → 19 days");
    expect(balanceChangeText(3, 1)).toBe("1.5 → half a day");
    expect(balanceChangeText(2, -2)).toBe("1 → -1 day");
  });

  it("the person's DM after a decision names only the dates", () => {
    expect(absenceDecidedText("approved", "2031-03-03", "2031-03-05")).toBe(
      "Your time off for Mon 3 – Wed 5 Mar 2031 was approved.",
    );
    expect(absenceDecidedText("rejected", "2031-04-07", "2031-04-08")).toBe(
      "Your time off for Mon 7 – Tue 8 Apr 2031 was not approved. You can ask an HR manager why.",
    );
    expect(absenceDecidedText("cancelled", "2031-03-03", "2031-03-03")).toBe(
      "Your time off for Mon 3 Mar 2031 was cancelled by an HR manager. You can ask them why.",
    );
    expect(absenceDecidedText("recorded", "2031-03-03", "2031-03-05")).toBe(
      "An HR manager recorded time off for you: Mon 3 – Wed 5 Mar 2031. You can see it in HR → My time off.",
    );
  });

  it("the pointer and the card summaries carry nothing personal", () => {
    expect(ABSENCE_WAITING_TEXT).toBe("A time-off request is waiting for an HR manager in HR → Absences.");
    expect(ABSENCE_REVIEW_SUMMARY).toBe(
      "Approve or reject this time-off request, or open it in HR → Absences.",
    );
    expect(ABSENCE_CONFIRM_SUMMARY).toBe(
      "Confirm this time-off request to send it to an HR manager, or open it in HR → My time off.",
    );
    for (const text of [ABSENCE_WAITING_TEXT, ABSENCE_REVIEW_SUMMARY, ABSENCE_CONFIRM_SUMMARY]) {
      expect(TIME_NOTICE_TEXTS).toContain(text);
      expect(text).not.toMatch(/\d/);
    }
  });
});

describe("the unclosed day (07.20-12: D-26, PD-23)", () => {
  it("the morning sentence greets by first name and names the day and the clock-in only", () => {
    expect(unclosedDayText({ displayName: "Ana Ruiz", date: "2026-03-03", clockIn: "09:02" })).toBe(
      "Good morning, Ana. Your clock is still running since Tue 3 Mar, 09:02. When did you finish?",
    );
    expect(unclosedDayText({ displayName: "  Bo  ", date: "2026-12-07", clockIn: "20:00" })).toBe(
      "Good morning, Bo. Your clock is still running since Mon 7 Dec, 20:00. When did you finish?",
    );
  });

  it("the tail without a card and the correction's reason carry nothing personal", () => {
    expect(UNCLOSED_PICK_TEXT).toBe("Pick the time you finished in HR → My time.");
    expect(UNCLOSED_REASON).toBe("The clock was still running the next morning");
    expect(TIME_NOTICE_TEXTS).toContain(UNCLOSED_PICK_TEXT);
    expect(UNCLOSED_PICK_TEXT).not.toMatch(/\d/);
    expect(UNCLOSED_REASON).not.toMatch(/\d/);
  });
});

/** PD-22: the one sentence the workers channel ever gets. */
const PRESENCE =
  /^Is @[a-z0-9._-]+ around\? I have no clock-in for .+ today\. If you see them, please let them know HR is looking for them\.$/;

describe("the presence template (D-05, D-27, PD-22)", () => {
  it("asks the team whether the person is around, by handle and display name only", () => {
    expect(presenceText("ana", "Ana Ruiz")).toBe(
      "Is @ana around? I have no clock-in for Ana Ruiz today. If you see them, please let them know HR is looking for them.",
    );
  });

  it("for any handle and any display name: the template, and no digit outside the handle", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9._-]{1,48}$/),
        fc.string({ unit: "grapheme", maxLength: 120 }),
        (handle, name) => {
          const body = presenceText(handle, name);
          expect(body).toMatch(PRESENCE);
          expect(body.replace(`@${handle} `, "")).not.toMatch(/\d/);
          expect(body.match(/@/g)).toHaveLength(1);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("a name with hours, a date or a second mention loses them; a handle outside the directory's alphabet is refused", () => {
    expect(presenceText("ana", "Ana 8h @ben 3/3\nlate")).toBe(
      "Is @ana around? I have no clock-in for Ana h ben / late today. If you see them, please let them know HR is looking for them.",
    );
    expect(presenceText("ana", "2024 ٣")).toMatch(/for this teammate today/);
    expect(() => presenceText("Ana Ruiz", "Ana Ruiz")).toThrow(RangeError);
    expect(() => presenceText("", "Ana Ruiz")).toThrow(RangeError);
  });
});

describe("the managers' notice (D-05, PD-22, PD-27)", () => {
  it("names the person and the day only where every reader is a manager, with the workers clause when it was asked", () => {
    expect(managersUnclosedText("Ana Ruiz", "2026-03-03", true)).toBe(
      "Ana Ruiz hasn't fixed the clock-out of Tue 3 Mar yet. I asked in the workers channel if anyone has seen them.",
    );
    expect(managersUnclosedText("Ana Ruiz", "2026-03-03", false)).toBe(
      "Ana Ruiz hasn't fixed the clock-out of Tue 3 Mar yet.",
    );
  });

  it("the pointer elsewhere carries nothing personal", () => {
    expect(UNCLOSED_POINTER_TEXT).toBe("A clock-out is still missing. See HR → Time.");
    expect(TIME_NOTICE_TEXTS).toContain(UNCLOSED_POINTER_TEXT);
    expect(UNCLOSED_POINTER_TEXT).not.toMatch(/\d/);
  });
});

// ── The morning digest (07.20-15: D-03, D-24, PD-21, PD-27) ─────────────────────────────────────────────────────────

describe("the managers' morning digest (D-03, D-24, PD-21)", () => {
  const rules = { longDayMinutes: 720, longBreakMinutes: 120 };

  it("names each day's oddity in plain words", () => {
    const line = (code: Parameters<typeof digestLineText>[0]["code"]) =>
      digestLineText({ displayName: "Ana Ruiz", code }, rules);
    expect(line("long_day")).toBe("Ana Ruiz — worked over 12 h");
    expect(line("long_break")).toBe("Ana Ruiz — break over 2 h");
    expect(line("no_entry")).toBe("Ana Ruiz — no clock entry on a working day");
    expect(line("unclosed_day")).toBe("Ana Ruiz — no clock-out");
    expect(line("invalid_sequence")).toBe("Ana Ruiz — clock entries out of order");
    expect(
      digestLineText({ displayName: "Ana Ruiz", code: "long_day" }, { ...rules, longDayMinutes: 630 }),
    ).toBe("Ana Ruiz — worked over 10 h 30 min");
  });

  it("says last week's over and under hours in whole hours and a rounded percent", () => {
    expect(weekDeviationText("Ana Ruiz", 47 * 60, 40 * 60)).toBe(
      "Careful: Ana Ruiz worked 18 % more than expected last week (47 h of 40 h)",
    );
    expect(weekDeviationText("Ben Ortiz", 30 * 60, 40 * 60)).toBe(
      "Careful: Ben Ortiz worked 25 % less than expected last week (30 h of 40 h)",
    );
    expect(weekDeviationText("Cleo Marsh", 0, 40 * 60)).toBe(
      "Careful: Cleo Marsh worked 100 % less than expected last week (0 h of 40 h)",
    );
    expect(
      digestLineText(
        { displayName: "Ana Ruiz", code: "hours_over", workedMinutes: 2820, expectedMinutes: 2400 },
        rules,
      ),
    ).toBe(weekDeviationText("Ana Ruiz", 2820, 2400));
  });

  it("one message: the day, then one line per notice, at most 30 and a pointer for the rest", () => {
    expect(
      digestText("2026-03-03", [
        "Ana Ruiz — worked over 12 h",
        "Ben Ortiz — no clock entry on a working day",
      ]),
    ).toBe(
      "Time notices for Tue 3 Mar:\n- Ana Ruiz — worked over 12 h\n- Ben Ortiz — no clock entry on a working day",
    );
    const many = Array.from({ length: 45 }, (_, i) => `Person ${i} — no clock-out`);
    const body = digestText("2026-03-03", many);
    const lines = body.split("\n");
    expect(DIGEST_MAX_LINES).toBe(30);
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(30);
    expect(lines.at(-1)).toBe("+15 more in HR → Time");
    expect(body.length).toBeLessThan(20_000);
  });

  it("a name cannot break the message into more lines and is clipped", () => {
    const line = digestLineText({ displayName: "Ana\nRuiz\r\n- Fake line", code: "no_entry" }, rules);
    expect(line).toBe("Ana Ruiz - Fake line — no clock entry on a working day");
    const long = digestLineText({ displayName: "A".repeat(300), code: "no_entry" }, rules);
    expect(long.length).toBeLessThanOrEqual(80 + " — no clock entry on a working day".length);
  });

  it("where someone who is not a manager reads: counts only", () => {
    expect(digestCountText(3)).toBe("3 time notices yesterday. See HR → Time.");
    expect(digestCountText(1)).toBe("1 time notice yesterday. See HR → Time.");
  });
});

describe("the missing allowance question (D-41, PD-13)", () => {
  it("names the group (configuration, not personal data) and where to set it; never a number", () => {
    expect(absencePolicyText("LatAm")).toBe(
      "The vacation allowance for the LatAm group is not set. Please set it in HR → Settings → Time off.",
    );
    expect(absencePolicyText("Spain\nteam")).toBe(
      "The vacation allowance for the Spain team group is not set. Please set it in HR → Settings → Time off.",
    );
    expect(absencePolicyText("LatAm")).not.toMatch(/\d/);
    expect(absencePolicyText("G".repeat(200)).length).toBeLessThanOrEqual(500);
  });
});
