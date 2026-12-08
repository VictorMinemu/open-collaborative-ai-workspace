import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HrAdjustmentCreate,
  HrBuildRequest,
  HrChange,
  HrGroupCreate,
  HrGroupPatch,
  HrHistory,
  HrInputsParams,
  HrInputsPut,
  HrLog,
  HrLogEntry,
  HrManager,
  HrManagers,
  HrManualRateCreate,
  HrMonthProgress,
  HrMonthView,
  HrPayRouteCreate,
  HrPayRoutePatch,
  HrPersonCreate,
  HrPersonGroupsPut,
  HrPersonPatch,
  HrRaiseRuleCreate,
  HrRaiseRuleQuery,
  HrSettings,
  HrSettingsPatch,
  HrSetupRequest,
  HrTermsCreate,
  IsoDate,
  Period,
  TimeOfDay,
} from "./schemas";

const ID = {
  a: "0197a1b2-0000-7000-8000-000000000001",
  b: "0197a1b2-0000-7000-8000-000000000002",
  c: "0197a1b2-0000-7000-8000-000000000003",
  d: "0197a1b2-0000-7000-8000-000000000004",
  e: "0197a1b2-0000-7000-8000-000000000005",
} as const;
const HASH = "a".repeat(64);
const AT = "2031-01-24T08:00:00.000Z";

const viaRoute = {
  name: "Provider",
  kind: "via_intermediary",
  payerUserId: ID.a,
  intermediaryUserId: ID.b,
  payCurrency: "USD",
  fundingCurrency: "EUR",
  fxSource: "airwallex",
  commissionPercent: "0.5",
  payByDay: 28,
};

describe("scalars", () => {
  it("Period, IsoDate and TimeOfDay accept only real values", () => {
    expect(Period.safeParse("2031-01").success).toBe(true);
    expect(Period.safeParse("2031-13").success).toBe(false);
    expect(Period.safeParse("2031-1").success).toBe(false);
    expect(IsoDate.safeParse("2028-02-29").success).toBe(true);
    expect(IsoDate.safeParse("2026-13-01").success).toBe(false);
    expect(IsoDate.safeParse("2026-02-30").success).toBe(false);
    expect(TimeOfDay.safeParse("09:00").success).toBe(true);
    expect(TimeOfDay.safeParse("24:00").success).toBe(false);
    expect(TimeOfDay.safeParse("9:00").success).toBe(false);
  });
});

describe("HrPayRouteCreate", () => {
  it("accepts the preset-A shape with payer and intermediary ids", () => {
    const parsed = HrPayRouteCreate.parse(viaRoute);
    expect(parsed.commissionFixedMinor).toBe(0);
    expect(
      HrPayRouteCreate.safeParse({ name: "Spain direct", kind: "direct", payCurrency: "EUR", payByDay: 28 })
        .success,
    ).toBe(true);
  });

  it.each([
    ["via_intermediary without fundingCurrency", { ...viaRoute, fundingCurrency: null }],
    ["a different fundingCurrency without fxSource", { ...viaRoute, fxSource: null }],
    [
      "an invoice route with fxSource",
      { name: "Invoices", kind: "invoice", payCurrency: "EUR", fxSource: "ecb", payByDay: 28 },
    ],
    [
      "an intermediary on a direct route",
      { ...viaRoute, kind: "direct", fundingCurrency: null, fxSource: null },
    ],
    ["payByDay 29", { ...viaRoute, payByDay: 29 }],
    ["commissionPercent 0.5000001", { ...viaRoute, commissionPercent: "0.5000001" }],
    ["a negative fixed commission", { ...viaRoute, commissionFixedMinor: -1 }],
    ["an unknown key", { ...viaRoute, iban: "x" }],
  ])("refuses %s", (_label, body) => {
    expect(HrPayRouteCreate.safeParse(body).success).toBe(false);
  });

  it("a patch never changes the kind and needs at least one field", () => {
    expect(HrPayRoutePatch.safeParse({ payByDay: 25 }).success).toBe(true);
    expect(HrPayRoutePatch.safeParse({ archived: true }).success).toBe(true);
    expect(HrPayRoutePatch.safeParse({ kind: "direct" }).success).toBe(false);
    expect(HrPayRoutePatch.safeParse({}).success).toBe(false);
  });
});

describe("HrTermsCreate", () => {
  const monthly = {
    effectiveFrom: "2031-01-01",
    basis: "monthly",
    amountMinor: 124000,
    currency: "USD",
    reason: "Hired",
  };

  it("accepts a monthly row and an invoice row without amount", () => {
    expect(HrTermsCreate.safeParse(monthly).success).toBe(true);
    const invoice = HrTermsCreate.parse({ effectiveFrom: "2031-01-01", basis: "invoice", currency: "EUR" });
    expect(invoice.amountMinor ?? null).toBeNull();
    expect(invoice.paidVacations).toBe(false);
  });

  it.each([
    ["monthly without amountMinor", { ...monthly, amountMinor: undefined }],
    ["invoice with amountMinor", { ...monthly, basis: "invoice" }],
    ["effectiveFrom 2026-13-01", { ...monthly, effectiveFrom: "2026-13-01" }],
    ["an unknown key", { ...monthly, salary: 1 }],
    ["a 301-character reason", { ...monthly, reason: "x".repeat(301) }],
    ["perKmMinor outside per_unit", { ...monthly, perKmMinor: 19 }],
    ["a negative amount", { ...monthly, amountMinor: -1 }],
  ])("refuses %s", (_label, body) => {
    expect(HrTermsCreate.safeParse(body).success).toBe(false);
  });
});

describe("HrRaiseRuleCreate", () => {
  it("accepts one rule per kind with its fields", () => {
    expect(
      HrRaiseRuleCreate.safeParse({
        groupId: ID.a,
        kind: "after_months",
        months: 3,
        amountMinor: 100000,
        currency: "USD",
        levelName: "Apprentice",
      }).success,
    ).toBe(true);
    expect(
      HrRaiseRuleCreate.safeParse({
        personId: ID.a,
        kind: "every_months",
        months: 12,
        deltaMinor: 5000,
        currency: "USD",
      }).success,
    ).toBe(true);
    expect(
      HrRaiseRuleCreate.safeParse({
        personId: ID.a,
        kind: "on_date",
        onDate: "2031-06-01",
        amountMinor: 130000,
        currency: "USD",
        requiresApproval: true,
      }).success,
    ).toBe(true);
  });

  it.each([
    ["neither person nor group", { kind: "every_months", months: 12, deltaMinor: 5000, currency: "USD" }],
    [
      "both person and group",
      { personId: ID.a, groupId: ID.b, kind: "every_months", months: 12, deltaMinor: 5000, currency: "USD" },
    ],
    [
      "every_months without deltaMinor",
      { personId: ID.a, kind: "every_months", months: 12, currency: "USD" },
    ],
    [
      "every_months without months",
      { personId: ID.a, kind: "every_months", deltaMinor: 5000, currency: "USD" },
    ],
    ["on_date without onDate", { personId: ID.a, kind: "on_date", amountMinor: 1, currency: "USD" }],
    [
      "on_date without amountMinor",
      { personId: ID.a, kind: "on_date", onDate: "2031-06-01", currency: "USD" },
    ],
    [
      "after_months without months",
      { personId: ID.a, kind: "after_months", amountMinor: 1, currency: "USD" },
    ],
  ])("refuses %s", (_label, body) => {
    expect(HrRaiseRuleCreate.safeParse(body).success).toBe(false);
  });
});

describe("HrInputsPut", () => {
  const entry = { from: "2031-01-01", to: "2031-01-31", quantity: "22" };

  it("accepts dated quantity entries, absences and missed days", () => {
    const parsed = HrInputsPut.parse({
      days: [entry],
      hours: [{ from: "2031-01-01", to: "2031-01-15", quantity: "54" }],
      units: [{ from: "2031-01-01", to: "2031-01-31", quantity: "12", km: "340" }],
      absences: [{ date: "2031-01-06", kind: "holiday" }],
      missedDays: "2",
    });
    expect(parsed.invoice).toBeNull();
    expect(HrInputsPut.parse({}).days).toEqual([]);
  });

  it.each([
    ["an entry whose to precedes from", { days: [{ ...entry, from: "2031-01-10", to: "2031-01-09" }] }],
    ["a quantity 1.234", { days: [{ ...entry, quantity: "1.234" }] }],
    ["32 day entries", { days: Array.from({ length: 32 }, () => entry) }],
    ['a missedDays "-1"', { missedDays: "-1" }],
    [
      "the same absence day twice",
      {
        absences: [
          { date: "2031-01-06", kind: "sick" },
          { date: "2031-01-06", kind: "personal" },
        ],
      },
    ],
    ["a zero invoice", { invoice: { amountMinor: 0, currency: "EUR", attachmentId: null, note: "" } }],
  ])("refuses %s", (_label, body) => {
    expect(HrInputsPut.safeParse(body).success).toBe(false);
  });
});

describe("other requests", () => {
  it("people, groups, settings, adjustments, manual rates, setup and build parse strictly", () => {
    expect(HrPersonCreate.safeParse({ displayName: "Person A", startDate: "2031-01-01" }).success).toBe(true);
    expect(
      HrPersonCreate.safeParse({ displayName: "Person A", startDate: "2031-02-01", endDate: "2031-01-31" })
        .success,
    ).toBe(false);
    expect(HrPersonPatch.safeParse({ status: "left", endDate: "2031-03-31" }).success).toBe(true);
    expect(HrPersonPatch.safeParse({}).success).toBe(false);
    expect(HrGroupCreate.safeParse({ name: "Group A", timePolicy: "monitor", currency: "USD" }).success).toBe(
      true,
    );
    expect(
      HrGroupCreate.safeParse({
        name: "Group A",
        timePolicy: "monitor",
        currency: "USD",
        ladder: [
          { name: "Trial", requiresApproval: false },
          { name: "Trial", requiresApproval: false },
        ],
      }).success,
    ).toBe(false);
    expect(HrGroupPatch.safeParse({ archived: true }).success).toBe(true);
    expect(HrSettingsPatch.safeParse({ calcDay: 24, timeZone: "Europe/Madrid" }).success).toBe(true);
    expect(HrSettingsPatch.safeParse({ timeZone: "Mars/Olympus" }).success).toBe(false);
    expect(HrSettingsPatch.safeParse({ calcDay: 29 }).success).toBe(false);
    expect(
      HrAdjustmentCreate.safeParse({
        period: "2031-01",
        kind: "deduction",
        amountMinor: -2500,
        currency: "EUR",
        reason: "Advance",
      }).success,
    ).toBe(true);
    expect(
      HrAdjustmentCreate.safeParse({
        period: "2031-01",
        kind: "deduction",
        amountMinor: 2500,
        currency: "EUR",
        reason: "Advance",
      }).success,
    ).toBe(false);
    expect(
      HrAdjustmentCreate.safeParse({
        period: "2031-01",
        kind: "bonus",
        amountMinor: -1,
        currency: "EUR",
        reason: "x",
      }).success,
    ).toBe(false);
    expect(
      HrAdjustmentCreate.safeParse({
        period: "2031-01",
        kind: "adjustment",
        amountMinor: 0,
        currency: "EUR",
        reason: "x",
      }).success,
    ).toBe(false);
    const rate = {
      base: "EUR",
      quote: "USD",
      rate: "1.087015",
      rateAt: AT,
      evidenceUrl: "https://example.test/rate",
    };
    expect(HrManualRateCreate.safeParse(rate).success).toBe(true);
    expect(HrManualRateCreate.safeParse({ ...rate, evidenceUrl: "http://example.test/rate" }).success).toBe(
      false,
    );
    expect(HrManualRateCreate.safeParse({ ...rate, quote: "EUR" }).success).toBe(false);
    expect(HrManualRateCreate.safeParse({ ...rate, rate: "0" }).success).toBe(false);
    // 07.19-11: a rate for one route's month names both, or neither.
    expect(HrManualRateCreate.safeParse({ ...rate, routeId: ID.a, period: "2026-12" }).success).toBe(true);
    expect(HrManualRateCreate.safeParse({ ...rate, routeId: ID.a }).success).toBe(false);
    expect(HrManualRateCreate.safeParse({ ...rate, period: "2026-12" }).success).toBe(false);
    expect(HrSetupRequest.safeParse({ preset: "A" }).success).toBe(true);
    expect(HrSetupRequest.safeParse({ preset: "B" }).success).toBe(false);
    expect(HrBuildRequest.safeParse({}).success).toBe(true);
    expect(HrBuildRequest.safeParse({ period: "2031-1" }).success).toBe(false);
  });

  it("HrSettings parses the stored settings", () => {
    expect(
      HrSettings.safeParse({
        agentId: ID.a,
        timeZone: "Europe/Madrid",
        calcDay: 24,
        calcTime: "09:00",
        chaseDay: 29,
        chaseTime: "09:00",
        fxDeviationPercent: "5",
        preset: "A",
        nextRunAt: AT,
        managersConversationId: null,
      }).success,
    ).toBe(true);
  });
});

describe("HrChange", () => {
  const route = { ...viaRoute };
  const cases: Record<string, unknown> = {
    "person.create": { kind: "person.create", person: { displayName: "Person A" } },
    "person.update": { kind: "person.update", personId: ID.a, patch: { notes: "x" } },
    "group.create": {
      kind: "group.create",
      group: { name: "Group A", timePolicy: "deduct", currency: "EUR" },
    },
    "group.update": { kind: "group.update", groupId: ID.a, patch: { name: "Group B" } },
    "route.create": { kind: "route.create", route },
    "route.update": { kind: "route.update", routeId: ID.a, patch: { payByDay: 27 } },
    "terms.add": {
      kind: "terms.add",
      personId: ID.a,
      terms: { effectiveFrom: "2031-01-01", basis: "daily", amountMinor: 7000, currency: "EUR" },
    },
    "raise_rule.add": {
      kind: "raise_rule.add",
      rule: { personId: ID.a, kind: "every_months", months: 6, deltaMinor: 1000, currency: "USD" },
    },
    "raise_step.approve": {
      kind: "raise_step.approve",
      personId: ID.a,
      ruleId: ID.b,
      effectiveOn: "2031-04-01",
    },
    "inputs.set": { kind: "inputs.set", personId: ID.a, period: "2031-01", inputs: { missedDays: "1" } },
    "invoice.set": {
      kind: "invoice.set",
      personId: ID.a,
      period: "2031-01",
      amountMinor: 120000,
      currency: "EUR",
      attachmentId: null,
    },
    "adjustment.add": {
      kind: "adjustment.add",
      personId: ID.a,
      adjustment: {
        period: "2031-02",
        kind: "bonus",
        amountMinor: 5000,
        currency: "USD",
        reason: "Extra hours",
      },
    },
    "fx_rate.manual": {
      kind: "fx_rate.manual",
      rate: { base: "EUR", quote: "USD", rate: "1.08", rateAt: AT, evidenceUrl: "https://example.test/r" },
    },
  };

  it("lists exactly the 13 kinds", () => {
    expect(Object.keys(cases)).toHaveLength(13);
    expect(HrChange.options.map((o) => o.shape.kind.value).sort()).toEqual(Object.keys(cases).sort());
  });

  it.each(Object.entries(cases))("parses %s with its request body", (_kind, body) => {
    expect(HrChange.safeParse(body).success).toBe(true);
  });

  it("refuses an unknown kind, an invalid nested body and an extra key", () => {
    expect(HrChange.safeParse({ kind: "person.delete", personId: ID.a }).success).toBe(false);
    expect(HrChange.safeParse({ kind: "route.create", route: { ...route, payByDay: 29 } }).success).toBe(
      false,
    );
    expect(HrChange.safeParse({ ...(cases["raise_step.approve"] as object), amountMinor: 1 }).success).toBe(
      false,
    );
  });
});

describe("views", () => {
  const line = (personId: string, amountMinor: number, currency: "USD" | "EUR") => ({
    personId,
    routeId: ID.c,
    kind: "base" as const,
    amountMinor,
    currency,
    breakdown: currency === "USD" ? "1,240.00 USD monthly" : "22 days × 70.00 EUR",
    source: "terms" as const,
  });

  const monthView = {
    id: ID.e,
    period: "2031-01",
    status: "proposed",
    buildSeq: 2,
    confirmationSeq: 0,
    builtAt: AT,
    confirmedAt: null,
    closedAt: null,
    headcount: 2,
    routes: [
      {
        routeId: ID.c,
        kind: "via_intermediary",
        headcount: 1,
        pay: { USD: 124000 },
        funding: {
          currency: "EUR",
          counterValueMinor: 039882,
          commissionMinor: 543,
          totalMinor: 036033,
          quoteId: ID.d,
          breakdown: [
            "1,240.00 USD ÷ 1.087015 (EUR/USD, Airwallex) = 0,398.82 EUR",
            "0.5 % × 0,398.82 EUR = 5.43 EUR",
          ],
        },
        fundingStatus: "ok",
        name: "Provider",
        payByDay: 28,
        people: [
          {
            personId: ID.a,
            displayName: "Person A",
            lines: [line(ID.a, 124000, "USD")],
            totals: { USD: 124000 },
            previous: null,
          },
        ],
      },
      {
        routeId: ID.d,
        kind: "direct",
        headcount: 1,
        pay: { EUR: 154000 },
        funding: null,
        fundingStatus: "none",
        name: "Spain direct",
        payByDay: 28,
        people: [
          {
            personId: ID.b,
            displayName: "Person B",
            lines: [line(ID.b, 154000, "EUR")],
            totals: { EUR: 154000 },
            previous: { EUR: 147000 },
          },
        ],
      },
    ],
    unrouted: [],
    anomalies: [{ code: "raise_due", personId: ID.a, routeId: null }],
    dueSteps: [
      {
        personId: ID.a,
        ruleId: ID.b,
        effectiveOn: "2031-01-15",
        levelName: "Expert",
        amountMinor: 150000,
        currency: "USD",
        requiresApproval: true,
        applied: false,
      },
    ],
    withoutTerms: [],
    approval: { id: ID.e, actionHash: HASH, status: "pending" },
    snapshotHash: HASH,
  };

  it("HrMonthView round-trips a two-currency fixture", () => {
    expect(HrMonthView.parse(monthView)).toEqual(monthView);
    expect(
      HrMonthView.safeParse({ ...monthView, routes: [{ ...monthView.routes[0], pay: { USD: 1.5 } }] })
        .success,
    ).toBe(false);
  });

  it("HrMonthProgress round-trips a two-currency fixture", () => {
    const progress = {
      monthId: ID.e,
      period: "2031-01",
      status: "paying",
      routes: [
        {
          routeId: ID.c,
          name: "Provider",
          kind: "via_intermediary",
          funding: {
            id: ID.a,
            status: "received",
            currency: "EUR",
            counterValueMinor: 039882,
            commissionMinor: 543,
            totalMinor: 036033,
            sentAt: AT,
            receivedAt: AT,
          },
          payouts: [
            {
              id: ID.b,
              payeeLabel: "Person A",
              amountMinor: 124000,
              currency: "USD",
              status: "paid",
              paidAt: AT,
            },
          ],
          done: 1,
          total: 1,
        },
        {
          routeId: ID.d,
          name: "Spain direct",
          kind: "direct",
          funding: null,
          payouts: [
            {
              id: ID.c,
              payeeLabel: "Person B",
              amountMinor: 154000,
              currency: "EUR",
              status: "pending",
              paidAt: null,
            },
          ],
          done: 0,
          total: 1,
        },
      ],
    };
    expect(HrMonthProgress.parse(progress)).toEqual(progress);
  });
});

describe("person groups (07.19-07)", () => {
  it("HrPersonGroupsPut takes a unique, bounded id list (empty clears the groups)", () => {
    expect(HrPersonGroupsPut.parse({ groupIds: [] })).toEqual({ groupIds: [] });
    expect(HrPersonGroupsPut.parse({ groupIds: [ID.a, ID.b] }).groupIds).toEqual([ID.a, ID.b]);
    expect(HrPersonGroupsPut.safeParse({ groupIds: [ID.a, ID.a] }).success).toBe(false);
    expect(HrPersonGroupsPut.safeParse({ groupIds: [ID.a], extra: 1 }).success).toBe(false);
    expect(HrPersonGroupsPut.safeParse({}).success).toBe(false);
  });
});

describe("raise rule queries, inputs params, history and log (07.19-07)", () => {
  it("HrRaiseRuleQuery filters by a person or a group, never both", () => {
    expect(HrRaiseRuleQuery.parse({ personId: ID.a })).toEqual({ personId: ID.a });
    expect(HrRaiseRuleQuery.parse({})).toEqual({});
    expect(HrRaiseRuleQuery.safeParse({ personId: ID.a, groupId: ID.b }).success).toBe(false);
  });

  it("HrInputsParams takes an id and a period", () => {
    expect(HrInputsParams.safeParse({ id: ID.a, period: "2031-01" }).success).toBe(true);
    expect(HrInputsParams.safeParse({ id: ID.a, period: "2031-13" }).success).toBe(false);
  });

  it("HrHistory and HrLog round-trip", () => {
    const history = {
      personId: ID.a,
      periods: [
        {
          period: "2031-01",
          monthId: ID.b,
          confirmationSeq: 1,
          lines: [
            {
              personId: ID.a,
              routeId: ID.c,
              kind: "base",
              amountMinor: 100000,
              currency: "EUR",
              breakdown: "Monthly",
              source: "terms",
            },
          ],
          payouts: [
            {
              payoutId: ID.d,
              monthId: ID.b,
              period: "2031-01",
              routeName: "Direct EUR",
              amountMinor: 100000,
              currency: "EUR",
              status: "paid",
              paidAt: AT,
            },
          ],
        },
      ],
    };
    expect(HrHistory.parse(history)).toEqual(history);
    const entry = {
      at: AT,
      kind: "adjustment",
      refId: ID.e,
      period: "2031-02",
      byUserId: ID.a,
      byAgentId: null,
      summary: "Bonus 100.00 EUR",
    };
    expect(HrLog.parse([entry])).toEqual([entry]);
    expect(HrLogEntry.safeParse({ ...entry, kind: "audit" }).success).toBe(false);
  });
});

describe("HR managers (07.19-07)", () => {
  it("HrManagers lists admins by role and members added by a rule", () => {
    const list = [
      { userId: ID.a, displayName: "Ada Fernhill", via: "role", removable: false },
      { userId: ID.b, displayName: "Milo Brand", via: "rule", removable: true },
    ];
    expect(HrManagers.parse(list)).toEqual(list);
    expect(HrManager.safeParse({ ...list[0], via: "delegate" }).success).toBe(false);
  });
});

describe("no BigInt crosses JSON", () => {
  it("the schemas file never uses z.bigint", () => {
    const source = readFileSync(new URL("./schemas.ts", import.meta.url), "utf8");
    expect(source.includes("z.bigint")).toBe(false);
  });
});
