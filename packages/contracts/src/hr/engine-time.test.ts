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
});
