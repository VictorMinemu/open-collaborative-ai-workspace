import { describe, expect, it } from "vitest";
import {
  computeMonth,
  HR_ENGINE_VERSION,
  HrEngineInput,
  type HrEnginePerson,
  type HrEngineRoute,
} from "./engine";
import type { HrMonthlyInputs, HrTerms } from "./schemas";

// ── Fixtures (fake ids, fake amounts) ───────────────────────────────────────────────────────────────────────────────

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const P = uuid(1);
const Q = uuid(2);
const S = uuid(3);
const R = uuid(101);
const INV = uuid(102);
const G = uuid(201);
const G_INV = uuid(202);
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
    ],
    routes: [route(R), route(INV, { kind: "invoice", payCurrency: "EUR" })],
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
