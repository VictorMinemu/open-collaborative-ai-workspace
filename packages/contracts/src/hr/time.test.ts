import { describe, expect, it } from "vitest";
import {
  allowedClockActions,
  dayAnomalies,
  deriveDay,
  expectedDailyMinutes,
  formatMinutes,
  HR_DEFAULT_SCHEDULE,
  HR_OPEN_SESSION_MAX_HOURS,
  HR_TIME_DEFAULTS,
  HrClockRequest,
  HrClockView,
  HrCorrectionCreate,
  HrMyTime,
  HrSchedule,
  HrTimeCorrection,
  HrTimeDay,
  HrTimeDayView,
  type HrTimeEventFact,
  HrTimeRules,
  HrTimeWeek,
  HrTimeWeekQuery,
  isScheduledDay,
  needsManagerApproval,
  nextClockStatus,
  toTimeDay,
  weekDeviation,
} from "./time";

/**
 * 07.20 (D-20, PD-03, PD-04, PD-06): one day of clock taps reduces to one server-derived state and total. Instants are
 * UTC; ids are fixed so equal instants order deterministically.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (time: string, day = "2026-12-07") => `${day}T${time}:00Z`;

const ev = (
  n: number,
  kind: HrTimeEventFact["kind"],
  time: string,
  over: Partial<HrTimeEventFact> = {},
): HrTimeEventFact => ({
  id: id(n),
  kind,
  at: at(time),
  breakType: kind === "break_start" ? "Break" : null,
  voids: null,
  ...over,
});

const DAY: HrTimeEventFact[] = [
  ev(1, "clock_in", "09:02"),
  ev(2, "break_start", "12:00"),
  ev(3, "break_end", "12:30"),
  ev(4, "clock_out", "18:00"),
];

describe("HR time · deriveDay", () => {
  it("derives a closed day with one break, in any input order", () => {
    for (const events of [DAY, [...DAY].reverse(), [DAY[2]!, DAY[0]!, DAY[3]!, DAY[1]!]]) {
      expect(deriveDay(events)).toEqual({
        status: "off",
        since: at("18:00"),
        sessions: 1,
        workedSeconds: 30_480,
        breakSeconds: 1_800,
        longestBreakSeconds: 1_800,
        firstIn: at("09:02"),
        lastOut: at("18:00"),
        closed: true,
        invalid: false,
        openSince: null,
      });
    }
  });

  it("counts an open session to now, else to its last event", () => {
    const open = DAY.slice(0, 3);
    const live = deriveDay(open, { now: at("15:00") });
    expect(live.status).toBe("working");
    expect(live.since).toBe(at("12:30"));
    expect(live.openSince).toBe(at("09:02"));
    expect(live.closed).toBe(false);
    expect(live.lastOut).toBeNull();
    // 09:02 → 12:00 and 12:30 → 15:00
    expect(live.workedSeconds).toBe(2 * 3600 + 58 * 60 + 2 * 3600 + 30 * 60);
    const still = deriveDay(open);
    expect(still.workedSeconds).toBe(2 * 3600 + 58 * 60);
    expect(still.breakSeconds).toBe(1_800);
  });

  it("closes a running break at the clock-out instant", () => {
    const out = deriveDay([
      ev(1, "clock_in", "09:00"),
      ev(2, "break_start", "17:00"),
      ev(3, "clock_out", "17:20"),
    ]);
    expect(out).toMatchObject({
      status: "off",
      closed: true,
      workedSeconds: 8 * 3600,
      breakSeconds: 20 * 60,
      longestBreakSeconds: 20 * 60,
      invalid: false,
    });
  });

  it("ignores an event the state does not allow and flags the day invalid", () => {
    const out = deriveDay([...DAY.slice(0, 1), ev(9, "clock_in", "10:00"), ...DAY.slice(1)]);
    expect(out.invalid).toBe(true);
    expect(out.workedSeconds).toBe(30_480);
    expect(out.sessions).toBe(1);
    expect(deriveDay([ev(1, "break_end", "09:00")])).toMatchObject({
      status: "off",
      invalid: true,
      sessions: 0,
    });
  });

  it("removes a voided event before walking the day", () => {
    const wrongOut = ev(5, "clock_out", "17:00");
    const out = deriveDay([
      ...DAY.slice(0, 3),
      wrongOut,
      ev(6, "void", "19:00", { voids: wrongOut.id }),
      DAY[3]!,
    ]);
    expect(out.invalid).toBe(false);
    expect(out.lastOut).toBe(at("18:00"));
    expect(out.workedSeconds).toBe(30_480);
    // Voiding the only clock_out reopens the day.
    const reopened = deriveDay([...DAY, ev(7, "void", "19:00", { voids: DAY[3]!.id })], { now: at("18:00") });
    expect(reopened).toMatchObject({ status: "working", closed: false, workedSeconds: 30_480 });
  });

  it("orders equal instants by id", () => {
    const a = deriveDay([ev(2, "clock_out", "09:00"), ev(1, "clock_in", "09:00")]);
    expect(a).toMatchObject({ status: "off", closed: true, invalid: false, workedSeconds: 0 });
    const b = deriveDay([ev(1, "clock_out", "09:00"), ev(2, "clock_in", "09:00")]);
    expect(b).toMatchObject({ status: "working", closed: false, invalid: true });
  });

  it("counts two sessions and floors minutes once per day", () => {
    const two = deriveDay([
      ev(1, "clock_in", "09:00"),
      ev(2, "clock_out", "13:00"),
      ev(3, "clock_in", "14:00"),
      ev(4, "clock_out", "18:00"),
    ]);
    expect(two).toMatchObject({ sessions: 2, workedSeconds: 8 * 3600, closed: true, firstIn: at("09:00") });
    const day = deriveDay([
      ev(1, "clock_in", "09:00"),
      { ...ev(2, "clock_out", "17:00"), at: "2026-12-07T17:00:59Z" },
    ]);
    expect(toTimeDay("2026-12-07", day)).toEqual({
      date: "2026-12-07",
      workedMinutes: 480,
      breakMinutes: 0,
      longestBreakMinutes: 0,
      closed: true,
      invalid: false,
    });
  });

  it("caps a day written around the API at 48 h, so one bad day never fails a month (review LO-01)", () => {
    const long = deriveDay([
      ev(1, "clock_in", "00:00"),
      { ...ev(2, "clock_out", "00:00"), at: "2026-12-09T00:59:00Z" },
    ]);
    expect(long.workedSeconds).toBe(48 * 3600 + 59 * 60);
    expect(toTimeDay("2026-12-07", long).workedMinutes).toBe(2880);
    expect(HrTimeDay.safeParse(toTimeDay("2026-12-07", long)).success).toBe(true);
  });

  it("answers an empty day without throwing", () => {
    expect(deriveDay([])).toEqual({
      status: "off",
      since: null,
      sessions: 0,
      workedSeconds: 0,
      breakSeconds: 0,
      longestBreakSeconds: 0,
      firstIn: null,
      lastOut: null,
      closed: false,
      invalid: false,
      openSince: null,
    });
  });
});

describe("HR time · transitions and DTOs", () => {
  it("allows only the taps the state permits", () => {
    expect(allowedClockActions("off")).toEqual(["clock_in"]);
    expect(allowedClockActions("working")).toEqual(["break_start", "clock_out"]);
    expect(allowedClockActions("on_break")).toEqual(["break_end", "clock_out"]);
    expect(nextClockStatus("off", "clock_in")).toBe("working");
    expect(nextClockStatus("working", "break_start")).toBe("on_break");
    expect(nextClockStatus("on_break", "break_end")).toBe("working");
    expect(nextClockStatus("on_break", "clock_out")).toBe("off");
    expect(nextClockStatus("off", "break_start")).toBeNull();
    expect(nextClockStatus("working", "clock_in")).toBeNull();
  });

  it("keeps the hub's constants", () => {
    expect(HR_OPEN_SESSION_MAX_HOURS).toBe(16);
    expect(HR_TIME_DEFAULTS).toEqual({
      timeCheckTime: "09:00",
      breakTypes: ["Break", "Meal", "Personal"],
      minWorkedMinutes: 240,
      weeklyDeviationPercent: 15,
      longDayMinutes: 720,
      longBreakMinutes: 120,
    });
  });

  it("formats minutes in words", () => {
    expect(formatMinutes(485)).toBe("8 h 05 min");
    expect(formatMinutes(508)).toBe("8 h 28 min");
    expect(formatMinutes(45)).toBe("45 min");
    expect(formatMinutes(480)).toBe("8 h");
    expect(formatMinutes(0)).toBe("0 min");
  });

  it("parses a tap and refuses anything else", () => {
    const key = "tap_0123456789";
    expect(HrClockRequest.parse({ action: "clock_in", clientKey: key })).toEqual({
      action: "clock_in",
      clientKey: key,
    });
    expect(
      HrClockRequest.safeParse({ action: "break_start", breakType: "Meal", clientKey: key, source: "panel" })
        .success,
    ).toBe(true);
    expect(
      HrClockRequest.safeParse({ action: "clock_in", clientKey: key, clientAt: "2026-12-07T09:00:00Z" })
        .success,
    ).toBe(true);
    expect(HrClockRequest.safeParse({ action: "clock_in", breakType: "Meal", clientKey: key }).success).toBe(
      false,
    );
    expect(HrClockRequest.safeParse({ action: "clock_in", clientKey: "abc" }).success).toBe(false);
    expect(
      HrClockRequest.safeParse({ action: "clock_in", clientKey: key, durationSeconds: 60 }).success,
    ).toBe(false);
    expect(HrClockRequest.safeParse({ action: "clock_in", clientKey: key, source: "agent" }).success).toBe(
      false,
    );
    expect(HrClockRequest.safeParse({ action: "void", clientKey: key }).success).toBe(false);
  });

  it("round-trips an unavailable and an available clock view", () => {
    const off = { available: false, reason: "no_record" };
    expect(HrClockView.parse(off)).toEqual(off);
    const on = {
      available: true,
      reason: null,
      status: "working",
      since: at("09:02"),
      day: {
        date: "2026-12-07",
        workedSeconds: 3600,
        breakSeconds: 0,
        firstIn: at("09:02"),
        lastOut: null,
      },
      serverNow: at("10:02"),
      breakTypes: ["Break"],
      unclosed: { date: "2026-12-04" },
    };
    expect(HrClockView.parse(on)).toEqual(on);
    expect(HrClockView.safeParse({ ...on, extra: 1 }).success).toBe(false);
    expect(HrClockView.safeParse({ available: false, reason: "busy" }).success).toBe(false);
  });
});

const RULES = HrTimeRules.parse({
  minWorkedMinutes: 240,
  weeklyDeviationPercent: 15,
  longDayMinutes: 720,
  longBreakMinutes: 120,
});
const MON_FRI = { workDays: [1, 2, 3, 4, 5], dailyMinutes: 480 };

const timeDay = (over: Partial<HrTimeDay> = {}): HrTimeDay => ({
  date: "2026-12-07",
  workedMinutes: 480,
  breakMinutes: 30,
  longestBreakMinutes: 30,
  closed: true,
  invalid: false,
  ...over,
});

describe("HR time · schedules and anomalies (D-23, D-24)", () => {
  it("states the expected daily minutes from the schedule or the weekly hours", () => {
    expect(expectedDailyMinutes(MON_FRI, null)).toBe(480);
    expect(expectedDailyMinutes(MON_FRI, 2400)).toBe(480);
    expect(expectedDailyMinutes(MON_FRI, 2250)).toBe(450);
    expect(expectedDailyMinutes({ workDays: [1, 2, 3, 4], dailyMinutes: 480 }, 2000)).toBe(500);
    expect(expectedDailyMinutes(HR_DEFAULT_SCHEDULE, null)).toBe(480);
    expect(isScheduledDay(MON_FRI, "2026-12-12")).toBe(false);
    expect(isScheduledDay(MON_FRI, "2026-12-11")).toBe(true);
    expect(HrSchedule.safeParse(MON_FRI).success).toBe(true);
    expect(HrSchedule.safeParse({ workDays: [], dailyMinutes: 480 }).success).toBe(false);
    expect(HrSchedule.safeParse({ workDays: [2, 1], dailyMinutes: 480 }).success).toBe(false);
    expect(HrSchedule.safeParse({ workDays: [1, 1], dailyMinutes: 480 }).success).toBe(false);
    expect(HrSchedule.safeParse({ workDays: [1], dailyMinutes: 0 }).success).toBe(false);
  });

  it("flags a day by the settings' thresholds", () => {
    const base = { scheduled: true, coveredHalves: 0 as const, rules: RULES };
    expect(dayAnomalies({ ...base, day: null })).toEqual(["no_entry"]);
    expect(dayAnomalies({ ...base, day: null, coveredHalves: 2 })).toEqual([]);
    expect(dayAnomalies({ ...base, day: null, coveredHalves: 1 })).toEqual(["no_entry"]);
    expect(dayAnomalies({ ...base, day: null, scheduled: false })).toEqual([]);
    expect(dayAnomalies({ ...base, day: timeDay() })).toEqual([]);
    expect(dayAnomalies({ ...base, day: timeDay({ closed: false }) })).toEqual(["unclosed_day"]);
    expect(dayAnomalies({ ...base, day: timeDay({ workedMinutes: 721 }) })).toEqual(["long_day"]);
    expect(dayAnomalies({ ...base, day: timeDay({ workedMinutes: 720 }) })).toEqual([]);
    expect(dayAnomalies({ ...base, day: timeDay({ longestBreakMinutes: 121, breakMinutes: 121 }) })).toEqual([
      "long_break",
    ]);
    expect(dayAnomalies({ ...base, day: timeDay({ invalid: true }) })).toEqual(["invalid_sequence"]);
    expect(dayAnomalies({ ...base, scheduled: false, day: timeDay({ workedMinutes: 800 }) })).toEqual([
      "long_day",
    ]);
  });

  it("flags a week strictly past the deviation percent", () => {
    expect(weekDeviation({ workedMinutes: 2772, expectedMinutes: 2400, rules: RULES })).toBe("hours_over");
    expect(weekDeviation({ workedMinutes: 2760, expectedMinutes: 2400, rules: RULES })).toBeNull();
    // Exactly −15 % is within the threshold, like exactly +15 % (strictly greater, integer arithmetic).
    expect(weekDeviation({ workedMinutes: 2040, expectedMinutes: 2400, rules: RULES })).toBeNull();
    expect(weekDeviation({ workedMinutes: 2039, expectedMinutes: 2400, rules: RULES })).toBe("hours_under");
    expect(weekDeviation({ workedMinutes: 0, expectedMinutes: 0, rules: RULES })).toBeNull();
  });

  it("asks a manager when pay depends on the clock (D-42)", () => {
    expect(needsManagerApproval({ timePolicy: "deduct", basis: "monthly" })).toBe(true);
    expect(needsManagerApproval({ timePolicy: "monitor", basis: "hourly" })).toBe(true);
    expect(needsManagerApproval({ timePolicy: "monitor", basis: "monthly" })).toBe(false);
    expect(needsManagerApproval({ timePolicy: "monitor", basis: "daily" })).toBe(false);
    expect(needsManagerApproval({ timePolicy: "monitor", basis: null })).toBe(false);
  });

  it("bounds the time rules", () => {
    expect(HrTimeRules.safeParse({ ...RULES, weeklyDeviationPercent: 0 }).success).toBe(false);
    expect(HrTimeRules.safeParse({ ...RULES, longDayMinutes: 59 }).success).toBe(false);
    expect(HrTimeRules.safeParse({ ...RULES, longBreakMinutes: 14 }).success).toBe(false);
    expect(HrTimeRules.safeParse({ ...RULES, minWorkedMinutes: 1441 }).success).toBe(false);
  });
});

const summary = (over: Record<string, unknown> = {}) => ({
  state: "closed",
  firstIn: "09:02",
  lastOut: "18:00",
  workedMinutes: 508,
  breakMinutes: 30,
  events: [
    { id: id(1), kind: "clock_in", time: "09:02", nextDay: false },
    { id: id(4), kind: "clock_out", time: "18:00", nextDay: false },
  ],
  ...over,
});

const correction = {
  id: id(50),
  personId: id(60),
  date: "2026-12-07",
  before: summary({ state: "open", lastOut: null, events: [summary().events[0]] }),
  after: summary(),
  change: { add: [{ kind: "clock_out", time: "18:00", nextDay: false }], voidIds: [] },
  reason: "Forgot to clock out",
  via: "panel",
  tainted: false,
  status: "applied",
  step: null,
  requestedBy: { userId: id(70), agentId: null, label: "Ana" },
  decidedBy: null,
  decidedAt: null,
  approvalId: null,
  createdAt: "2026-12-08T09:00:00Z",
};

describe("HR time · corrections and views (D-21, PD-08 … PD-10)", () => {
  it("parses a correction and refuses an empty, oversized or ill-formed one", () => {
    expect(
      HrCorrectionCreate.parse({
        date: "2026-12-07",
        add: [{ kind: "clock_out", time: "18:00" }],
        voidIds: [],
        reason: "Forgot to clock out",
      }),
    ).toEqual({
      date: "2026-12-07",
      add: [{ kind: "clock_out", time: "18:00", nextDay: false }],
      voidIds: [],
      reason: "Forgot to clock out",
    });
    const ok = { date: "2026-12-07", add: [], voidIds: [id(1)], reason: "Tapped twice" };
    expect(HrCorrectionCreate.safeParse(ok).success).toBe(true);
    expect(HrCorrectionCreate.safeParse({ ...ok, personId: id(60) }).success).toBe(true);
    expect(HrCorrectionCreate.safeParse({ ...ok, voidIds: [] }).success).toBe(false);
    const add = Array.from({ length: 9 }, () => ({ kind: "clock_in", time: "09:00" }));
    expect(HrCorrectionCreate.safeParse({ ...ok, add }).success).toBe(false);
    const voidIds = Array.from({ length: 17 }, (_, i) => id(i));
    expect(HrCorrectionCreate.safeParse({ ...ok, voidIds }).success).toBe(false);
    expect(HrCorrectionCreate.safeParse({ ...ok, voidIds: [id(1), id(1)] }).success).toBe(false);
    expect(HrCorrectionCreate.safeParse({ ...ok, reason: "x".repeat(301) }).success).toBe(false);
    expect(HrCorrectionCreate.safeParse({ ...ok, reason: "   " }).success).toBe(false);
    const outWithBreak = [{ kind: "clock_out", time: "18:00", breakType: "Meal" }];
    expect(HrCorrectionCreate.safeParse({ ...ok, add: outWithBreak }).success).toBe(false);
    const breakStart = [{ kind: "break_start", time: "13:00", breakType: "Meal" }];
    expect(HrCorrectionCreate.safeParse({ ...ok, add: breakStart }).success).toBe(true);
    const lateTime = [{ kind: "clock_out", time: "25:00" }];
    expect(HrCorrectionCreate.safeParse({ ...ok, add: lateTime }).success).toBe(false);
    expect(HrCorrectionCreate.safeParse({ ...ok, minutes: 30 }).success).toBe(false);
  });

  it("round-trips a correction, a day view and My time", () => {
    expect(HrTimeCorrection.parse(correction)).toEqual(correction);
    expect(HrTimeCorrection.safeParse({ ...correction, status: "approved" }).success).toBe(false);
    const view = {
      personId: id(60),
      displayName: "Ana",
      date: "2026-12-07",
      timeZone: "Europe/Madrid",
      punches: [
        {
          id: id(1),
          kind: "clock_in",
          at: "2026-12-07T08:02:00Z",
          localDate: "2026-12-07",
          breakType: null,
          source: "sidebar",
          voids: null,
          voided: false,
          correctionId: null,
        },
      ],
      summary: summary(),
      corrections: [correction],
      canCorrect: true,
      needsManager: false,
    };
    expect(HrTimeDayView.parse(view)).toEqual(view);
    const days = Array.from({ length: 7 }, (_, i) => ({
      date: `2026-12-${String(7 + i).padStart(2, "0")}`,
      workedMinutes: i < 5 ? 480 : 0,
      closed: i < 5,
      open: false,
      scheduled: i < 5,
      expectedMinutes: i < 5 ? 480 : 0,
    }));
    const mine = {
      personId: id(60),
      timeZone: "Europe/Madrid",
      today: { date: "2026-12-09", ...summary() },
      week: { start: "2026-12-07", days, workedMinutes: 2400, expectedMinutes: 2400 },
      unclosed: ["2026-12-04"],
      recent: view.punches,
      pending: [{ ...correction, status: "pending", step: "manager" }],
    };
    expect(HrMyTime.parse(mine)).toEqual(mine);
    const sixDays = { ...mine, week: { ...mine.week, days: days.slice(0, 6) } };
    expect(HrMyTime.safeParse(sixDays).success).toBe(false);
  });
});

describe("HR time · the team week (D-33, 07.20-16)", () => {
  const cell = (date: string, over: Record<string, unknown> = {}) => ({
    date,
    state: "worked",
    workedMinutes: 480,
    expectedMinutes: 480,
    anomalies: [],
    leave: null,
    holiday: null,
    corrected: false,
    review: false,
    ...over,
  });

  it("takes a Monday start, a group, a person and only anomalies or missing clock-outs", () => {
    expect(HrTimeWeekQuery.parse({ start: "2026-11-30", only: "missing" })).toEqual({
      start: "2026-11-30",
      only: "missing",
    });
    expect(HrTimeWeekQuery.parse({})).toEqual({});
    expect(HrTimeWeekQuery.safeParse({ start: "2026-12-02" }).success).toBe(false);
    expect(HrTimeWeekQuery.safeParse({ start: "2026-02-30" }).success).toBe(false);
    expect(HrTimeWeekQuery.safeParse({ only: "late" }).success).toBe(false);
    expect(HrTimeWeekQuery.safeParse({ workedMinutes: "60" }).success).toBe(false);
  });

  it("a week is seven server-derived cells per person with the totals; seven days exactly", () => {
    const dates = [
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
    ];
    const week = {
      start: "2026-11-30",
      today: "2026-12-07",
      days: dates,
      rows: [
        {
          personId: id(70),
          displayName: "Ana Ruiz",
          usesClock: true,
          cells: [
            cell(dates[0] as string, { workedMinutes: 485, corrected: true }),
            cell(dates[1] as string, {
              state: "missing_out",
              workedMinutes: 252,
              anomalies: ["unclosed_day"],
            }),
            cell(dates[2] as string, {
              state: "leave",
              workedMinutes: null,
              expectedMinutes: 0,
              leave: { typeKey: "vacation", label: "Vacation", half: false, status: "approved" },
            }),
            cell(dates[3] as string, {
              state: "holiday",
              workedMinutes: null,
              expectedMinutes: 0,
              holiday: "Founders Day",
            }),
            cell(dates[4] as string, {
              state: "no_entry",
              workedMinutes: null,
              anomalies: ["no_entry"],
              review: true,
            }),
            cell(dates[5] as string, { state: "off", workedMinutes: null, expectedMinutes: 0 }),
            cell(dates[6] as string, { state: "off", workedMinutes: null, expectedMinutes: 0 }),
          ],
          totalMinutes: 737,
          expectedMinutes: 1440,
          deviation: "hours_under",
        },
      ],
    };
    expect(HrTimeWeek.parse(week)).toEqual(week);
    const row = week.rows[0];
    const six = { ...week, rows: [{ ...row, cells: row?.cells.slice(0, 6) }] };
    expect(HrTimeWeek.safeParse(six).success).toBe(false);
    const badState = { ...week, rows: [{ ...row, cells: row?.cells.map((c) => ({ ...c, state: "late" })) }] };
    expect(HrTimeWeek.safeParse(badState).success).toBe(false);
    const badLeave = {
      ...week,
      rows: [
        {
          ...row,
          cells: row?.cells.map((c) =>
            c.leave ? { ...c, leave: { ...(c.leave as object), status: "rejected" } } : c,
          ),
        },
      ],
    };
    expect(HrTimeWeek.safeParse(badLeave).success).toBe(false);
    expect(HrTimeWeek.safeParse({ ...week, days: dates.slice(0, 6) }).success).toBe(false);
  });
});
