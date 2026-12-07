import { z } from "zod";
import { Id } from "../common";
import { periodDays } from "./dates";
import {
  AmountMinor,
  addToTotals,
  FxQuote,
  formatMinor,
  HrCurrency,
  HrFxSource,
  mulDivRound,
  PercentString,
  type Totals,
} from "./money";
import {
  HrAdjustment,
  HrAnomaly,
  type HrAnomalyCode,
  HrDueStep,
  HrLine,
  type HrLineKind,
  type HrLineSource,
  HrMonthlyInputs,
  HrRaiseRule,
  HrRouteKind,
  HrRouteTotals,
  HrTerms,
  type HrTermsBasis,
  HrTimePolicy,
  IsoDate,
  Period,
} from "./schemas";

/**
 * Phase 07.19 (D-20, D-21, D-22, D-23, D-27, ADR-0054): the pure month engine. No I/O, no clock, no randomness: the
 * API snapshots the validated input and can recompute the month bit for bit. Every array is sorted by stable keys
 * before use, so the same facts in any order give byte-identical output. Amounts are integer minor units; every line
 * is rounded once (half away from zero) through `hr/money.ts`; breakdown strings are rendered from the same numbers.
 * Totals are per currency and never summed across currencies or stages.
 */

export const HR_ENGINE_VERSION = 1 as const;

// ── Input ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function uniqueBy<T>(list: readonly T[], key: (item: T) => string): boolean {
  return new Set(list.map(key)).size === list.length;
}

/** One person's facts for the period: terms timeline, raise rules (own and their groups'), inputs, adjustments. */
export const HrEnginePerson = z
  .strictObject({
    personId: Id,
    startDate: IsoDate.nullable(),
    endDate: IsoDate.nullable(),
    groupIds: z.array(Id).max(20),
    terms: z.array(HrTerms).max(200),
    rules: z.array(HrRaiseRule).max(100),
    inputs: HrMonthlyInputs.nullable(),
    adjustments: z.array(HrAdjustment).max(100),
  })
  .superRefine((p, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    if (!uniqueBy(p.groupIds, (g) => g)) issue("group ids must be unique", ["groupIds"]);
    if (!uniqueBy(p.terms, (t) => t.id)) issue("terms ids must be unique", ["terms"]);
    if (!uniqueBy(p.rules, (r) => r.id)) issue("rule ids must be unique", ["rules"]);
    if (!uniqueBy(p.adjustments, (a) => a.id)) issue("adjustment ids must be unique", ["adjustments"]);
    p.terms.forEach((t, i) => {
      if (t.personId !== p.personId) issue("terms belong to another person", ["terms", i, "personId"]);
      if ((t.basis === "invoice") !== (t.amountMinor === null)) {
        issue("invoice terms carry no amount; every other basis needs one", ["terms", i, "amountMinor"]);
      }
    });
    p.rules.forEach((r, i) => {
      const own = r.personId === p.personId && r.groupId === null;
      const group = r.personId === null && r.groupId !== null && p.groupIds.includes(r.groupId);
      if (!own && !group) issue("the rule applies to neither this person nor their groups", ["rules", i]);
    });
    if (p.inputs && p.inputs.personId !== p.personId) issue("inputs belong to another person", ["inputs"]);
    p.adjustments.forEach((a, i) => {
      if (a.personId !== p.personId) issue("adjustment belongs to another person", ["adjustments", i]);
    });
  });
export type HrEnginePerson = z.infer<typeof HrEnginePerson>;

export const HrEngineGroup = z.strictObject({
  groupId: Id,
  timePolicy: HrTimePolicy,
  defaultRouteId: Id.nullable(),
});
export type HrEngineGroup = z.infer<typeof HrEngineGroup>;

export const HrEngineRoute = z.strictObject({
  routeId: Id,
  kind: HrRouteKind,
  payCurrency: HrCurrency,
  fundingCurrency: HrCurrency.nullable(),
  fxSource: HrFxSource.nullable(),
  commissionPercent: PercentString,
  commissionFixedMinor: AmountMinor.nonnegative(),
});
export type HrEngineRoute = z.infer<typeof HrEngineRoute>;

/** The whole snapshot of a month build (D-27): validated strictly, bounded (T-07.19-04-04). */
export const HrEngineInput = z
  .strictObject({
    engineVersion: z.literal(HR_ENGINE_VERSION),
    period: Period,
    people: z.array(HrEnginePerson).max(2000),
    groups: z.array(HrEngineGroup).max(500),
    routes: z.array(HrEngineRoute).max(200),
    quotes: z.array(FxQuote).max(50),
  })
  .superRefine((input, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    if (!uniqueBy(input.people, (p) => p.personId)) issue("person ids must be unique", ["people"]);
    if (!uniqueBy(input.groups, (g) => g.groupId)) issue("group ids must be unique", ["groups"]);
    if (!uniqueBy(input.routes, (r) => r.routeId)) issue("route ids must be unique", ["routes"]);
    input.people.forEach((p, i) => {
      if (p.inputs && p.inputs.period !== input.period)
        issue("inputs of another period", ["people", i, "inputs"]);
      p.adjustments.forEach((a, j) => {
        if (a.period !== input.period) issue("adjustment of another period", ["people", i, "adjustments", j]);
      });
    });
  });
export type HrEngineInput = z.infer<typeof HrEngineInput>;

export const HrEngineOutput = z.strictObject({
  period: Period,
  lines: z.array(HrLine),
  anomalies: z.array(HrAnomaly),
  dueSteps: z.array(HrDueStep),
  withoutTerms: z.array(Id),
  routes: z.array(HrRouteTotals),
});
export type HrEngineOutput = z.infer<typeof HrEngineOutput>;

// ── Internals ──────────────────────────────────────────────────────────────────────────────────────────────────────

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Terms rows in timeline order: effective date, then creation instant, then id (the latest row wins a day). */
function termsOrder(a: HrTerms, b: HrTerms): number {
  return (
    cmp(a.effectiveFrom, b.effectiveFrom) ||
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    cmp(a.id, b.id)
  );
}

/** The value of one employed day: the base row in force and what it pays. */
interface DayValue {
  date: string;
  row: HrTerms;
  basis: HrTermsBasis;
  amount: number | null;
  currency: HrCurrency;
  routeId: string | null;
  raised: boolean;
}

function sameValue(a: DayValue, b: DayValue): boolean {
  return a.basis === b.basis && a.amount === b.amount && a.currency === b.currency && a.routeId === b.routeId;
}

class MonthBuilder {
  readonly lines: HrLine[] = [];
  readonly anomalies: HrAnomaly[] = [];
  readonly dueSteps: HrDueStep[] = [];
  readonly withoutTerms: string[] = [];
  private readonly seen = new Set<string>();

  constructor(readonly routes: ReadonlyMap<string, HrEngineRoute>) {}

  anomaly(code: HrAnomalyCode, personId: string | null, routeId: string | null): void {
    const key = `${code}|${personId ?? ""}|${routeId ?? ""}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.anomalies.push({ code, personId, routeId });
  }

  /** A line about a person: checks the route exists and pays in the line's currency. */
  personLine(
    personId: string,
    routeId: string | null,
    kind: HrLineKind,
    amountMinor: number,
    currency: HrCurrency,
    breakdown: string,
    source: HrLineSource,
  ): void {
    if (routeId === null) this.anomaly("no_route", personId, null);
    else if (this.routes.get(routeId)?.payCurrency !== currency)
      this.anomaly("currency_mismatch", personId, routeId);
    this.lines.push({ personId, routeId, kind, amountMinor, currency, breakdown, source });
  }
}

interface PersonEnv {
  period: string;
  days: readonly string[];
  groups: ReadonlyMap<string, HrEngineGroup>;
  routes: ReadonlyMap<string, HrEngineRoute>;
}

function computePerson(out: MonthBuilder, p: HrEnginePerson, env: PersonEnv): void {
  const corrected = new Set(p.terms.map((t) => t.corrects).filter((id): id is string => id !== null));
  const rows = p.terms.filter((t) => !corrected.has(t.id)).sort(termsOrder);
  const groups = [...p.groupIds]
    .sort(cmp)
    .map((id) => env.groups.get(id))
    .filter((g): g is HrEngineGroup => g !== undefined);
  const defaultRouteId = groups.find((g) => g.defaultRouteId !== null)?.defaultRouteId ?? null;
  const resolveRoute = (routeId: string | null): string | null => {
    const id = routeId ?? defaultRouteId;
    return id !== null && env.routes.has(id) ? id : null;
  };
  const baseOn = (date: string): HrTerms | undefined => {
    let found: HrTerms | undefined;
    for (const row of rows) {
      if (row.effectiveFrom <= date) found = row;
      else break;
    }
    return found;
  };

  const employed = env.days.filter(
    (d) => (p.startDate === null || d >= p.startDate) && (p.endDate === null || d <= p.endDate),
  );
  const timeline: DayValue[] = [];
  for (const date of employed) {
    const row = baseOn(date);
    if (!row) continue;
    timeline.push({
      date,
      row,
      basis: row.basis,
      amount: row.amountMinor,
      currency: row.currency,
      routeId: resolveRoute(row.routeId),
      raised: false,
    });
  }

  if (employed.length > 0 && timeline.length === 0) {
    const routeId = resolveRoute(null);
    if (routeId !== null && env.routes.get(routeId)?.kind === "invoice") {
      invoiceLine(out, p, routeId);
    } else {
      out.withoutTerms.push(p.personId);
      out.anomaly("no_terms", p.personId, routeId);
    }
    return;
  }

  monthlyLines(out, p.personId, timeline, env.days.length);
  const invoiceDay = timeline.find((v) => v.basis === "invoice");
  if (invoiceDay) invoiceLine(out, p, invoiceDay.routeId);
}

function monthlyLines(
  out: MonthBuilder,
  personId: string,
  timeline: readonly DayValue[],
  monthDays: number,
): void {
  let i = 0;
  while (i < timeline.length) {
    const first = timeline[i] as DayValue;
    let j = i + 1;
    while (j < timeline.length && sameValue(timeline[j] as DayValue, first)) j += 1;
    if (first.basis === "monthly" && first.amount !== null) {
      const segDays = j - i;
      const amount = mulDivRound(first.amount, BigInt(segDays), BigInt(monthDays));
      const rate = formatMinor(first.amount, first.currency);
      const breakdown = segDays === monthDays ? `${rate} monthly` : `${segDays}/${monthDays} days × ${rate}`;
      out.personLine(
        personId,
        first.routeId,
        "base",
        amount,
        first.currency,
        breakdown,
        first.raised ? "raise" : "terms",
      );
    }
    i = j;
  }
}

function invoiceLine(out: MonthBuilder, p: HrEnginePerson, routeId: string | null): void {
  const invoice = p.inputs?.invoice ?? null;
  if (invoice === null) {
    out.anomaly("invoice_missing", p.personId, routeId);
    return;
  }
  out.personLine(
    p.personId,
    routeId,
    "invoice",
    invoice.amountMinor,
    invoice.currency,
    `Invoice ${formatMinor(invoice.amountMinor, invoice.currency)}`,
    "invoice",
  );
}

function routeTotals(out: MonthBuilder, routes: readonly HrEngineRoute[]): HrRouteTotals[] {
  const pay = new Map<string, Totals>();
  const people = new Map<string, Set<string>>();
  for (const line of out.lines) {
    if (line.routeId === null || line.personId === null) continue;
    pay.set(line.routeId, addToTotals(pay.get(line.routeId) ?? {}, line.currency, line.amountMinor));
    const set = people.get(line.routeId) ?? new Set<string>();
    set.add(line.personId);
    people.set(line.routeId, set);
  }
  const totals: HrRouteTotals[] = [];
  for (const route of routes) {
    const routePay = pay.get(route.routeId);
    if (!routePay) continue;
    totals.push({
      routeId: route.routeId,
      kind: route.kind,
      headcount: people.get(route.routeId)?.size ?? 0,
      pay: routePay,
      funding: null,
      fundingStatus: "none",
    });
  }
  return totals;
}

/** Computes one month from its snapshot. Pure: the same input (in any array order) gives the same output. */
export function computeMonth(raw: HrEngineInput): HrEngineOutput {
  const input = HrEngineInput.parse(raw);
  const routes = [...input.routes].sort((a, b) => cmp(a.routeId, b.routeId));
  const routeMap = new Map(routes.map((r) => [r.routeId, r]));
  const groupMap = new Map(input.groups.map((g) => [g.groupId, g]));
  const days = periodDays(input.period);
  const out = new MonthBuilder(routeMap);
  const people = [...input.people].sort((a, b) => cmp(a.personId, b.personId));
  for (const p of people) {
    computePerson(out, p, { period: input.period, days, groups: groupMap, routes: routeMap });
  }
  return {
    period: input.period,
    lines: out.lines,
    anomalies: out.anomalies,
    dueSteps: out.dueSteps,
    withoutTerms: out.withoutTerms,
    routes: routeTotals(out, routes),
  };
}
