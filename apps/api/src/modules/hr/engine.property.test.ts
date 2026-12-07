/**
 * Phase 07.19 (D-20, D-27, PD-01): property tests for the pure HR month engine in `@ocw/contracts`. The snapshot
 * guarantee of D-27 (rebuild a month from `hr_months.snapshot` and get the same month) rests on these properties:
 * determinism, independence from array order and JSON round trips, exact sign symmetry and bounded proration error.
 * They live in apps/api because fast-check is already a devDependency of @ocw/api; no package is installed.
 */
import {
  addDays,
  computeMonth,
  daysInMonth,
  type FxQuote,
  HR_ENGINE_VERSION,
  type HrAdjustment,
  type HrEngineInput,
  HrEngineOutput,
  type HrEnginePerson,
  type HrEngineRoute,
  type HrMonthlyInputs,
  type HrQuantityEntry,
  type HrRaiseRule,
  type HrTerms,
} from "@ocw/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const ROUTES = [uuid(101), uuid(102), uuid(103)] as const;
const GROUPS = [uuid(201), uuid(202)] as const;
const CURRENCIES = ["USD", "EUR"] as const;
const AMOUNT = fc.integer({ min: 0, max: 1_000_000_000 });
const CREATED = ["2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z", "2026-01-01T00:02:00Z"] as const;

const periodArb = fc
  .record({ y: fc.integer({ min: 2020, max: 2035 }), m: fc.integer({ min: 1, max: 12 }) })
  .map(({ y, m }) => `${y}-${String(m).padStart(2, "0")}`);

const centiText = (c: number) => `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;
const quantityArb = fc.integer({ min: 0, max: 100_000 }).map(centiText);

/** Dates from about a year before the period to two weeks after it. */
const dateAround = (period: string) =>
  fc.integer({ min: -400, max: 45 }).map((o) => addDays(`${period}-01`, o));
const dayInside = (period: string) => fc.integer({ min: 0, max: daysInMonth(period) - 1 });

function entriesArb(period: string): fc.Arbitrary<HrQuantityEntry[]> {
  const last = daysInMonth(period) - 1;
  return fc.array(
    fc
      .record({
        start: dayInside(period),
        len: fc.integer({ min: 0, max: 10 }),
        quantity: quantityArb,
        km: fc.option(quantityArb, { nil: undefined }),
      })
      .map(({ start, len, quantity, km }) => ({
        from: addDays(`${period}-01`, start),
        to: addDays(`${period}-01`, Math.min(start + len, last)),
        quantity,
        ...(km === undefined ? {} : { km }),
      })),
    { maxLength: 3 },
  );
}

function inputsArb(period: string): fc.Arbitrary<Omit<HrMonthlyInputs, "personId"> | null> {
  return fc.option(
    fc.record({
      period: fc.constant(period),
      days: entriesArb(period),
      hours: entriesArb(period),
      units: entriesArb(period),
      absences: fc
        .uniqueArray(
          fc.record({ day: dayInside(period), kind: fc.constantFrom("vacation", "holiday", "sick") }),
          { selector: (a) => a.day, maxLength: 3 },
        )
        .map((list) => list.map(({ day, kind }) => ({ date: addDays(`${period}-01`, day), kind }))),
      missedDays: fc.option(fc.integer({ min: 0, max: 400 }).map(centiText), { nil: null }),
      invoice: fc.option(
        fc.record({
          amountMinor: fc.integer({ min: 1, max: 1_000_000_000 }),
          currency: fc.constantFrom(...CURRENCIES),
          attachmentId: fc.constant(null),
          note: fc.constant(""),
        }),
        { nil: null },
      ),
    }),
    { nil: null },
  );
}

function personArb(period: string) {
  return fc.record({
    startDate: fc.option(dateAround(period), { nil: null }),
    endDate: fc.option(dateAround(period), { nil: null }),
    groupIds: fc.subarray([...GROUPS]),
    terms: fc.array(
      fc.record({
        effectiveFrom: dateAround(period),
        basis: fc.constantFrom("monthly", "daily", "hourly", "per_unit", "invoice"),
        amount: AMOUNT,
        currency: fc.constantFrom(...CURRENCIES),
        routeId: fc.option(fc.constantFrom(...ROUTES), { nil: null }),
        perKm: fc.option(fc.integer({ min: 0, max: 1000 }), { nil: null }),
        paidVacations: fc.boolean(),
        paidHolidays: fc.boolean(),
        timePolicy: fc.option(fc.constantFrom("monitor", "deduct"), { nil: null }),
        createdAt: fc.constantFrom(...CREATED),
        correctsPrevious: fc.boolean(),
      }),
      { minLength: 1, maxLength: 4 },
    ),
    rules: fc.array(
      fc.record({
        onGroup: fc.boolean(),
        kind: fc.constantFrom("after_months", "every_months", "on_date"),
        months: fc.integer({ min: 1, max: 24 }),
        onDate: dateAround(period),
        amount: AMOUNT,
        delta: fc.integer({ min: 1, max: 1_000_000 }),
        currency: fc.constantFrom(...CURRENCIES),
        requiresApproval: fc.boolean(),
        disabled: fc.boolean(),
      }),
      { maxLength: 2 },
    ),
    inputs: inputsArb(period),
    adjustments: fc.array(
      fc.record({
        amountMinor: fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }).filter((a) => a !== 0),
        currency: fc.constantFrom(...CURRENCIES),
      }),
      { maxLength: 2 },
    ),
  });
}

type PersonDraft = ReturnType<typeof personArb> extends fc.Arbitrary<infer T> ? T : never;

function buildPerson(period: string, i: number, d: PersonDraft): HrEnginePerson {
  const personId = uuid(1 + i);
  const terms: HrTerms[] = d.terms.map((t, j) => ({
    id: uuid(10_000 + i * 100 + j),
    personId,
    effectiveFrom: t.effectiveFrom,
    basis: t.basis,
    amountMinor: t.basis === "invoice" ? null : t.amount,
    currency: t.currency,
    perKmMinor: t.basis === "per_unit" ? t.perKm : null,
    routeId: t.routeId,
    paidVacations: t.paidVacations,
    paidHolidays: t.paidHolidays,
    timePolicy: t.timePolicy,
    reason: "",
    corrects: t.correctsPrevious && j > 0 ? uuid(10_000 + i * 100 + j - 1) : null,
    fromRaiseRuleId: null,
    raiseStepOn: null,
    createdBy: null,
    createdByAgentId: null,
    createdAt: t.createdAt,
  }));
  const rules: HrRaiseRule[] = d.rules.map((r, j) => {
    const groupId = r.onGroup ? (d.groupIds[0] ?? null) : null;
    return {
      id: uuid(20_000 + i * 100 + j),
      personId: groupId === null ? personId : null,
      groupId,
      kind: r.kind,
      months: r.kind === "on_date" ? null : r.months,
      onDate: r.kind === "on_date" ? r.onDate : null,
      amountMinor: r.kind === "every_months" ? null : r.amount,
      deltaMinor: r.kind === "every_months" ? r.delta : null,
      currency: r.currency,
      levelName: null,
      requiresApproval: r.requiresApproval,
      supersedes: null,
      disabled: r.disabled,
      createdAt: CREATED[0],
    };
  });
  const adjustments: HrAdjustment[] = d.adjustments.map((a, j) => ({
    id: uuid(30_000 + i * 100 + j),
    personId,
    period,
    kind: "adjustment",
    amountMinor: a.amountMinor,
    currency: a.currency,
    reason: "Correction",
    correctsMonthId: null,
  }));
  const person: HrEnginePerson = {
    personId,
    startDate: d.startDate,
    endDate: d.endDate,
    groupIds: d.groupIds,
    terms,
    rules,
    inputs: d.inputs ? { ...d.inputs, personId } : null,
    adjustments,
  };
  return person;
}

const routeArb = fc.record({
  kind: fc.constantFrom("direct", "via_intermediary", "invoice"),
  payCurrency: fc.constantFrom(...CURRENCIES),
  fundingCurrency: fc.option(fc.constantFrom(...CURRENCIES), { nil: null }),
  commissionPercent: fc.constantFrom("0", "0.5", "1.25"),
  commissionFixedMinor: fc.integer({ min: 0, max: 500 }),
});

/** Realistic rates (0.5 … 2.0): a micro rate divides totals past the safe range, which throws `amount_overflow`. */
const quoteArb = fc.record({
  usdBase: fc.boolean(),
  rate: fc
    .integer({ min: 500_000, max: 2_000_000 })
    .map((r) => `${Math.floor(r / 1_000_000)}.${String(r % 1_000_000).padStart(6, "0")}`),
  day: fc.integer({ min: 1, max: 28 }),
});

const inputArb: fc.Arbitrary<HrEngineInput> = periodArb.chain((period) =>
  fc
    .record({
      people: fc.array(personArb(period), { minLength: 1, maxLength: 8 }),
      routes: fc.array(routeArb, { minLength: 1, maxLength: 3 }),
      groups: fc.tuple(
        fc.record({
          timePolicy: fc.constantFrom("monitor", "deduct"),
          defaultRouteId: fc.option(fc.constantFrom(...ROUTES), { nil: null }),
        }),
        fc.record({
          timePolicy: fc.constantFrom("monitor", "deduct"),
          defaultRouteId: fc.option(fc.constantFrom(...ROUTES), { nil: null }),
        }),
      ),
      quotes: fc.array(quoteArb, { maxLength: 2 }),
    })
    .map(({ people, routes, groups, quotes }) => ({
      engineVersion: HR_ENGINE_VERSION,
      period,
      people: people.map((d, i) => buildPerson(period, i, d)),
      groups: groups.map((g, i) => ({ groupId: GROUPS[i] as string, ...g })),
      routes: routes.map(
        (r, i): HrEngineRoute => ({
          routeId: ROUTES[i] as string,
          kind: r.kind,
          payCurrency: r.payCurrency,
          fundingCurrency: r.kind === "invoice" ? null : r.fundingCurrency,
          fxSource: r.kind === "invoice" || r.fundingCurrency === null ? null : "airwallex",
          commissionPercent: r.commissionPercent,
          commissionFixedMinor: r.commissionFixedMinor,
        }),
      ),
      quotes: quotes.map(
        (q, i): FxQuote => ({
          id: uuid(40_000 + i),
          base: q.usdBase ? "USD" : "EUR",
          quote: q.usdBase ? "EUR" : "USD",
          rate: q.rate,
          source: "airwallex",
          rateAt: `${period}-${String(q.day).padStart(2, "0")}T08:00:00Z`,
          label: `Airwallex, day ${q.day}`,
        }),
      ),
    })),
);

/** A seeded permutation (mulberry32), so a failing shuffle replays from fast-check's seed. */
function shuffler(seed: number): <T>(list: readonly T[]) => T[] {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return <T>(list: readonly T[]) => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(next() * (i + 1));
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  };
}

function shuffleInput(input: HrEngineInput, seed: number): HrEngineInput {
  const shuffle = shuffler(seed);
  return {
    ...input,
    people: shuffle(
      input.people.map((p) => ({
        ...p,
        groupIds: shuffle(p.groupIds),
        terms: shuffle(p.terms),
        rules: shuffle(p.rules),
        adjustments: shuffle(p.adjustments),
        inputs: p.inputs && {
          ...p.inputs,
          days: shuffle(p.inputs.days),
          hours: shuffle(p.inputs.hours),
          units: shuffle(p.inputs.units),
          absences: shuffle(p.inputs.absences),
        },
      })),
    ),
    groups: shuffle(input.groups),
    routes: shuffle(input.routes),
    quotes: shuffle(input.quotes),
  };
}

describe("HR engine properties", () => {
  it("is deterministic, independent of array order and stable across a JSON round trip", () => {
    fc.assert(
      fc.property(inputArb, fc.integer(), (input, seed) => {
        const out = computeMonth(input);
        expect(JSON.stringify(computeMonth(input))).toBe(JSON.stringify(out));
        expect(JSON.stringify(computeMonth(shuffleInput(input, seed)))).toBe(JSON.stringify(out));
        expect(computeMonth(JSON.parse(JSON.stringify(input)) as HrEngineInput)).toEqual(out);
      }),
    );
  });

  it("emits a valid output: safe integers only, and route totals only in currencies its lines carry", () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const out = HrEngineOutput.parse(computeMonth(input));
        for (const line of out.lines) expect(Number.isSafeInteger(line.amountMinor)).toBe(true);
        for (const route of out.routes) {
          const personLines = out.lines.filter((l) => l.routeId === route.routeId && l.personId !== null);
          const sums: Record<string, number> = {};
          for (const l of personLines) sums[l.currency] = (sums[l.currency] ?? 0) + l.amountMinor;
          expect(route.pay).toEqual(sums);
          expect(route.headcount).toBe(new Set(personLines.map((l) => l.personId)).size);
          if (route.funding) {
            expect(route.funding.totalMinor).toBe(
              route.funding.counterValueMinor + route.funding.commissionMinor,
            );
          }
        }
      }),
    );
  });

  it("negating every adjustment negates exactly its line", () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const negated: HrEngineInput = {
          ...input,
          people: input.people.map((p) => ({
            ...p,
            adjustments: p.adjustments.map((a) => ({ ...a, amountMinor: -a.amountMinor })),
          })),
        };
        const before = computeMonth(input).lines.filter((l) => l.source === "adjustment");
        const after = computeMonth(negated).lines.filter((l) => l.source === "adjustment");
        expect(after.map((l) => l.amountMinor)).toEqual(before.map((l) => -l.amountMinor));
        expect(after.map((l) => [l.personId, l.routeId, l.currency])).toEqual(
          before.map((l) => [l.personId, l.routeId, l.currency]),
        );
      }),
    );
  });

  it("prorated segments of one monthly amount sum to it within segments − 1 minor units", () => {
    fc.assert(
      fc.property(
        periodArb,
        AMOUNT,
        fc.uniqueArray(fc.integer({ min: 1, max: 27 }), { maxLength: 5 }),
        (period, amount, cuts) => {
          const personId = uuid(1);
          const starts = [
            "2019-01-01",
            ...[...cuts].sort((a, b) => a - b).map((c) => addDays(`${period}-01`, c)),
          ];
          const terms: HrTerms[] = starts.map((effectiveFrom, j) => ({
            id: uuid(10_000 + j),
            personId,
            effectiveFrom,
            basis: "monthly",
            amountMinor: amount,
            currency: "USD",
            perKmMinor: null,
            // Alternate routes so equal amounts still form separate segments.
            routeId: ROUTES[j % 2] as string,
            paidVacations: false,
            paidHolidays: false,
            timePolicy: null,
            reason: "",
            corrects: null,
            fromRaiseRuleId: null,
            raiseStepOn: null,
            createdBy: null,
            createdByAgentId: null,
            createdAt: CREATED[0],
          }));
          const route = (routeId: string): HrEngineRoute => ({
            routeId,
            kind: "direct",
            payCurrency: "USD",
            fundingCurrency: null,
            fxSource: null,
            commissionPercent: "0",
            commissionFixedMinor: 0,
          });
          const out = computeMonth({
            engineVersion: HR_ENGINE_VERSION,
            period,
            people: [
              {
                personId,
                startDate: "2019-01-01",
                endDate: null,
                groupIds: [],
                terms,
                rules: [],
                inputs: null,
                adjustments: [],
              },
            ],
            groups: [],
            routes: [route(ROUTES[0]), route(ROUTES[1])],
            quotes: [],
          });
          const segments = out.lines.length;
          expect(segments).toBe(cuts.length + 1);
          const sum = out.lines.reduce((total, l) => total + l.amountMinor, 0);
          expect(Math.abs(sum - amount)).toBeLessThanOrEqual(segments - 1);
        },
      ),
    );
  });
});

describe("HR engine property generator", () => {
  it("is not vacuous: samples reach every line kind and every funding outcome", () => {
    const kinds = new Set<string>();
    const statuses = new Set<string>();
    for (const input of fc.sample(inputArb, { numRuns: 300, seed: 7 })) {
      const out = computeMonth(input);
      for (const line of out.lines) kinds.add(line.kind);
      for (const route of out.routes) statuses.add(route.fundingStatus);
    }
    expect([...kinds].sort()).toEqual([
      "adjustment",
      "base",
      "commission",
      "counter_value",
      "deduction",
      "invoice",
    ]);
    expect([...statuses].sort()).toEqual(["none", "ok", "rate_missing"]);
  });
});
