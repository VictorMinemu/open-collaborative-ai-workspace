import { describe, expect, it } from "vitest";
import {
  computeMonth,
  HR_ENGINE_VERSION,
  HrEngineInput,
  type HrEnginePerson,
  type HrEngineRoute,
} from "./engine";
import type { FxQuote } from "./money";
import type { HrAdjustment, HrMonthlyInputs, HrRaiseRule, HrTerms } from "./schemas";

// ── Fixtures (fake ids, fake amounts) ───────────────────────────────────────────────────────────────────────────────

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const P = uuid(1);
const Q = uuid(2);
const S = uuid(3);
const R = uuid(101);
const INV = uuid(102);
const VIA = uuid(103);
const RE = uuid(104);
const G = uuid(201);
const G_INV = uuid(202);
const G_DEDUCT = uuid(203);
const QUOTE = uuid(301);
const CREATED = "2026-01-01T00:00:00Z";

let seq = 1000;
function nextId(): string {
  seq += 1;
  return uuid(seq);
}

function terms(personId: string, over: Partial<HrTerms> = {}): HrTerms {
  return {
    id: nextId(),
    personId,
    effectiveFrom: "2026-01-01",
    basis: "monthly",
    amountMinor: 124000,
    currency: "USD",
    perKmMinor: null,
    routeId: R,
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

function inputs(personId: string, period: string, over: Partial<HrMonthlyInputs> = {}): HrMonthlyInputs {
  return {
    personId,
    period,
    days: [],
    hours: [],
    units: [],
    absences: [],
    missedDays: null,
    invoice: null,
    ...over,
  };
}

function rule(over: Partial<HrRaiseRule> = {}): HrRaiseRule {
  return {
    id: nextId(),
    personId: P,
    groupId: null,
    kind: "after_months",
    months: 6,
    onDate: null,
    amountMinor: 130000,
    deltaMinor: null,
    currency: "USD",
    levelName: null,
    requiresApproval: false,
    supersedes: null,
    disabled: false,
    createdAt: CREATED,
    ...over,
  };
}

function adjustment(over: Partial<HrAdjustment> = {}): HrAdjustment {
  return {
    id: nextId(),
    personId: P,
    period: "2026-12",
    kind: "adjustment",
    amountMinor: 10000,
    currency: "USD",
    reason: "Extra hours",
    correctsMonthId: null,
    ...over,
  };
}

const AIRWALLEX: FxQuote = {
  id: QUOTE,
  base: "EUR",
  quote: "USD",
  rate: "1.087015",
  source: "airwallex",
  rateAt: "2026-12-24T08:00:00Z",
  label: "Airwallex, 24 Dec 2026 09:00",
};

function person(personId: string, over: Partial<HrEnginePerson> = {}): HrEnginePerson {
  return {
    personId,
    startDate: "2026-01-01",
    endDate: null,
    groupIds: [],
    terms: [],
    rules: [],
    inputs: null,
    adjustments: [],
    ...over,
  };
}

function route(routeId: string, over: Partial<HrEngineRoute> = {}): HrEngineRoute {
  return {
    routeId,
    kind: "direct",
    payCurrency: "USD",
    fundingCurrency: null,
    fxSource: null,
    commissionPercent: "0",
    commissionFixedMinor: 0,
    ...over,
  };
}

function month(period: string, people: HrEnginePerson[], over: Partial<HrEngineInput> = {}): HrEngineInput {
  return {
    engineVersion: HR_ENGINE_VERSION,
    period,
    people,
    groups: [
      { groupId: G, timePolicy: "monitor", defaultRouteId: R },
      { groupId: G_INV, timePolicy: "monitor", defaultRouteId: INV },
      { groupId: G_DEDUCT, timePolicy: "deduct", defaultRouteId: R },
    ],
    routes: [
      route(R),
      route(INV, { kind: "invoice", payCurrency: "EUR" }),
      route(RE, { payCurrency: "EUR" }),
      route(VIA, {
        kind: "via_intermediary",
        fundingCurrency: "EUR",
        fxSource: "airwallex",
        commissionPercent: "0.5",
      }),
    ],
    quotes: [],
    ...over,
  };
}

// ── Task 1: the tracer month ────────────────────────────────────────────────────────────────────────────────────────

describe("computeMonth: a monthly person on a direct route", () => {
  it("pays the full monthly amount as one line and totals the route", () => {
    const out = computeMonth(month("2026-12", [person(P, { terms: [terms(P)] })]));
    expect(out.period).toBe("2026-12");
    expect(out.lines).toEqual([
      {
        personId: P,
        routeId: R,
        kind: "base",
        amountMinor: 124000,
        currency: "USD",
        breakdown: "1,240.00 USD monthly",
        source: "terms",
      },
    ]);
    expect(out.routes).toEqual([
      {
        routeId: R,
        kind: "direct",
        headcount: 1,
        pay: { USD: 124000 },
        funding: null,
        fundingStatus: "none",
      },
    ]);
    expect(out.anomalies).toEqual([]);
    expect(out.withoutTerms).toEqual([]);
    expect(out.dueSteps).toEqual([]);
  });

  it("uses the group's default route when the terms name none", () => {
    const out = computeMonth(
      month("2026-12", [person(P, { groupIds: [G], terms: [terms(P, { routeId: null })] })]),
    );
    expect(out.lines.map((l) => l.routeId)).toEqual([R]);
    expect(out.anomalies).toEqual([]);
  });

  it("reports no_route and leaves the line unrouted when neither terms nor groups name a route", () => {
    const out = computeMonth(month("2026-12", [person(P, { terms: [terms(P, { routeId: null })] })]));
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]?.routeId).toBeNull();
    expect(out.anomalies).toEqual([{ code: "no_route", personId: P, routeId: null }]);
    expect(out.routes).toEqual([]);
  });
});

describe("computeMonth: nothing is invented for people without terms", () => {
  it("lists a person without terms on a direct route with a no_terms anomaly and no line", () => {
    const out = computeMonth(month("2026-12", [person(Q, { groupIds: [G] })]));
    expect(out.withoutTerms).toEqual([Q]);
    expect(out.anomalies).toEqual([{ code: "no_terms", personId: Q, routeId: R }]);
    expect(out.lines).toEqual([]);
    expect(out.routes).toEqual([]);
  });

  it("pays an invoice external the entered invoice amount", () => {
    const out = computeMonth(
      month("2026-12", [
        person(S, {
          groupIds: [G_INV],
          inputs: inputs(S, "2026-12", {
            invoice: { amountMinor: 120000, currency: "EUR", attachmentId: null, note: "" },
          }),
        }),
      ]),
    );
    expect(out.lines).toEqual([
      {
        personId: S,
        routeId: INV,
        kind: "invoice",
        amountMinor: 120000,
        currency: "EUR",
        breakdown: "Invoice 1,200.00 EUR",
        source: "invoice",
      },
    ]);
    expect(out.withoutTerms).toEqual([]);
    expect(out.anomalies).toEqual([]);
    expect(out.routes).toEqual([
      {
        routeId: INV,
        kind: "invoice",
        headcount: 1,
        pay: { EUR: 120000 },
        funding: null,
        fundingStatus: "none",
      },
    ]);
  });

  it("reports invoice_missing when the invoice external has no invoice for the month", () => {
    const out = computeMonth(month("2026-12", [person(S, { groupIds: [G_INV] })]));
    expect(out.lines).toEqual([]);
    expect(out.anomalies).toEqual([{ code: "invoice_missing", personId: S, routeId: INV }]);
    expect(out.withoutTerms).toEqual([]);
  });

  it("skips a person not employed in the period", () => {
    const out = computeMonth(
      month("2026-12", [
        person(P, { startDate: "2027-01-01", terms: [terms(P, { effectiveFrom: "2027-01-01" })] }),
      ]),
    );
    expect(out.lines).toEqual([]);
    expect(out.anomalies).toEqual([]);
    expect(out.withoutTerms).toEqual([]);
  });
});

describe("HrEngineInput", () => {
  it("is strict and refuses another engine version or foreign rows", () => {
    const ok = month("2026-12", [person(P, { terms: [terms(P)] })]);
    expect(HrEngineInput.safeParse(ok).success).toBe(true);
    expect(HrEngineInput.safeParse({ ...ok, engineVersion: 2 }).success).toBe(false);
    expect(HrEngineInput.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(HrEngineInput.safeParse(month("2026-12", [person(P, { terms: [terms(Q)] })])).success).toBe(false);
    expect(HrEngineInput.safeParse(month("2026-12", [person(P), person(P)])).success).toBe(false);
  });
});

// ── Task 2: every basis, proration, raise rules, adjustments, FX and commission ──────────────────────────────────────

const base = (amountMinor: number, breakdown: string, over: Record<string, unknown> = {}) => ({
  personId: P,
  routeId: R,
  kind: "base",
  amountMinor,
  currency: "USD",
  breakdown,
  source: "terms",
  ...over,
});

describe("computeMonth: monthly proration by calendar days", () => {
  it("splits a mid-month change into two prorated lines", () => {
    const out = computeMonth(
      month("2026-01", [
        person(P, {
          startDate: "2025-01-01",
          terms: [
            terms(P, { effectiveFrom: "2025-06-01", amountMinor: 100000 }),
            terms(P, { effectiveFrom: "2026-01-11", amountMinor: 120000 }),
          ],
        }),
      ]),
    );
    expect(out.lines).toEqual([
      base(32258, "10/31 days × 1,000.00 USD"),
      base(81290, "21/31 days × 1,200.00 USD"),
    ]);
    expect(out.routes[0]?.pay).toEqual({ USD: 113548 });
  });

  it("prorates a start and an end inside the month", () => {
    const started = computeMonth(
      month("2026-01", [
        person(P, {
          startDate: "2026-01-15",
          terms: [terms(P, { effectiveFrom: "2026-01-15", amountMinor: 100000 })],
        }),
      ]),
    );
    expect(started.lines).toEqual([base(54839, "17/31 days × 1,000.00 USD")]);
    const ended = computeMonth(
      month("2026-01", [
        person(P, {
          startDate: "2025-01-01",
          endDate: "2026-01-10",
          terms: [terms(P, { effectiveFrom: "2025-01-01", amountMinor: 100000 })],
        }),
      ]),
    );
    expect(ended.lines).toEqual([base(32258, "10/31 days × 1,000.00 USD")]);
  });

  it("ignores a terms row named in another row's corrects", () => {
    const wrong = terms(P, { effectiveFrom: "2026-01-11", amountMinor: 999900 });
    const out = computeMonth(
      month("2026-01", [
        person(P, {
          terms: [
            terms(P, { amountMinor: 100000 }),
            wrong,
            terms(P, { effectiveFrom: "2026-01-11", amountMinor: 120000, corrects: wrong.id }),
          ],
        }),
      ]),
    );
    expect(out.lines.map((l) => l.amountMinor)).toEqual([32258, 81290]);
  });
});

describe("computeMonth: daily, hourly and per-unit terms", () => {
  const daily = (over: Partial<HrTerms> = {}) =>
    terms(P, { basis: "daily", amountMinor: 7000, currency: "EUR", routeId: RE, ...over });
  const twoVacationDays = [
    { date: "2026-01-05", kind: "vacation" as const },
    { date: "2026-01-06", kind: "vacation" as const },
  ];

  it("pays worked days plus paid vacation days at the daily rate", () => {
    const out = computeMonth(
      month("2026-01", [
        person(P, {
          terms: [daily({ paidVacations: true })],
          inputs: inputs(P, "2026-01", {
            days: [{ from: "2026-01-01", to: "2026-01-31", quantity: "20" }],
            absences: twoVacationDays,
          }),
        }),
      ]),
    );
    expect(out.lines).toEqual([
      base(154000, "20 days × 70.00 + 2 paid vacation days × 70.00 EUR", {
        routeId: RE,
        currency: "EUR",
        source: "input",
      }),
    ]);
  });

  it("does not pay vacation days without paidVacations", () => {
    const out = computeMonth(
      month("2026-01", [
        person(P, {
          terms: [daily()],
          inputs: inputs(P, "2026-01", {
            days: [{ from: "2026-01-01", to: "2026-01-31", quantity: "20" }],
            absences: twoVacationDays,
          }),
        }),
      ]),
    );
    expect(out.lines.map((l) => [l.amountMinor, l.breakdown])).toEqual([[140000, "20 days × 70.00 EUR"]]);
  });

  it("values each entry at the rate in force and refuses an entry spanning a rate change", () => {
    const rows = [daily(), daily({ effectiveFrom: "2026-01-16", amountMinor: 7500 })];
    const split = computeMonth(
      month("2026-01", [
        person(P, {
          terms: rows,
          inputs: inputs(P, "2026-01", {
            days: [
              { from: "2026-01-16", to: "2026-01-31", quantity: "12" },
              { from: "2026-01-01", to: "2026-01-15", quantity: "10" },
            ],
          }),
        }),
      ]),
    );
    expect(split.lines.map((l) => [l.amountMinor, l.breakdown])).toEqual([
      [160000, "10 days × 70.00 + 12 days × 75.00 EUR"],
    ]);
    const spanning = computeMonth(
      month("2026-01", [
        person(P, {
          terms: rows,
          inputs: inputs(P, "2026-01", { days: [{ from: "2026-01-01", to: "2026-01-31", quantity: "22" }] }),
        }),
      ]),
    );
    expect(spanning.lines).toEqual([]);
    expect(spanning.anomalies).toEqual([{ code: "hours_span_rate_change", personId: P, routeId: RE }]);
  });

  it("sums hourly products exactly and rounds once", () => {
    const hourly = (over: Partial<HrTerms> = {}) => terms(P, { basis: "hourly", amountMinor: 300, ...over });
    const out = computeMonth(
      month("2026-01", [
        person(P, {
          terms: [hourly(), hourly({ effectiveFrom: "2026-01-16", amountMinor: 500 })],
          inputs: inputs(P, "2026-01", {
            hours: [
              { from: "2026-01-01", to: "2026-01-15", quantity: "54" },
              { from: "2026-01-16", to: "2026-01-31", quantity: "58" },
            ],
          }),
        }),
      ]),
    );
    expect(out.lines.map((l) => [l.amountMinor, l.breakdown])).toEqual([
      [45200, "54 h × 3.00 + 58 h × 5.00 USD"],
    ]);
    const half = computeMonth(
      month("2026-01", [
        person(P, {
          terms: [hourly({ amountMinor: 333 })],
          inputs: inputs(P, "2026-01", {
            hours: [{ from: "2026-01-01", to: "2026-01-31", quantity: "37.50" }],
          }),
        }),
      ]),
    );
    expect(half.lines.map((l) => [l.amountMinor, l.breakdown])).toEqual([[12488, "37.5 h × 3.33 USD"]]);
  });

  it("pays units and kilometres", () => {
    const out = computeMonth(
      month("2026-01", [
        person(P, {
          terms: [
            terms(P, { basis: "per_unit", amountMinor: 2500, perKmMinor: 19, currency: "EUR", routeId: RE }),
          ],
          inputs: inputs(P, "2026-01", {
            units: [
              { from: "2026-01-01", to: "2026-01-15", quantity: "7", km: "200" },
              { from: "2026-01-16", to: "2026-01-31", quantity: "5", km: "140" },
            ],
          }),
        }),
      ]),
    );
    expect(out.lines.map((l) => [l.amountMinor, l.breakdown])).toEqual([
      [36460, "12 units × 25.00 + 340 km × 0.19 EUR"],
    ]);
  });

  it("reports input_missing and invents nothing when a quantity basis has no entries", () => {
    for (const basis of ["daily", "hourly", "per_unit"] as const) {
      const out = computeMonth(
        month("2026-01", [person(P, { terms: [terms(P, { basis, amountMinor: 1000 })] })]),
      );
      expect(out.lines).toEqual([]);
      expect(out.anomalies).toEqual([{ code: "input_missing", personId: P, routeId: R }]);
    }
  });
});

describe("computeMonth: time policy on monthly terms", () => {
  const missed = (groupIds: string[], over: Partial<HrTerms> = {}) =>
    computeMonth(
      month("2026-01", [
        person(P, {
          groupIds,
          terms: [terms(P, { amountMinor: 100000, ...over })],
          inputs: inputs(P, "2026-01", { missedDays: "2" }),
        }),
      ]),
    );

  it("deducts missed days under deduct", () => {
    expect(missed([G_DEDUCT]).lines).toEqual([
      base(100000, "1,000.00 USD monthly"),
      base(-6452, "2 missed days × 1,000.00 USD / 31 days", { kind: "deduction", source: "input" }),
    ]);
  });

  it("never changes pay under monitor (group or terms override)", () => {
    expect(missed([G]).lines.map((l) => l.amountMinor)).toEqual([100000]);
    expect(missed([G_DEDUCT], { timePolicy: "monitor" }).lines.map((l) => l.amountMinor)).toEqual([100000]);
  });
});

describe("computeMonth: raise rules", () => {
  const raised = (r: HrRaiseRule, extra: HrTerms[] = []) =>
    computeMonth(
      month("2026-12", [
        person(P, {
          startDate: "2026-06-15",
          terms: [terms(P, { effectiveFrom: "2026-06-15" }), ...extra],
          rules: [r],
        }),
      ]),
    );

  it("applies a non-gated step from its date and reports it as applied", () => {
    const r = rule({ levelName: "Worker" });
    const out = raised(r);
    expect(out.lines).toEqual([
      base(56000, "14/31 days × 1,240.00 USD"),
      base(71290, "17/31 days × 1,300.00 USD", { source: "raise" }),
    ]);
    expect(out.dueSteps).toEqual([
      {
        personId: P,
        ruleId: r.id,
        effectiveOn: "2026-12-15",
        levelName: "Worker",
        amountMinor: 130000,
        currency: "USD",
        requiresApproval: false,
        applied: true,
      },
    ]);
    expect(out.anomalies).toEqual([]);
  });

  it("never applies a gated step: it waits in dueSteps with a raise_due anomaly", () => {
    const r = rule({ levelName: "Expert", requiresApproval: true });
    const out = raised(r);
    expect(out.lines).toEqual([base(124000, "1,240.00 USD monthly")]);
    expect(out.dueSteps).toEqual([
      {
        personId: P,
        ruleId: r.id,
        effectiveOn: "2026-12-15",
        levelName: "Expert",
        amountMinor: 130000,
        currency: "USD",
        requiresApproval: true,
        applied: false,
      },
    ]);
    expect(out.anomalies).toEqual([{ code: "raise_due", personId: P, routeId: null }]);
  });

  it("keeps a gated step from an earlier month pending until someone approves it", () => {
    const r = rule({ months: 5, requiresApproval: true });
    const out = raised(r);
    expect(out.dueSteps.map((s) => [s.effectiveOn, s.applied])).toEqual([["2026-11-15", false]]);
    expect(out.anomalies).toEqual([{ code: "raise_due", personId: P, routeId: null }]);
  });

  it("applies an approved gated step through its approval terms row", () => {
    const r = rule({ requiresApproval: true });
    const approval = terms(P, {
      effectiveFrom: "2026-12-15",
      amountMinor: 130000,
      fromRaiseRuleId: r.id,
      raiseStepOn: "2026-12-15",
    });
    const out = raised(r, [approval]);
    expect(out.lines.map((l) => [l.amountMinor, l.breakdown])).toEqual([
      [56000, "14/31 days × 1,240.00 USD"],
      [71290, "17/31 days × 1,300.00 USD"],
    ]);
    expect(out.dueSteps.map((s) => [s.effectiveOn, s.applied, s.requiresApproval])).toEqual([
      ["2026-12-15", true, true],
    ]);
    expect(out.anomalies).toEqual([]);
  });

  it("adds every-N-months deltas on top of the base", () => {
    const out = computeMonth(
      month("2026-12", [
        person(P, {
          terms: [terms(P, { amountMinor: 100000 })],
          rules: [rule({ kind: "every_months", months: 3, amountMinor: null, deltaMinor: 5000 })],
        }),
      ]),
    );
    expect(out.lines).toEqual([base(115000, "1,150.00 USD monthly", { source: "raise" })]);
    expect(out.dueSteps).toEqual([]);
  });

  it("applies group rules and ignores disabled and superseded ones", () => {
    const old = rule({ personId: null, groupId: G, kind: "on_date", months: null, onDate: "2026-12-01" });
    const out = computeMonth(
      month("2026-12", [
        person(P, {
          groupIds: [G],
          terms: [terms(P)],
          rules: [
            old,
            rule({
              kind: "on_date",
              months: null,
              onDate: "2026-12-01",
              amountMinor: 999900,
              disabled: true,
            }),
            rule({
              personId: null,
              groupId: G,
              kind: "on_date",
              months: null,
              onDate: "2026-12-01",
              amountMinor: 125000,
              supersedes: old.id,
            }),
          ],
        }),
      ]),
    );
    expect(out.lines.map((l) => [l.amountMinor, l.breakdown])).toEqual([[125000, "1,250.00 USD monthly"]]);
  });

  it("ignores a rule in another currency with raise_currency_mismatch", () => {
    const out = computeMonth(
      month("2026-12", [
        person(P, {
          terms: [terms(P)],
          rules: [rule({ kind: "on_date", months: null, onDate: "2026-12-01", currency: "EUR" })],
        }),
      ]),
    );
    expect(out.lines.map((l) => l.amountMinor)).toEqual([124000]);
    expect(out.anomalies).toEqual([{ code: "raise_currency_mismatch", personId: P, routeId: null }]);
    expect(out.dueSteps).toEqual([]);
  });
});

describe("computeMonth: adjustments", () => {
  it("adds signed adjustment lines on the person's route", () => {
    const out = computeMonth(
      month("2026-12", [
        person(P, {
          terms: [terms(P)],
          adjustments: [
            adjustment(),
            adjustment({ kind: "deduction", amountMinor: -2500, reason: "Advance" }),
            adjustment({ kind: "bonus", amountMinor: 5000, reason: "Year end" }),
          ],
        }),
      ]),
    );
    expect(out.lines.slice(1)).toEqual([
      base(10000, "Adjustment for 2026-12: Extra hours", { kind: "adjustment", source: "adjustment" }),
      base(-2500, "Deduction for 2026-12: Advance", { kind: "deduction", source: "adjustment" }),
      base(5000, "Bonus for 2026-12: Year end", { kind: "bonus", source: "adjustment" }),
    ]);
    expect(out.routes[0]?.pay).toEqual({ USD: 136500 });
  });
});

describe("computeMonth: FX counter-value and commission", () => {
  const viaMonth = (quotes: FxQuote[], routeOver: Partial<HrEngineRoute> = {}) => {
    const input = month(
      "2026-12",
      [person(P, { terms: [terms(P, { amountMinor: 826450, routeId: VIA })] })],
      {
        quotes,
      },
    );
    input.routes = input.routes.map((r) => (r.routeId === VIA ? { ...r, ...routeOver } : r));
    return computeMonth(input);
  };
  const counter = "8,264.50 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00) = 7,602.93 EUR";

  it("converts the route's pay total once with the frozen quote and reports the commission apart", () => {
    const out = viaMonth([AIRWALLEX]);
    expect(out.lines.slice(1)).toEqual([
      {
        personId: null,
        routeId: VIA,
        kind: "counter_value",
        amountMinor: 760293,
        currency: "EUR",
        breakdown: counter,
        source: "fx",
      },
      {
        personId: null,
        routeId: VIA,
        kind: "commission",
        amountMinor: 3801,
        currency: "EUR",
        breakdown: "0.5 % × 7,602.93 EUR = 38.01 EUR",
        source: "commission",
      },
    ]);
    expect(out.routes).toEqual([
      {
        routeId: VIA,
        kind: "via_intermediary",
        headcount: 1,
        pay: { USD: 826450 },
        funding: {
          currency: "EUR",
          counterValueMinor: 760293,
          commissionMinor: 3801,
          totalMinor: 764094,
          quoteId: QUOTE,
          breakdown: [counter, "0.5 % × 7,602.93 EUR = 38.01 EUR"],
        },
        fundingStatus: "ok",
      },
    ]);
  });

  it("adds a fixed commission part before the total", () => {
    const out = viaMonth([AIRWALLEX], { commissionFixedMinor: 200 });
    expect(out.routes[0]?.funding?.breakdown[1]).toBe("0.5 % × 7,602.93 EUR + 2.00 EUR = 40.01 EUR");
    expect(out.routes[0]?.funding?.totalMinor).toBe(764294);
  });

  it("multiplies when the pay currency is the quote's base", () => {
    const out = viaMonth([
      { ...AIRWALLEX, base: "USD", quote: "EUR", rate: "0.92", label: "ECB, 24 Dec 2026" },
    ]);
    expect(out.routes[0]?.funding?.breakdown[0]).toBe(
      "8,264.50 USD × 0.92 (USD/EUR, ECB, 24 Dec 2026) = 7,603.34 EUR",
    );
  });

  it("uses the latest quote for the pair when several are given", () => {
    const older = { ...AIRWALLEX, id: uuid(302), rate: "1.2", rateAt: "2026-12-20T08:00:00Z" };
    const out = viaMonth([older, AIRWALLEX]);
    expect(out.routes[0]?.funding?.quoteId).toBe(QUOTE);
  });

  it("funds a via route paid in its own funding currency: the pay total plus the commission, no FX (CR-02)", () => {
    const out = viaMonth([], { fundingCurrency: "USD", fxSource: null, commissionFixedMinor: 200 });
    const commission = "0.5 % × 8,264.50 USD + 2.00 USD = 43.32 USD";
    // No counter-value (FX) line: only the commission follows the person's line.
    expect(out.lines.slice(1)).toEqual([
      {
        personId: null,
        routeId: VIA,
        kind: "commission",
        amountMinor: 4332,
        currency: "USD",
        breakdown: commission,
        source: "commission",
      },
    ]);
    expect(out.routes).toEqual([
      {
        routeId: VIA,
        kind: "via_intermediary",
        headcount: 1,
        pay: { USD: 826450 },
        funding: {
          currency: "USD",
          counterValueMinor: 826450,
          commissionMinor: 4332,
          totalMinor: 830782,
          quoteId: null,
          breakdown: ["Pay total 8,264.50 USD, no conversion", commission],
        },
        fundingStatus: "ok",
      },
    ]);
    expect(out.anomalies).toEqual([]);
  });

  it("funds a same-currency via route without a commission as the pay total alone (CR-02)", () => {
    const out = viaMonth([], { fundingCurrency: "USD", fxSource: null, commissionPercent: "0" });
    expect(out.lines.map((l) => l.kind)).toEqual(["base"]);
    expect(out.routes[0]?.funding).toEqual({
      currency: "USD",
      counterValueMinor: 826450,
      commissionMinor: 0,
      totalMinor: 826450,
      quoteId: null,
      breakdown: ["Pay total 8,264.50 USD, no conversion"],
    });
    expect(out.routes[0]?.fundingStatus).toBe("ok");
  });

  it("leaves the funding open with fx_missing when no quote exists", () => {
    const out = viaMonth([]);
    expect(out.lines.map((l) => l.kind)).toEqual(["base"]);
    expect(out.routes[0]?.funding).toBeNull();
    expect(out.routes[0]?.fundingStatus).toBe("rate_missing");
    expect(out.anomalies).toEqual([{ code: "fx_missing", personId: null, routeId: VIA }]);
  });

  it("reports the build's route issues (a rejected rate, nobody to ask) as the route's anomalies", () => {
    const input = month(
      "2026-12",
      [person(P, { terms: [terms(P, { amountMinor: 826450, routeId: VIA })] })],
      {
        routeIssues: [
          { routeId: VIA, code: "route_no_payer" },
          { routeId: VIA, code: "fx_deviation" },
          // A route without pay this month reports nothing.
          { routeId: RE, code: "fx_deviation" },
        ],
      },
    );
    const out = computeMonth(input);
    expect(out.routes[0]?.fundingStatus).toBe("rate_missing");
    expect(out.anomalies).toEqual([
      { code: "fx_missing", personId: null, routeId: VIA },
      { code: "route_no_payer", personId: null, routeId: VIA },
      { code: "fx_deviation", personId: null, routeId: VIA },
    ]);
    // Same facts in another order, same output.
    expect(computeMonth({ ...input, routeIssues: [...(input.routeIssues ?? [])].reverse() })).toEqual(out);
  });

  it("refuses a route issue for a route outside the snapshot, or twice the same", () => {
    const base = month("2026-12", []);
    expect(
      HrEngineInput.safeParse({ ...base, routeIssues: [{ routeId: uuid(999), code: "fx_deviation" }] })
        .success,
    ).toBe(false);
    expect(
      HrEngineInput.safeParse({
        ...base,
        routeIssues: [
          { routeId: VIA, code: "fx_deviation" },
          { routeId: VIA, code: "fx_deviation" },
        ],
      }).success,
    ).toBe(false);
    expect(
      HrEngineInput.safeParse({ ...base, routeIssues: [{ routeId: VIA, code: "no_terms" }] }).success,
    ).toBe(false);
  });
});

describe("computeMonth: totals per currency", () => {
  it("never sums currencies and flags a person paid in another currency than the route's", () => {
    const out = computeMonth(
      month("2026-12", [
        person(P, { terms: [terms(P)] }),
        person(Q, { terms: [terms(Q, { currency: "EUR", amountMinor: 90000 })] }),
      ]),
    );
    expect(out.routes).toEqual([
      {
        routeId: R,
        kind: "direct",
        headcount: 2,
        pay: { USD: 124000, EUR: 90000 },
        funding: null,
        fundingStatus: "none",
      },
    ]);
    expect(out.anomalies).toEqual([{ code: "currency_mismatch", personId: Q, routeId: R }]);
    expect(out.lines.map((l) => l.currency)).toEqual(["USD", "EUR"]);
  });
});
