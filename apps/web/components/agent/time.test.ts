import { describe, expect, it } from "vitest";
import {
  calendarDayLabel,
  inPersonZone,
  localDateOf,
  noticeTime,
  scheduleSummary,
  snoozePresets,
  zoneCity,
  zonedInstant,
} from "./time";

/**
 * 07.24-06 Task 1 (D-07, D-18; UI-SPEC § 6.2, § 6.3, § 10.3): snooze presets and notice times are computed in the
 * person's IANA zone, never the machine's or the browser's. Every case takes a fixed `now`; nothing reads the clock.
 */

const MADRID = "Europe/Madrid";
const NEW_YORK = "America/New_York";
const LOS_ANGELES = "America/Los_Angeles";

const at = (iso: string) => new Date(iso);
const presetsAt = (now: string, zone: string) =>
  Object.fromEntries(snoozePresets(at(now), zone).map((p) => [p.key, p.at.toISOString()]));

describe("inPersonZone", () => {
  it("reads the wall clock and weekday in the given zone", () => {
    expect(inPersonZone(at("2026-12-13T23:30:00Z"), MADRID)).toEqual({
      year: 2026,
      month: 12,
      day: 14,
      hour: 0,
      minute: 30,
      weekday: 1,
    });
    expect(inPersonZone(at("2026-12-13T23:30:00Z"), LOS_ANGELES)).toEqual({
      year: 2026,
      month: 12,
      day: 13,
      hour: 15,
      minute: 30,
      weekday: 0,
    });
  });

  it("reads midnight as hour 0", () => {
    expect(inPersonZone(at("2026-12-10T23:00:00Z"), MADRID)).toMatchObject({ day: 11, hour: 0, minute: 0 });
  });
});

describe("zonedInstant", () => {
  it("turns a local wall time into its instant", () => {
    const wall = { year: 2026, month: 12, day: 10, hour: 9, minute: 0 };
    expect(zonedInstant(wall, MADRID).toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(zonedInstant(wall, NEW_YORK).toISOString()).toBe("2026-12-10T14:00:00.000Z");
    expect(zonedInstant(wall, "Asia/Kathmandu").toISOString()).toBe("2026-12-10T03:15:00.000Z");
    expect(zonedInstant(wall, "UTC").toISOString()).toBe("2026-12-10T09:00:00.000Z");
  });

  it("moves a skipped local time forward to the first valid minute", () => {
    // Madrid jumps from 02:00 CET to 03:00 CEST on 29 March 2026: 02:30 does not exist, 03:00 CEST is 01:00Z.
    expect(zonedInstant({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 }, MADRID).toISOString()).toBe(
      "2026-03-29T01:00:00.000Z",
    );
    // New York jumps from 02:00 EST to 03:00 EDT on 8 March 2026.
    expect(zonedInstant({ year: 2026, month: 3, day: 8, hour: 2, minute: 0 }, NEW_YORK).toISOString()).toBe(
      "2026-03-08T07:00:00.000Z",
    );
  });

  it("takes the earlier instant of an ambiguous local time", () => {
    // Madrid falls back from 03:00 CEST to 02:00 CET on 25 October 2026: 02:30 happens at 00:30Z and at 01:30Z.
    expect(zonedInstant({ year: 2026, month: 10, day: 25, hour: 2, minute: 30 }, MADRID).toISOString()).toBe(
      "2026-10-25T00:30:00.000Z",
    );
    // New York falls back from 02:00 EDT to 01:00 EST on 1 November 2026: 01:30 happens at 05:30Z and at 06:30Z.
    expect(zonedInstant({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NEW_YORK).toISOString()).toBe(
      "2026-11-01T05:30:00.000Z",
    );
  });

  it("round-trips through inPersonZone on ordinary days", () => {
    const wall = { year: 2026, month: 7, day: 4, hour: 18, minute: 45 };
    expect(inPersonZone(zonedInstant(wall, NEW_YORK), NEW_YORK)).toMatchObject(wall);
  });
});

describe("zoneCity", () => {
  it("is the last IANA segment with spaces for underscores", () => {
    expect(zoneCity("America/New_York")).toBe("New York");
    expect(zoneCity("Europe/Madrid")).toBe("Madrid");
    expect(zoneCity("America/Argentina/Buenos_Aires")).toBe("Buenos Aires");
    expect(zoneCity("UTC")).toBe("UTC");
  });
});

describe("snoozePresets", () => {
  it("snoozePresets on a Sunday 22:00 Europe/Madrid gives Monday 09:00 for Tomorrow and Monday 09:00 + 7 days for Next Monday", () => {
    const presets = snoozePresets(at("2026-12-13T21:00:00Z"), MADRID);
    expect(presets.map((p) => p.key)).toEqual(["1h", "tomorrow", "monday"]);
    expect(presetsAt("2026-12-13T21:00:00Z", MADRID)).toEqual({
      "1h": "2026-12-13T22:00:00.000Z",
      tomorrow: "2026-12-14T08:00:00.000Z",
      monday: "2026-12-21T08:00:00.000Z",
    });
  });

  it("on a Monday Next Monday is a week later, on a Saturday two days later", () => {
    // Monday 14 December, 10:30 in Madrid.
    expect(presetsAt("2026-12-14T09:30:00Z", MADRID)).toMatchObject({
      tomorrow: "2026-12-15T08:00:00.000Z",
      monday: "2026-12-21T08:00:00.000Z",
    });
    // Saturday 12 December, 11:00 in Madrid.
    expect(presetsAt("2026-12-12T10:00:00Z", MADRID)).toMatchObject({
      tomorrow: "2026-12-13T08:00:00.000Z",
      monday: "2026-12-14T08:00:00.000Z",
    });
  });

  it("uses the person's date, not the machine's, late in the evening", () => {
    // 23:30 Saturday in Los Angeles is already Sunday in UTC; Tomorrow is still Sunday 09:00 there.
    expect(presetsAt("2026-12-13T07:30:00Z", LOS_ANGELES)).toMatchObject({
      tomorrow: "2026-12-13T17:00:00.000Z",
      monday: "2026-12-14T17:00:00.000Z",
    });
  });

  it("presets across the DST change keep 09:00 local", () => {
    // Saturday 28 March 2026 in Madrid; summer time starts that night.
    expect(presetsAt("2026-03-28T10:00:00Z", MADRID)).toMatchObject({
      tomorrow: "2026-03-29T07:00:00.000Z",
      monday: "2026-03-30T07:00:00.000Z",
    });
    // Saturday 7 March 2026 in New York; daylight time starts that night.
    expect(presetsAt("2026-03-07T17:00:00Z", NEW_YORK)).toMatchObject({
      tomorrow: "2026-03-08T13:00:00.000Z",
      monday: "2026-03-09T13:00:00.000Z",
    });
    // Saturday 31 October 2026 in New York; standard time returns that night.
    expect(presetsAt("2026-10-31T16:00:00Z", NEW_YORK)).toMatchObject({
      tomorrow: "2026-11-01T14:00:00.000Z",
      monday: "2026-11-02T14:00:00.000Z",
    });
  });

  it("1 hour is now + 60 minutes, rounded down to the minute", () => {
    // 10:41:37.5 in Madrid → 11:41:00.
    expect(presetsAt("2026-12-10T09:41:37.500Z", MADRID)["1h"]).toBe("2026-12-10T10:41:00.000Z");
  });
});

describe("noticeTime", () => {
  // Thursday 10 December 2026, 12:00 in Madrid.
  const now = at("2026-12-10T11:00:00Z");
  const madrid = { timeZone: MADRID, now };

  it("today reads as the time of day, in 24 hours", () => {
    expect(noticeTime(at("2026-12-10T09:42:00Z"), madrid)).toBe("10:42");
    expect(noticeTime(at("2026-12-09T23:05:00Z"), madrid)).toBe("00:05");
  });

  it("noticeTime shows 'Yesterday' in the person's zone, not the browser's", () => {
    // 05:00Z: already Thursday in Madrid, still Wednesday in Los Angeles. 20:00Z the day before is Wednesday in both.
    const early = at("2026-12-10T05:00:00Z");
    const instant = at("2026-12-09T20:00:00Z");
    expect(noticeTime(instant, { timeZone: MADRID, now: early })).toBe("Yesterday");
    expect(noticeTime(instant, { timeZone: LOS_ANGELES, now: early })).toBe("12:00");
  });

  it("within 7 days reads as the weekday, earlier this year as day and month, older with the year", () => {
    expect(noticeTime(at("2026-12-07T10:00:00Z"), madrid)).toBe("Mon");
    expect(noticeTime(at("2026-12-03T10:00:00Z"), madrid)).toBe("Thu");
    expect(noticeTime(at("2026-12-02T10:00:00Z"), madrid)).toBe("2 Dec");
    expect(noticeTime(at("2026-11-12T10:00:00Z"), madrid)).toBe("12 Nov");
    expect(noticeTime(at("2025-11-12T10:00:00Z"), madrid)).toBe("12 Nov 2025");
  });

  it("counts the year in the person's zone", () => {
    // 23:30Z on 31 December 2025 is already 2026 in Madrid.
    expect(
      noticeTime(at("2025-12-31T23:30:00Z"), { timeZone: MADRID, now: at("2026-06-01T10:00:00Z") }),
    ).toBe("1 Jan");
  });

  it("a later day (a snooze's return) reads as day and month", () => {
    expect(noticeTime(at("2026-12-10T20:00:00Z"), madrid)).toBe("21:00");
    expect(noticeTime(at("2026-12-14T08:00:00Z"), madrid)).toBe("14 Dec");
    expect(noticeTime(at("2027-01-04T08:00:00Z"), madrid)).toBe("4 Jan 2027");
  });

  it("adds the city to a time of day only when the browser's zone differs", () => {
    const instant = at("2026-12-10T09:42:00Z");
    expect(noticeTime(instant, { ...madrid, browserZone: LOS_ANGELES })).toBe("10:42 (Madrid)");
    expect(noticeTime(instant, { ...madrid, browserZone: MADRID })).toBe("10:42");
    expect(noticeTime(at("2026-12-07T10:00:00Z"), { ...madrid, browserZone: LOS_ANGELES })).toBe("Mon");
    expect(noticeTime(at("2026-12-09T10:00:00Z"), { ...madrid, browserZone: LOS_ANGELES })).toBe("Yesterday");
  });

  it("falls back to UTC for a zone this browser does not know, instead of throwing", () => {
    expect(noticeTime(at("2026-12-10T09:42:00Z"), { timeZone: "Mars/Olympus_Mons", now })).toBe("09:42");
  });
});

describe("calendarDayLabel and localDateOf (07.24-34)", () => {
  it("words a local date with its weekday, and its year only when it is another year", () => {
    expect(calendarDayLabel("2025-12-16", 2025)).toBe("Tue 16 Dec");
    expect(calendarDayLabel("2026-02-03", 2025)).toBe("Tue 3 Feb 2026");
    expect(calendarDayLabel("2026-01-30")).toBe("Fri 30 Jan");
    expect(calendarDayLabel("not a date", 2025)).toBe("not a date");
  });

  it("reads an instant's local date in the given zone", () => {
    expect(localDateOf(at("2025-12-10T23:30:00Z"), MADRID)).toBe("2025-12-11");
    expect(localDateOf(at("2025-12-10T23:30:00Z"), NEW_YORK)).toBe("2025-12-10");
  });
});

describe("scheduleSummary: a schedule in the person's words and zone (07.24 D-13, D-14, D-17, D-18)", () => {
  // Wednesday 10 December 2025, 11:41 in Madrid.
  const NOW = at("2025-12-10T10:41:00Z");
  const madrid = { personZone: MADRID, now: NOW };

  it("a once reads its day and time", () => {
    expect(scheduleSummary({ kind: "once", runAt: "2025-12-16T09:00", timeZone: MADRID }, madrid)).toBe(
      "Once on Tue 16 Dec, 09:00",
    );
    expect(scheduleSummary({ kind: "once", runAt: "2026-02-03T18:30", timeZone: MADRID }, madrid)).toBe(
      "Once on Tue 3 Feb 2026, 18:30",
    );
  });

  it("a once set in another zone reads in the person's zone", () => {
    // 09:00 in New York is 15:00 in Madrid.
    expect(scheduleSummary({ kind: "once", runAt: "2025-12-16T09:00", timeZone: NEW_YORK }, madrid)).toBe(
      "Once on Tue 16 Dec, 15:00",
    );
    // 20:00 on the 16th in Los Angeles is already the 17th in Madrid.
    expect(scheduleSummary({ kind: "once", runAt: "2025-12-16T20:00", timeZone: LOS_ANGELES }, madrid)).toBe(
      "Once on Wed 17 Dec, 05:00",
    );
  });

  it("with the browser in another zone, the time says whose clock it is", () => {
    expect(
      scheduleSummary(
        { kind: "once", runAt: "2025-12-16T09:00", timeZone: MADRID },
        { ...madrid, browserZone: NEW_YORK },
      ),
    ).toBe("Once on Tue 16 Dec, 09:00 (Madrid)");
    expect(
      scheduleSummary(
        { kind: "once", runAt: "2025-12-16T09:00", timeZone: MADRID },
        { ...madrid, browserZone: MADRID },
      ),
    ).toBe("Once on Tue 16 Dec, 09:00");
  });

  it("a repeating schedule is the existing sentence, with its end day when it has one", () => {
    expect(scheduleSummary({ cron: "0 8 * * 1-5", timeZone: MADRID }, madrid)).toBe("Weekdays at 8:00 AM");
    expect(scheduleSummary({ kind: "cron", cron: "0 8 * * 1-5", timeZone: MADRID }, madrid)).toBe(
      "Weekdays at 8:00 AM",
    );
    expect(scheduleSummary({ cron: "0 8 * * 1-5", timeZone: MADRID, endsOn: "2025-12-31" }, madrid)).toBe(
      "Weekdays at 8:00 AM · until 31 Dec",
    );
    expect(scheduleSummary({ cron: "0 17 * * 5", timeZone: MADRID, endsOn: "2026-01-30" }, madrid)).toBe(
      "Fridays at 5:00 PM · until 30 Jan 2026",
    );
  });

  it("a board date reads the days before the field, on the board", () => {
    const board = (offsetDays: number, endsOn?: string) => ({
      kind: "board_date" as const,
      fieldKey: "inspection",
      offsetDays,
      time: "09:00",
      timeZone: MADRID,
      ...(endsOn ? { endsOn } : {}),
    });
    const names = { ...madrid, fieldLabel: "Inspection date", boardName: "Inspections" };
    expect(scheduleSummary(board(5), names)).toBe("5 days before «Inspection date» · Inspections");
    expect(scheduleSummary(board(1), names)).toBe("1 day before «Inspection date» · Inspections");
    expect(scheduleSummary(board(0), names)).toBe("On «Inspection date» · Inspections");
    expect(scheduleSummary(board(5, "2025-12-31"), names)).toBe(
      "5 days before «Inspection date» · Inspections · until 31 Dec",
    );
    // Without the names (the schedule holds ids only): the field's key and no board.
    expect(scheduleSummary(board(2), madrid)).toBe("2 days before «inspection»");
  });
});
