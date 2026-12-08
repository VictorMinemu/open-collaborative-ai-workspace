import { describe, expect, it } from "vitest";
import { isoWeekday, periodDays } from "./dates";
import { computeMonth, HR_ENGINE_VERSION, type HrEngineInput, type HrEnginePerson } from "./engine";
import type { HrMonthlyInputs, HrTerms } from "./schemas";
import type { HrTimeDay } from "./time";

/**
 * Phase 07.20 (D-03, D-24, D-25, D-31, D-40, D-43, D-44, PD-18, PD-19, PD-31): the month engine reads clock days,
 * approved absence days and holidays. March 2027 starts on a Monday: 23 scheduled Mon–Fri days, no holiday unless a
 * test adds one. Fictional ids and amounts.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const P = uuid(1);
const R_EUR = uuid(101);
const R_USD = uuid(102);
const G_DEDUCT = uuid(201);
const G_MONITOR = uuid(202);
const CAL = uuid(301);
const PERIOD = "2027-03";
const CUTOFF = "2027-03-23";
const CREATED = "2027-01-01T00:00:00Z";

function terms(over: Partial<HrTerms> = {}): HrTerms {
  return {
    id: uuid(1001),
    personId: P,
    effectiveFrom: "2027-01-01",
    basis: "daily",
    amountMinor: 7000,
    currency: "EUR",
    perKmMinor: null,
    routeId: R_EUR,
    paidVacations: false,
    paidHolidays: false,
    timePolicy: null,
    reason: "",
    corrects: null,
    fromRaiseRuleId: null,
    raiseStepOn: null,
    createdBy: null,
    createdByAgentId: null,
    createdAt: CREATED,
    ...over,
  };
}

const monthly = (over: Partial<HrTerms> = {}) =>
  terms({ basis: "monthly", amountMinor: 124000, currency: "USD", routeId: R_USD, ...over });
const hourly = (over: Partial<HrTerms> = {}) =>
  terms({ basis: "hourly", amountMinor: 300, currency: "USD", routeId: R_USD, ...over });

function inputs(over: Partial<HrMonthlyInputs> = {}): HrMonthlyInputs {
  return {
    personId: P,
    period: PERIOD,
    days: [],
    hours: [],
    units: [],
    absences: [],
    missedDays: null,
    invoice: null,
    ...over,
  };
}

/** A closed day of `minutes` worked with a 30-minute break. */
function day(date: string, minutes = 480, over: Partial<HrTimeDay> = {}): HrTimeDay {
  return {
    date,
    workedMinutes: minutes,
    breakMinutes: 30,
    longestBreakMinutes: 30,
    closed: true,
    invalid: false,
    ...over,
  };
}

/** Mon–Fri dates of March 2027 from `from` to `to` inclusive. */
function weekdays(from: string, to: string): string[] {
  return periodDays(PERIOD).filter((d) => d >= from && d <= to && isoWeekday(d) <= 5);
}

/** Closed 8 h days on every weekday up to the cutoff, except `skip`. */
function workedUpToCutoff(skip: readonly string[] = [], minutes = 480): HrTimeDay[] {
  return weekdays("2027-03-01", CUTOFF)
    .filter((d) => !skip.includes(d))
    .map((d) => day(d, minutes));
}

type PersonOver = Partial<HrEnginePerson> & Record<string, unknown>;

function person(over: PersonOver = {}): HrEnginePerson {
  return {
    personId: P,
    startDate: "2026-01-01",
    endDate: null,
    groupIds: [G_DEDUCT],
    terms: [terms()],
    rules: [],
    inputs: null,
    adjustments: [],
    ...over,
  } as HrEnginePerson;
}

type InputOver = Partial<HrEngineInput> & Record<string, unknown>;

function month(people: HrEnginePerson[], over: InputOver = {}): HrEngineInput {
  return {
    engineVersion: HR_ENGINE_VERSION,
    period: PERIOD,
    people,
    groups: [
      {
        groupId: G_DEDUCT,
        timePolicy: "deduct",
        defaultRouteId: R_EUR,
        schedule: { workDays: [1, 2, 3, 4, 5], dailyMinutes: 480 },
      },
      {
        groupId: G_MONITOR,
        timePolicy: "monitor",
        defaultRouteId: R_USD,
        schedule: { workDays: [1, 2, 3, 4, 5], dailyMinutes: 480 },
      },
    ],
    routes: [
      {
        routeId: R_EUR,
        kind: "direct",
        payCurrency: "EUR",
        fundingCurrency: null,
        fxSource: null,
        commissionPercent: "0",
        commissionFixedMinor: 0,
      },
      {
        routeId: R_USD,
        kind: "direct",
        payCurrency: "USD",
        fundingCurrency: null,
        fxSource: null,
        commissionPercent: "0",
        commissionFixedMinor: 0,
      },
    ],
    quotes: [],
    timeCutoff: CUTOFF,
    timeRules: {
      minWorkedMinutes: 240,
      weeklyDeviationPercent: 15,
      longDayMinutes: 720,
      longBreakMinutes: 120,
    },
    calendars: [{ calendarId: CAL, dates: [] }],
    ...over,
  } as HrEngineInput;
}

const lineView = (out: ReturnType<typeof computeMonth>) =>
  out.lines.map((l) => ({
    kind: l.kind,
    amountMinor: l.amountMinor,
    breakdown: l.breakdown,
    source: l.source,
  }));

// ── Task 1: a missed day on deduct becomes a deduction line ────────────────────────────────────────────────────────

describe("computeMonth with time: daily terms on deduct", () => {
  it("pays the expected days and deducts a scheduled day without any entry on or before the cutoff", () => {
    const out = computeMonth(month([person({ time: { days: workedUpToCutoff(["2027-03-12"]) } })]));
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 161000, breakdown: "23 days × 70.00 EUR", source: "time" },
      {
        kind: "deduction",
        amountMinor: -7000,
        breakdown: "1 day × 70.00 EUR not worked (12 Mar)",
        source: "time",
      },
    ]);
    expect(out.lines.every((l) => l.routeId === R_EUR && l.currency === "EUR")).toBe(true);
  });

  it("gives the same facts on a monitor group the base line only", () => {
    const out = computeMonth(
      month([person({ groupIds: [G_MONITOR], time: { days: workedUpToCutoff(["2027-03-12"]) } })]),
    );
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 161000, breakdown: "23 days × 70.00 EUR", source: "time" },
    ]);
  });

  it("never deducts an unclosed or invalid day on or before the cutoff, but deducts a closed day under the minimum", () => {
    const days = workedUpToCutoff().map((d) => {
      if (d.date === "2027-03-10") return { ...d, closed: false };
      if (d.date === "2027-03-11") return { ...d, invalid: true };
      if (d.date === "2027-03-16") return { ...d, workedMinutes: 180 };
      return d;
    });
    const out = computeMonth(month([person({ time: { days } })]));
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 161000, breakdown: "23 days × 70.00 EUR", source: "time" },
      {
        kind: "deduction",
        amountMinor: -7000,
        breakdown: "1 day × 70.00 EUR not worked (16 Mar)",
        source: "time",
      },
    ]);
  });

  it("lists six dates and then how many more, within the breakdown limit", () => {
    const skip = [
      "2027-03-01",
      "2027-03-02",
      "2027-03-03",
      "2027-03-04",
      "2027-03-05",
      "2027-03-08",
      "2027-03-09",
    ];
    const out = computeMonth(month([person({ time: { days: workedUpToCutoff(skip) } })]));
    const deduction = out.lines.find((l) => l.kind === "deduction");
    expect(deduction?.amountMinor).toBe(-49000);
    expect(deduction?.breakdown).toBe(
      "7 days × 70.00 EUR not worked (1 Mar, 2 Mar, 3 Mar, 4 Mar, 5 Mar, 8 Mar, +1 more)",
    );
    expect(deduction?.breakdown.length).toBeLessThanOrEqual(500);
  });

  it("assumes days before timeFrom worked: no deduction for them (PD-31)", () => {
    const days = workedUpToCutoff().filter((d) => d.date >= "2027-03-15");
    const out = computeMonth(month([person({ time: { days } })], { timeFrom: "2027-03-15" }));
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 161000, breakdown: "23 days × 70.00 EUR", source: "time" },
    ]);
    const missed = computeMonth(
      month([person({ time: { days: days.filter((d) => d.date !== "2027-03-17") } })], {
        timeFrom: "2027-03-15",
      }),
    );
    expect(missed.lines.find((l) => l.kind === "deduction")?.breakdown).toBe(
      "1 day × 70.00 EUR not worked (17 Mar)",
    );
  });

  it("assumes days before the person's own clock start worked: no deduction, no anomaly (review HI-01)", () => {
    const days = workedUpToCutoff().filter((d) => d.date >= "2027-03-15" && d.date !== "2027-03-17");
    const out = computeMonth(month([person({ time: { days, from: "2027-03-15" } })]));
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 161000, breakdown: "23 days × 70.00 EUR", source: "time" },
      {
        kind: "deduction",
        amountMinor: -7000,
        breakdown: "1 day × 70.00 EUR not worked (17 Mar)",
        source: "time",
      },
    ]);
    // Monthly deduct and hourly terms read the same start: no missed day and scheduled minutes before it.
    const monthlyOut = computeMonth(
      month([person({ terms: [monthly()], time: { days, from: "2027-03-15" } })]),
    );
    expect(monthlyOut.lines.filter((l) => l.kind === "deduction").map((l) => l.breakdown)).toEqual([
      "1 missed day × 1,240.00 USD / 23 working days (17 Mar)",
    ]);
    const hourlyOut = computeMonth(
      month([person({ groupIds: [G_MONITOR], terms: [hourly()], time: { days, from: "2027-03-15" } })]),
    );
    // 10 weekdays before the 15th and 6 after the cutoff at scheduled 8 h, 6 worked days of 8 h; the 17th pays nothing.
    expect(hourlyOut.lines.map((l) => l.amountMinor)).toEqual([22 * 8 * 300]);
    const allFrom15 = workedUpToCutoff().filter((d) => d.date >= "2027-03-15");
    expect(
      computeMonth(month([person({ time: { days: allFrom15, from: "2027-03-15" } })])).anomalies,
    ).toEqual([]);
  });
});

// ── Task 2: holidays, absences, hourly, monthly deduct, unpaid leave, manual inputs ────────────────────────────────

const absence = (date: string, typeKey: string, paid: boolean, over: Record<string, unknown> = {}) => ({
  date,
  typeKey,
  paid,
  half: false,
  reducesMonthly: false,
  ...over,
});

describe("computeMonth with time: holidays and absences on daily terms", () => {
  const withHoliday = (paidHolidays: boolean) =>
    computeMonth(
      month(
        [
          person({
            terms: [terms({ paidHolidays })],
            calendarId: CAL,
            time: { days: workedUpToCutoff(["2027-03-19"]) },
          }),
        ],
        { calendars: [{ calendarId: CAL, dates: ["2027-03-19"] }] },
      ),
    );

  it("pays a holiday of the person's calendar as a paid holiday day when the terms say so, never as missed", () => {
    expect(lineView(withHoliday(true))).toEqual([
      {
        kind: "base",
        amountMinor: 161000,
        breakdown: "22 days × 70.00 + 1 paid holiday day × 70.00 EUR",
        source: "time",
      },
    ]);
    expect(lineView(withHoliday(false))).toEqual([
      { kind: "base", amountMinor: 154000, breakdown: "22 days × 70.00 EUR", source: "time" },
    ]);
  });

  it("ignores holidays of a calendar the person does not use", () => {
    const out = computeMonth(
      month([person({ time: { days: workedUpToCutoff(["2027-03-19"]) } })], {
        calendars: [{ calendarId: CAL, dates: ["2027-03-19"] }],
      }),
    );
    expect(out.lines.map((l) => l.breakdown)).toEqual([
      "23 days × 70.00 EUR",
      "1 day × 70.00 EUR not worked (19 Mar)",
    ]);
  });

  it("pays approved paid vacation and paid absence days, and neither pays nor deducts unpaid ones", () => {
    const skip = ["2027-03-15", "2027-03-16", "2027-03-17", "2027-03-18"];
    const out = computeMonth(
      month([
        person({
          time: { days: workedUpToCutoff(skip) },
          absenceDays: [
            absence("2027-03-15", "vacation", true),
            absence("2027-03-16", "vacation", true),
            absence("2027-03-17", "sick", true),
            absence("2027-03-18", "unpaid", false, { reducesMonthly: true }),
          ],
        }),
      ]),
    );
    expect(lineView(out)).toEqual([
      {
        kind: "base",
        amountMinor: 154000,
        breakdown: "19 days × 70.00 + 2 paid vacation days × 70.00 + 1 paid absence day × 70.00 EUR",
        source: "time",
      },
    ]);
  });

  it("splits a half-day absence: half expected (half the minimum), half paid", () => {
    const days = workedUpToCutoff().map((d) => (d.date === "2027-03-15" ? { ...d, workedMinutes: 150 } : d));
    const out = computeMonth(
      month([
        person({ time: { days }, absenceDays: [absence("2027-03-15", "vacation", true, { half: true })] }),
      ]),
    );
    expect(lineView(out)).toEqual([
      {
        kind: "base",
        amountMinor: 161000,
        breakdown: "22.5 days × 70.00 + 0.5 paid vacation days × 70.00 EUR",
        source: "time",
      },
    ]);
  });

  it("adds a worked day outside the schedule as an extra day on deduct, not on monitor", () => {
    const days = [...workedUpToCutoff(), day("2027-03-06", 360)];
    const deduct = computeMonth(month([person({ time: { days } })]));
    expect(lineView(deduct)).toEqual([
      {
        kind: "base",
        amountMinor: 168000,
        breakdown: "23 days × 70.00 + 1 extra day × 70.00 EUR",
        source: "time",
      },
    ]);
    const monitor = computeMonth(month([person({ groupIds: [G_MONITOR], time: { days } })]));
    expect(lineView(monitor).map((l) => l.breakdown)).toEqual(["23 days × 70.00 EUR"]);
  });

  it("pays a mid-month rate change per segment and deducts at the rate of the missed day", () => {
    const out = computeMonth(
      month([
        person({
          terms: [terms(), terms({ id: uuid(1002), effectiveFrom: "2027-03-16", amountMinor: 7500 })],
          time: { days: workedUpToCutoff(["2027-03-17"]) },
        }),
      ]),
    );
    expect(lineView(out)).toEqual([
      {
        kind: "base",
        amountMinor: 167000,
        breakdown: "11 days × 70.00 + 12 days × 75.00 EUR",
        source: "time",
      },
      {
        kind: "deduction",
        amountMinor: -7500,
        breakdown: "1 day × 75.00 EUR not worked (17 Mar)",
        source: "time",
      },
    ]);
  });
});

describe("computeMonth with time: hourly terms (D-43)", () => {
  it("pays exact clock minutes, scheduled minutes after the cutoff and paid vacation at scheduled minutes", () => {
    const days = weekdays("2027-03-01", CUTOFF)
      .filter((d) => d !== "2027-03-15" && d !== "2027-03-16")
      .map((d) => day(d, 218));
    const out = computeMonth(
      month([
        person({
          groupIds: [G_MONITOR],
          terms: [hourly()],
          time: { days },
          absenceDays: [absence("2027-03-15", "vacation", true), absence("2027-03-16", "vacation", true)],
        }),
      ]),
    );
    expect(lineView(out)).toEqual([
      {
        kind: "base",
        amountMinor: 35550,
        breakdown: "102 h 30 min × 3.00 + 16 h paid vacation × 3.00 USD",
        source: "time",
      },
    ]);
  });

  it("pays each rate segment its own minutes and takes the terms' weekly minutes for scheduled days", () => {
    const out = computeMonth(
      month([
        person({
          groupIds: [G_MONITOR],
          terms: [
            hourly({ weeklyMinutes: 2250 }),
            hourly({ id: uuid(1002), effectiveFrom: "2027-03-22", amountMinor: 350, weeklyMinutes: 2250 }),
          ],
          time: { days: workedUpToCutoff([], 450) },
        }),
      ]),
    );
    // 15 days × 450 min at 3.00 before the 22nd; 22-23 Mar clocked and 6 days assumed after the cutoff at 3.50.
    expect(lineView(out)).toEqual([
      {
        kind: "base",
        amountMinor: 33750 + 21000,
        breakdown: "112 h 30 min × 3.00 + 60 h × 3.50 USD",
        source: "time",
      },
    ]);
  });

  it("pays nothing for a day without entry and never invents minutes for it", () => {
    const out = computeMonth(
      month([
        person({
          groupIds: [G_MONITOR],
          terms: [hourly()],
          time: { days: workedUpToCutoff(["2027-03-12"]) },
        }),
      ]),
    );
    // 16 days × 480 clocked + 6 days × 480 assumed = 176 h.
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 52800, breakdown: "176 h × 3.00 USD", source: "time" },
    ]);
  });
});

describe("computeMonth with time: monthly terms", () => {
  it("deducts derived missed days under deduct with their dates, and nothing under monitor", () => {
    const days = workedUpToCutoff(["2027-03-12", "2027-03-15"]);
    const deduct = computeMonth(month([person({ terms: [monthly()], time: { days } })]));
    expect(lineView(deduct)).toEqual([
      { kind: "base", amountMinor: 124000, breakdown: "1,240.00 USD monthly", source: "terms" },
      {
        kind: "deduction",
        amountMinor: -10783,
        breakdown: "2 missed days × 1,240.00 USD / 23 working days (12 Mar, 15 Mar)",
        source: "time",
      },
    ]);
    const monitor = computeMonth(
      month([person({ groupIds: [G_MONITOR], terms: [monthly()], time: { days } })]),
    );
    expect(lineView(monitor).map((l) => l.amountMinor)).toEqual([124000]);
  });

  it("decides the time policy per day: only days whose own terms row is deduct are deducted (review HI-02)", () => {
    const days = workedUpToCutoff(["2027-03-10", "2027-03-17"]);
    const rows = (before: "monitor" | "deduct", after: "monitor" | "deduct") => [
      monthly({ id: uuid(1001), timePolicy: before }),
      monthly({ id: uuid(1002), effectiveFrom: "2027-03-15", timePolicy: after }),
    ];
    const toDeduct = computeMonth(month([person({ terms: rows("monitor", "deduct"), time: { days } })]));
    expect(lineView(toDeduct).filter((l) => l.kind === "deduction")).toEqual([
      {
        kind: "deduction",
        amountMinor: -5391,
        breakdown: "1 missed day × 1,240.00 USD / 23 working days (17 Mar)",
        source: "time",
      },
    ]);
    const toMonitor = computeMonth(month([person({ terms: rows("deduct", "monitor"), time: { days } })]));
    expect(lineView(toMonitor).filter((l) => l.kind === "deduction")).toEqual([
      {
        kind: "deduction",
        amountMinor: -5391,
        breakdown: "1 missed day × 1,240.00 USD / 23 working days (10 Mar)",
        source: "time",
      },
    ]);
  });

  it("prices derived missed days at the monthly amount of their own segment (review HI-02)", () => {
    const days = workedUpToCutoff(["2027-03-10", "2027-03-17"]);
    const out = computeMonth(
      month([
        person({
          terms: [
            monthly({ id: uuid(1001) }),
            monthly({ id: uuid(1002), effectiveFrom: "2027-03-15", amountMinor: 155000 }),
          ],
          time: { days },
        }),
      ]),
    );
    expect(lineView(out).filter((l) => l.kind === "deduction")).toEqual([
      {
        kind: "deduction",
        amountMinor: -5391,
        breakdown: "1 missed day × 1,240.00 USD / 23 working days (10 Mar)",
        source: "time",
      },
      {
        kind: "deduction",
        amountMinor: -6739,
        breakdown: "1 missed day × 1,550.00 USD / 23 working days (17 Mar)",
        source: "time",
      },
    ]);
  });

  it("charges a missed day on deduct exactly what an approved unpaid day costs (review ME-02)", () => {
    const missed = computeMonth(
      month(
        [person({ terms: [monthly()], calendarId: CAL, time: { days: workedUpToCutoff(["2027-03-03"]) } })],
        { calendars: [{ calendarId: CAL, dates: ["2027-03-19"] }] },
      ),
    );
    const unpaid = computeMonth(
      month(
        [
          person({
            terms: [monthly()],
            calendarId: CAL,
            time: { days: workedUpToCutoff(["2027-03-03"]) },
            absenceDays: [absence("2027-03-03", "unpaid", false, { reducesMonthly: true })],
          }),
        ],
        { calendars: [{ calendarId: CAL, dates: ["2027-03-19"] }] },
      ),
    );
    const deduction = (out: ReturnType<typeof computeMonth>) =>
      lineView(out).filter((l) => l.kind === "deduction");
    expect(deduction(missed)).toEqual([
      {
        kind: "deduction",
        amountMinor: -5636,
        breakdown: "1 missed day × 1,240.00 USD / 22 working days (3 Mar)",
        source: "time",
      },
    ]);
    expect(deduction(unpaid).map((l) => l.amountMinor)).toEqual([-5636]);
  });

  it("reduces monthly pay by approved unpaid days over the month's working days when the policy says so (D-44)", () => {
    const unpaid = (reducesMonthly: boolean) =>
      computeMonth(
        month([
          person({
            groupIds: [G_MONITOR],
            terms: [monthly()],
            time: { days: workedUpToCutoff(["2027-03-03"]) },
            absenceDays: [
              absence("2027-03-03", "unpaid", false, { reducesMonthly }),
              absence("2027-03-04", "unpaid", false, { reducesMonthly, half: true }),
            ],
          }),
        ]),
      );
    expect(lineView(unpaid(true))).toEqual([
      { kind: "base", amountMinor: 124000, breakdown: "1,240.00 USD monthly", source: "terms" },
      {
        kind: "deduction",
        amountMinor: -8087,
        breakdown: "1.5 unpaid days × 1,240.00 USD / 23 working days (3 Mar, 4 Mar)",
        source: "time",
      },
    ]);
    expect(lineView(unpaid(false)).map((l) => l.amountMinor)).toEqual([124000]);
  });

  it("reduces monthly pay for unpaid leave of a person without the clock, holidays out of the divisor", () => {
    const out = computeMonth(
      month(
        [
          person({
            groupIds: [G_MONITOR],
            terms: [monthly()],
            calendarId: CAL,
            absenceDays: [absence("2027-03-03", "unpaid", false, { reducesMonthly: true })],
          }),
        ],
        { calendars: [{ calendarId: CAL, dates: ["2027-03-19"] }] },
      ),
    );
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 124000, breakdown: "1,240.00 USD monthly", source: "terms" },
      {
        kind: "deduction",
        amountMinor: -5636,
        breakdown: "1 unpaid day × 1,240.00 USD / 22 working days (3 Mar)",
        source: "time",
      },
    ]);
  });

  it("never reduces pay for a paid absence", () => {
    const out = computeMonth(
      month([
        person({
          groupIds: [G_MONITOR],
          terms: [monthly()],
          absenceDays: [absence("2027-03-03", "sick", true, { reducesMonthly: true })],
        }),
      ]),
    );
    expect(lineView(out).map((l) => l.amountMinor)).toEqual([124000]);
  });
});

describe("computeMonth with time: manual 07.19 inputs win per field (D-25)", () => {
  const days = workedUpToCutoff(["2027-03-12"]);

  it("uses manual days instead of the clock, with no derived deduction", () => {
    const out = computeMonth(
      month([
        person({
          time: { days },
          inputs: inputs({ days: [{ from: "2027-03-01", to: "2027-03-31", quantity: "20" }] }),
        }),
      ]),
    );
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 140000, breakdown: "20 days × 70.00 EUR", source: "input" },
    ]);
  });

  it("uses manual missed days on monthly deduct instead of the derived ones", () => {
    const out = computeMonth(
      month([person({ terms: [monthly()], time: { days }, inputs: inputs({ missedDays: "2" }) })]),
    );
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 124000, breakdown: "1,240.00 USD monthly", source: "terms" },
      {
        kind: "deduction",
        amountMinor: -8000,
        breakdown: "2 missed days × 1,240.00 USD / 31 days",
        source: "input",
      },
    ]);
  });

  it("uses manual hours on hourly terms", () => {
    const out = computeMonth(
      month([
        person({
          groupIds: [G_MONITOR],
          terms: [hourly()],
          time: { days },
          inputs: inputs({ hours: [{ from: "2027-03-01", to: "2027-03-31", quantity: "100" }] }),
        }),
      ]),
    );
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 30000, breakdown: "100 h × 3.00 USD", source: "input" },
    ]);
  });

  it("adds approved paid absences and calendar holidays to manual daily days without the clock (review HI-03)", () => {
    const out = computeMonth(
      month(
        [
          person({
            terms: [terms({ paidVacations: true, paidHolidays: true })],
            calendarId: CAL,
            absenceDays: [
              absence("2027-03-03", "vacation", true),
              absence("2027-03-04", "unpaid", false),
              absence("2027-03-05", "sick", true, { half: true }),
              // The manual vacation of the 10th wins on its own date: paid once.
              absence("2027-03-10", "vacation", true),
            ],
            inputs: inputs({
              days: [{ from: "2027-03-01", to: "2027-03-31", quantity: "18" }],
              absences: [{ date: "2027-03-10", kind: "vacation" }],
            }),
          }),
        ],
        { calendars: [{ calendarId: CAL, dates: ["2027-03-19"] }] },
      ),
    );
    expect(lineView(out)).toEqual([
      {
        kind: "base",
        amountMinor: 18 * 7000 + 2 * 7000 + 7000 + 3500,
        breakdown:
          "18 days × 70.00 + 2 paid vacation days × 70.00 + 1 paid holiday day × 70.00 + 0.5 paid absence days × 70.00 EUR",
        source: "input",
      },
    ]);
  });

  it("still asks for the manual days when only approved absences are known (review HI-03)", () => {
    const out = computeMonth(
      month([
        person({
          terms: [terms({ paidVacations: true })],
          absenceDays: [absence("2027-03-03", "vacation", true)],
        }),
      ]),
    );
    expect(out.lines).toEqual([]);
    expect(out.anomalies.map((a) => a.code)).toEqual(["input_missing"]);
  });

  it("adds approved paid vacation at scheduled hours to manual hours without the clock (review HI-03, D-43)", () => {
    const out = computeMonth(
      month([
        person({
          groupIds: [G_MONITOR],
          terms: [hourly({ paidVacations: true, weeklyMinutes: 2200 })],
          absenceDays: [absence("2027-03-03", "vacation", true)],
          inputs: inputs({ hours: [{ from: "2027-03-01", to: "2027-03-31", quantity: "100.5" }] }),
        }),
      ]),
    );
    // 2200 weekly minutes over 5 days = 440 min (7 h 20 min) a day; 100.5 h + 7 h 20 min at 3.00 = 323.50 USD.
    expect(lineView(out)).toEqual([
      {
        kind: "base",
        amountMinor: 32350,
        breakdown: "100.5 h × 3.00 + 7 h 20 min paid vacation × 3.00 USD",
        source: "input",
      },
    ]);
  });

  it("lets a manual absence win only on its own date, keeping 07.19's paid rules (review ME-06)", () => {
    const out = computeMonth(
      month([
        person({
          terms: [terms({ paidVacations: true })],
          time: { days: workedUpToCutoff(["2027-03-15", "2027-03-16"]) },
          // The approved sick day on the 15th is replaced by the manual vacation; the 16th stays approved and paid.
          absenceDays: [absence("2027-03-15", "sick", true), absence("2027-03-16", "sick", true)],
          inputs: inputs({ absences: [{ date: "2027-03-15", kind: "vacation" }] }),
        }),
      ]),
    );
    expect(lineView(out)).toEqual([
      {
        kind: "base",
        amountMinor: 161000,
        breakdown: "21 days × 70.00 + 1 paid vacation day × 70.00 + 1 paid absence day × 70.00 EUR",
        source: "time",
      },
    ]);
  });

  it("keeps approved unpaid leave reducing monthly pay when a manual absence sits on another date (review ME-06)", () => {
    const out = computeMonth(
      month([
        person({
          groupIds: [G_MONITOR],
          terms: [monthly()],
          absenceDays: [
            absence("2027-03-03", "unpaid", false, { reducesMonthly: true }),
            absence("2027-03-10", "unpaid", false, { reducesMonthly: true }),
          ],
          // The manual holiday replaces the approved unpaid day of the 10th only.
          inputs: inputs({ absences: [{ date: "2027-03-10", kind: "holiday" }] }),
        }),
      ]),
    );
    expect(lineView(out)).toEqual([
      { kind: "base", amountMinor: 124000, breakdown: "1,240.00 USD monthly", source: "terms" },
      {
        kind: "deduction",
        amountMinor: -5391,
        breakdown: "1 unpaid day × 1,240.00 USD / 23 working days (3 Mar)",
        source: "time",
      },
    ]);
  });
});

// ── Task 3: time anomalies (D-24) ──────────────────────────────────────────────────────────────────────────────────

describe("computeMonth with time: anomalies", () => {
  const codes = (out: ReturnType<typeof computeMonth>) => out.anomalies.map((a) => a.code);

  it("flags a scheduled day without entry on deduct and on monitor, once per person and code", () => {
    // Two missing days in two whole weeks: each week is also 20 % under its 40 h.
    const days = workedUpToCutoff(["2027-03-12", "2027-03-17"]);
    const expected = [
      { code: "no_entry", personId: P, routeId: R_EUR },
      { code: "hours_under", personId: P, routeId: R_EUR },
    ];
    expect(computeMonth(month([person({ time: { days } })])).anomalies).toEqual(expected);
    const monitor = computeMonth(month([person({ groupIds: [G_MONITOR], time: { days } })]));
    expect(monitor.anomalies).toEqual(expected);
  });

  it("flags unclosed, invalid, long days and long breaks in the contract's order", () => {
    const days = workedUpToCutoff().map((d) => {
      if (d.date === "2027-03-02") return { ...d, longestBreakMinutes: 130, breakMinutes: 130 };
      if (d.date === "2027-03-03") return { ...d, workedMinutes: 750 };
      if (d.date === "2027-03-10") return { ...d, closed: false };
      if (d.date === "2027-03-11") return { ...d, invalid: true };
      return d;
    });
    const out = computeMonth(month([person({ time: { days } })]));
    expect(codes(out)).toEqual(["long_break", "long_day", "unclosed_day", "invalid_sequence"]);
  });

  it("expects no entry on holidays, absences or after the cutoff, nor before timeFrom", () => {
    const days = workedUpToCutoff(["2027-03-03", "2027-03-04", "2027-03-19"]);
    const out = computeMonth(
      month(
        [
          person({
            calendarId: CAL,
            time: { days },
            absenceDays: [absence("2027-03-03", "vacation", true), absence("2027-03-04", "unpaid", false)],
          }),
        ],
        { calendars: [{ calendarId: CAL, dates: ["2027-03-19"] }] },
      ),
    );
    expect(codes(out)).toEqual([]);
    const late = computeMonth(
      month([person({ time: { days: workedUpToCutoff().filter((d) => d.date >= "2027-03-08") } })], {
        timeFrom: "2027-03-08",
      }),
    );
    expect(codes(late)).toEqual([]);
  });

  it("still expects an entry on a half-day absence", () => {
    const out = computeMonth(
      month([
        person({
          time: { days: workedUpToCutoff(["2027-03-03"]) },
          absenceDays: [absence("2027-03-03", "vacation", true, { half: true })],
        }),
      ]),
    );
    expect(codes(out)).toEqual(["no_entry"]);
  });

  it("flags a whole ISO week over or under the expected hours beyond the threshold", () => {
    const week = (minutes: number) =>
      workedUpToCutoff().map((d) =>
        d.date >= "2027-03-08" && d.date <= "2027-03-12" ? { ...d, workedMinutes: minutes } : d,
      );
    // 5 × 564 = 47 h against 40 h expected: over by more than 15 %.
    expect(codes(computeMonth(month([person({ time: { days: week(564) } })])))).toEqual(["hours_over"]);
    // 5 × 552 = 46 h: exactly +15 % is not flagged (strict threshold, 07.20-01).
    expect(codes(computeMonth(month([person({ time: { days: week(552) } })])))).toEqual([]);
    // 5 × 400 = 33 h 20 min: under by more than 15 %.
    expect(
      codes(computeMonth(month([person({ groupIds: [G_MONITOR], time: { days: week(400) } })]))),
    ).toEqual(["hours_under"]);
  });

  it("never judges a week cut by the cutoff, timeFrom or the employment", () => {
    // 22-28 Mar is cut by the cutoff (23 Mar): two long-but-allowed days are no weekly anomaly.
    const days = workedUpToCutoff().map((d) => (d.date >= "2027-03-22" ? { ...d, workedMinutes: 700 } : d));
    expect(codes(computeMonth(month([person({ time: { days } })])))).toEqual([]);
    // 1-7 Mar starts before the person does.
    const joiner = workedUpToCutoff()
      .filter((d) => d.date >= "2027-03-03")
      .map((d) => (d.date <= "2027-03-05" ? { ...d, workedMinutes: 700 } : d));
    expect(codes(computeMonth(month([person({ startDate: "2027-03-03", time: { days: joiner } })])))).toEqual(
      [],
    );
  });

  it("raises no time anomaly for a person without time facts", () => {
    const out = computeMonth(month([person({ terms: [monthly()], groupIds: [G_MONITOR] })]));
    expect(out.anomalies).toEqual([]);
  });
});
