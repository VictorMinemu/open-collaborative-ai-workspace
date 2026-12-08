import { z } from "zod";
import { Id } from "../common";
import { HrAbsenceTypeKey } from "./absence";
import { addDays, addMonthsClamped, isoWeekday, monthsBetween, periodBounds, periodDays } from "./dates";
import {
  AmountMinor,
  addToTotals,
  convertMinor,
  FxQuote,
  formatMinor,
  formatMinorPlain,
  fxPairLabel,
  HrCurrency,
  HrFxSource,
  mulDivRound,
  PercentString,
  parseRational,
  roundRational,
  type Totals,
} from "./money";
import {
  type HrAbsenceKind,
  HrAdjustment,
  HrAnomaly,
  type HrAnomalyCode,
  HrDueStep,
  HrLine,
  type HrLineKind,
  type HrLineSource,
  HrMonthlyInputs,
  type HrQuantityEntry,
  HrRaiseRule,
  type HrRouteFunding,
  type HrRouteFundingStatus,
  HrRouteKind,
  HrRouteTotals,
  HrTerms,
  type HrTermsBasis,
  HrTimePolicy,
  IsoDate,
  Period,
} from "./schemas";
import {
  dayAnomalies,
  expectedDailyMinutes,
  formatMinutes,
  HR_DEFAULT_SCHEDULE,
  HR_TIME_DEFAULTS,
  HrSchedule,
  HrTimeDay,
  HrTimeRules,
  isScheduledDay,
  weekDeviation,
} from "./time";

/**
 * Phase 07.19 (D-20, D-21, D-22, D-23, D-27, ADR-0054): the pure month engine. No I/O, no clock, no randomness: the
 * API snapshots the validated input and can recompute the month bit for bit. Every array is sorted by stable keys
 * before use, so the same facts in any order give byte-identical output. Amounts are integer minor units; every line
 * is rounded once (half away from zero) through `hr/money.ts`; breakdown strings are rendered from the same numbers.
 * Totals are per currency and never summed across currencies or stages.
 *
 * Phase 07.20 (D-24, D-25, D-31, D-40, D-43, D-44, PD-02, PD-18, PD-19, PD-31): optional time facts (a cutoff, rules,
 * holiday calendars, group schedules, clock days and approved absence days) turn into derived lines with source `time`
 * and time anomalies. Every new field is optional and the loader emits it only when it carries information, so a
 * snapshot without them takes exactly the 07.19 code paths (golden test) and `HR_ENGINE_VERSION` stays 1.
 */

export const HR_ENGINE_VERSION = 1 as const;

// ── Input ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function uniqueBy<T>(list: readonly T[], key: (item: T) => string): boolean {
  return new Set(list.map(key)).size === list.length;
}

/**
 * 07.20 (D-28, PD-12, PD-13, PD-15): one approved absence day inside the period, on a working day of the person. The
 * loader resolves `paid` (vacation by the terms' `paidVacations`, built-ins, a custom type's flag) and
 * `reducesMonthly` (the unpaid policy, D-44); `half` when only half of the day is taken.
 */
export const HrEngineAbsenceDay = z.strictObject({
  date: IsoDate,
  typeKey: HrAbsenceTypeKey,
  paid: z.boolean(),
  half: z.boolean(),
  reducesMonthly: z.boolean(),
});
export type HrEngineAbsenceDay = z.infer<typeof HrEngineAbsenceDay>;

/** 07.20 (D-30, PD-17): a holiday calendar's dates inside the period (people name it by `calendarId`). */
export const HrEngineCalendar = z.strictObject({ calendarId: Id, dates: z.array(IsoDate).max(60) });
export type HrEngineCalendar = z.infer<typeof HrEngineCalendar>;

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
    /**
     * 07.20 (PD-02): the person's clock days up to the cutoff (only days with activity). Present for people who use
     * the clock, even with no day yet; absent for everyone else, who then computes exactly as in 07.19.
     * Review HI-01: `from`, the person's own clock start (the day they got an account, else their first tap) when it
     * falls after the period's first day and after `timeFrom`; days before it count as worked, like days before
     * `timeFrom`. Absent = the person's clock counts from the organization's start.
     */
    time: z.strictObject({ days: z.array(HrTimeDay).max(31), from: IsoDate.optional() }).optional(),
    /** 07.20: approved absence days inside the period; absent when there are none. */
    absenceDays: z.array(HrEngineAbsenceDay).max(62).optional(),
    /** 07.20 (PD-17): the person's holiday calendar; absent when they have none. */
    calendarId: Id.nullable().optional(),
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
    if (p.time && !uniqueBy(p.time.days, (d) => d.date)) issue("one clock day per date", ["time", "days"]);
    if (p.absenceDays && !uniqueBy(p.absenceDays, (d) => d.date))
      issue("one absence day per date", ["absenceDays"]);
  });
export type HrEnginePerson = z.infer<typeof HrEnginePerson>;

export const HrEngineGroup = z.strictObject({
  groupId: Id,
  timePolicy: HrTimePolicy,
  defaultRouteId: Id.nullable(),
  /** 07.20 (D-23, PD-16): the group's working week; absent = `HR_DEFAULT_SCHEDULE`. */
  schedule: HrSchedule.optional(),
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
  /**
   * Who moves the route's money (07.19 review CR-01): part of the snapshot, so a payer or intermediary changed after the
   * build stales its confirm, and Confirm snapshots the operators the managers saw. The engine never reads them.
   * Absent in snapshots built before they were added.
   */
  payerUserId: Id.nullable().optional(),
  intermediaryUserId: Id.nullable().optional(),
});
export type HrEngineRoute = z.infer<typeof HrEngineRoute>;

/**
 * A route fact the build found outside the engine (07.19-11, D-07, PD-22): the source's rate was refused for jumping
 * past the deviation limit (`fx_deviation`), or the rate is missing and the route has nobody to ask
 * (`route_no_payer`). Part of the snapshot, so the month's anomalies recompute bit for bit.
 */
export const HrRouteIssue = z.strictObject({
  routeId: Id,
  code: z.enum(["route_no_payer", "fx_deviation"]),
});
export type HrRouteIssue = z.infer<typeof HrRouteIssue>;

/** The whole snapshot of a month build (D-27): validated strictly, bounded (T-07.19-04-04). */
export const HrEngineInput = z
  .strictObject({
    engineVersion: z.literal(HR_ENGINE_VERSION),
    period: Period,
    people: z.array(HrEnginePerson).max(2000),
    groups: z.array(HrEngineGroup).max(500),
    routes: z.array(HrEngineRoute).max(200),
    quotes: z.array(FxQuote).max(50),
    /** Absent when the build found none (older snapshots never carry it). */
    routeIssues: z.array(HrRouteIssue).max(400).optional(),
    /**
     * 07.20 (D-40, PD-18): the last day whose clock facts are in the snapshot; later days count as worked and any
     * difference settles in a later month. Required whenever a person carries `time`.
     */
    timeCutoff: IsoDate.optional(),
    /** 07.20 (PD-31): the first day clock data counts for pay and notices; earlier days count as worked. */
    timeFrom: IsoDate.optional(),
    /** 07.20 (D-24, D-25): the organization's thresholds; absent = `HR_TIME_DEFAULTS`. */
    timeRules: HrTimeRules.optional(),
    /** 07.20 (D-30): the holiday calendars people name, with their dates inside the period. */
    calendars: z.array(HrEngineCalendar).max(200).optional(),
  })
  .superRefine((input, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    if (!uniqueBy(input.people, (p) => p.personId)) issue("person ids must be unique", ["people"]);
    if (!uniqueBy(input.groups, (g) => g.groupId)) issue("group ids must be unique", ["groups"]);
    if (!uniqueBy(input.routes, (r) => r.routeId)) issue("route ids must be unique", ["routes"]);
    const routeIds = new Set(input.routes.map((r) => r.routeId));
    const routeIssues = input.routeIssues ?? [];
    if (!uniqueBy(routeIssues, (r) => `${r.routeId}:${r.code}`))
      issue("route issues must be unique", ["routeIssues"]);
    routeIssues.forEach((r, i) => {
      if (!routeIds.has(r.routeId)) issue("route issue for a route outside the snapshot", ["routeIssues", i]);
    });
    if (!uniqueBy(input.calendars ?? [], (c) => c.calendarId))
      issue("calendar ids must be unique", ["calendars"]);
    const { first, last } = periodBounds(input.period);
    const inPeriod = (date: string) => date >= first && date <= last;
    input.people.forEach((p, i) => {
      if (p.inputs && p.inputs.period !== input.period)
        issue("inputs of another period", ["people", i, "inputs"]);
      p.adjustments.forEach((a, j) => {
        if (a.period !== input.period) issue("adjustment of another period", ["people", i, "adjustments", j]);
      });
      if (p.time && input.timeCutoff === undefined)
        issue("clock days need a time cutoff", ["people", i, "time"]);
      p.time?.days.forEach((d, j) => {
        if (!inPeriod(d.date)) issue("clock day outside the period", ["people", i, "time", "days", j]);
      });
      p.absenceDays?.forEach((d, j) => {
        if (!inPeriod(d.date)) issue("absence day outside the period", ["people", i, "absenceDays", j]);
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

const CENTI = 100n;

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

function entryOrder(a: HrQuantityEntry, b: HrQuantityEntry): number {
  return cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.quantity, b.quantity) || cmp(a.km ?? "", b.km ?? "");
}

/** Latest quote first; ties broken by every other field so the pick never depends on input order. */
function quoteOrder(a: FxQuote, b: FxQuote): number {
  return (
    Date.parse(b.rateAt) - Date.parse(a.rateAt) ||
    cmp(a.id ?? "", b.id ?? "") ||
    cmp(a.base, b.base) ||
    cmp(a.quote, b.quote) ||
    cmp(a.rate, b.rate) ||
    cmp(a.source, b.source) ||
    cmp(a.label, b.label)
  );
}

/** A quantity string as exact hundredths (`"37.50"` → 3750). */
function centi(quantity: string): bigint {
  const { num, den } = parseRational(quantity);
  return (num * CENTI) / den;
}

/** Hundredths printed trimmed: 3750 → `"37.5"`, 2200 → `"22"`. */
function quantityText(value: bigint, singular: string, plural: string): string {
  const whole = value / CENTI;
  const frac = value % CENTI;
  const text =
    frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(2, "0").replace(/0$/, "")}`;
  return `${text} ${value === CENTI ? singular : plural}`;
}

function safeSum(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new RangeError("amount_overflow");
  return sum;
}

// ── 07.20 time helpers ────────────────────────────────────────────────────────────────────────────────────────────

const MONTH_ABBR = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const MAX_DATES_SHOWN = 6;
const MAX_BREAKDOWN = 500;
const HALF = CENTI / 2n;

/** `"2027-03-12"` → `"12 Mar"`. */
function dayMonthLabel(date: string): string {
  return `${Number(date.slice(8, 10))} ${MONTH_ABBR[Number(date.slice(5, 7)) - 1]}`;
}

/** Dates in order, six at most, then `+n more` (the breakdown stays far below its limit). */
function datesText(dates: readonly string[]): string {
  const sorted = [...new Set(dates)].sort(cmp);
  const shown = sorted.slice(0, MAX_DATES_SHOWN).map(dayMonthLabel);
  if (sorted.length > MAX_DATES_SHOWN) shown.push(`+${sorted.length - MAX_DATES_SHOWN} more`);
  return shown.join(", ");
}

/** `HrLine.breakdown` is at most 500 characters; a derived line with many rate segments is cut, never refused. */
function clip(text: string): string {
  return text.length <= MAX_BREAKDOWN ? text : `${text.slice(0, MAX_BREAKDOWN - 1)}…`;
}

/** One part of a derived line: a quantity at one rate (`qty / den` units × rate). */
interface DerivedPart {
  order: number;
  rate: number;
  qty: bigint;
  firstDate: string;
  label: (qty: bigint) => string;
}

interface DerivedLine {
  currency: HrCurrency;
  routeId: string | null;
  parts: Map<string, DerivedPart>;
  dates: string[];
}

/**
 * Derived lines of one person, one per currency and route (PD-19): parts are summed exactly and the line is rounded
 * once. `den` is the quantity's unit (hundredths of a day, or minutes of an hour).
 */
class DerivedLines {
  private readonly lines = new Map<string, DerivedLine>();

  constructor(private readonly den: bigint) {}

  add(
    value: DayValue,
    part: Pick<DerivedPart, "order" | "label">,
    qty: bigint,
    date: string,
    dated = false,
  ): void {
    if (qty <= 0n) return;
    const key = `${value.currency}|${value.routeId ?? ""}`;
    const line = lineFor(this.lines, key, value);
    const rate = value.amount ?? 0;
    const partKey = `${part.order}|${rate}`;
    const existing = line.parts.get(partKey);
    if (existing) existing.qty += qty;
    else line.parts.set(partKey, { ...part, rate, qty, firstDate: date });
    if (dated) line.dates.push(date);
  }

  /** Writes every line; `sign` -1 makes a deduction, `suffix` renders after the currency (the dates). */
  emit(
    out: MonthBuilder,
    personId: string,
    kind: HrLineKind,
    sign: 1 | -1,
    suffix: (dates: readonly string[]) => string = () => "",
  ): void {
    for (const line of this.lines.values()) {
      const parts = [...line.parts.values()].sort(
        (a, b) => a.order - b.order || cmp(a.firstDate, b.firstDate) || a.rate - b.rate,
      );
      let sum = 0n;
      for (const part of parts) sum += part.qty * BigInt(part.rate);
      const text = parts
        .map((part) => `${part.label(part.qty)} × ${formatMinorPlain(part.rate, line.currency)}`)
        .join(" + ");
      const amount = roundRational(sum, this.den);
      const signed = sign === 1 ? amount : 0 - amount;
      const breakdown = clip(`${text} ${line.currency}${suffix(line.dates)}`);
      out.personLine(personId, line.routeId, kind, signed, line.currency, breakdown, "time");
    }
  }
}

function lineFor(map: Map<string, DerivedLine>, key: string, value: DayValue): DerivedLine {
  const found = map.get(key);
  if (found) return found;
  const line: DerivedLine = { currency: value.currency, routeId: value.routeId, parts: new Map(), dates: [] };
  map.set(key, line);
  return line;
}

const dayParts = (singular: string, plural: string) => (qty: bigint) => quantityText(qty, singular, plural);
const hourParts = (suffix: string) => (qty: bigint) => `${formatMinutes(Number(qty))}${suffix}`;

/** Part order inside a derived line (07.19's daily line has days 0, paid vacation 2, paid holiday 3). */
const DAYS_PART = { order: 0, label: dayParts("day", "days") };
const EXTRA_PART = { order: 1, label: dayParts("extra day", "extra days") };
const HOURS_PART = { order: 0, label: hourParts("") };

/** What covers a day besides work: a paid or unpaid absence, or a holiday. */
interface Cover {
  label: "vacation" | "holiday" | "absence";
  halves: 1 | 2;
  paid: boolean;
  /** D-44: an unpaid absence whose policy reduces fixed monthly pay. */
  reducesMonthly: boolean;
}

const COVER_DAY_PARTS: Record<Cover["label"], Pick<DerivedPart, "order" | "label">> = {
  vacation: { order: 2, label: dayParts("paid vacation day", "paid vacation days") },
  holiday: { order: 3, label: dayParts("paid holiday day", "paid holiday days") },
  absence: { order: 4, label: dayParts("paid absence day", "paid absence days") },
};

const COVER_HOUR_PARTS: Record<Cover["label"], Pick<DerivedPart, "order" | "label">> = {
  vacation: { order: 2, label: hourParts(" paid vacation") },
  holiday: { order: 3, label: hourParts(" paid holiday") },
  absence: { order: 4, label: hourParts(" paid absence") },
};

/** How a day of the expected part classifies (PD-18): only `missed` is ever deducted. */
type DayClass = "assumed" | "worked" | "held" | "missed";

/** The value of one employed day: the base row in force and what it pays after non-gated raise steps. */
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

/** A dated raise step of one rule (PD-04): `after_months` / `on_date` set an amount, `every_months` adds a delta. */
interface RaiseEvent {
  date: string;
  rule: HrRaiseRule;
}

function isAdd(rule: HrRaiseRule): boolean {
  return rule.kind === "every_months";
}

function eventOrder(a: RaiseEvent, b: RaiseEvent): number {
  return cmp(a.date, b.date) || Number(isAdd(a.rule)) - Number(isAdd(b.rule)) || cmp(a.rule.id, b.rule.id);
}

/**
 * Every step of the active rules up to `last`. Month steps count from the anchor (never from the previous step) so
 * clamping never drifts; steps before the earliest terms row can never apply and are not generated.
 */
function raiseEvents(
  rules: readonly HrRaiseRule[],
  anchor: string | null,
  earliest: string | null,
  last: string,
): RaiseEvent[] {
  const superseded = new Set(rules.map((r) => r.supersedes).filter((id): id is string => id !== null));
  const events: RaiseEvent[] = [];
  for (const rule of rules) {
    if (rule.disabled || superseded.has(rule.id)) continue;
    if (rule.kind === "on_date") {
      if (rule.onDate !== null && rule.onDate <= last) events.push({ date: rule.onDate, rule });
      continue;
    }
    if (anchor === null || rule.months === null) continue;
    if (rule.kind === "after_months") {
      const date = addMonthsClamped(anchor, rule.months);
      if (date <= last) events.push({ date, rule });
      continue;
    }
    const skip = earliest === null ? 0 : Math.floor(monthsBetween(anchor, earliest) / rule.months);
    for (let k = Math.max(1, skip); ; k += 1) {
      const date = addMonthsClamped(anchor, k * rule.months);
      if (date > last) break;
      events.push({ date, rule });
    }
  }
  return events.sort(eventOrder);
}

function applyStep(rule: HrRaiseRule, amount: number): number {
  return isAdd(rule) ? safeSum(amount, rule.deltaMinor ?? 0) : (rule.amountMinor ?? amount);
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

  /** A line about a person: flags a missing route or a currency other than the route's pay currency. */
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

interface MonthEnv {
  days: readonly string[];
  first: string;
  last: string;
  groups: ReadonlyMap<string, HrEngineGroup>;
  routes: ReadonlyMap<string, HrEngineRoute>;
  /** 07.20 (PD-18): the last day with clock facts; null when the snapshot has none (then no one carries `time`). */
  cutoff: string | null;
  /** 07.20 (PD-31): days before it count as worked. */
  timeFrom: string | null;
  rules: HrTimeRules;
  calendars: ReadonlyMap<string, ReadonlySet<string>>;
}

const ADJUSTMENT_LABEL = { adjustment: "Adjustment", bonus: "Bonus", deduction: "Deduction" } as const;

/** One person's month. Order of lines: monthly segments, quantity lines, missed days, invoice, adjustments. */
class PersonMonth {
  private readonly rows: HrTerms[];
  private readonly groups: HrEngineGroup[];
  private readonly events: RaiseEvent[];
  private readonly timeline: DayValue[] = [];
  /** 07.20: the person's clock days by date; null when the person carries no time facts (07.19 paths only). */
  private readonly clock: ReadonlyMap<string, HrTimeDay> | null;
  private readonly schedule: HrSchedule | typeof HR_DEFAULT_SCHEDULE;
  private readonly holidays: ReadonlySet<string>;
  private readonly absenceDays: ReadonlyMap<string, HrEngineAbsenceDay>;
  /** 07.19 manual absence days by date; each replaces the approved absence day of its own date (manual wins). */
  private readonly manualAbsences: ReadonlyMap<string, HrAbsenceKind>;

  constructor(
    private readonly out: MonthBuilder,
    private readonly p: HrEnginePerson,
    private readonly env: MonthEnv,
  ) {
    const corrected = new Set(p.terms.map((t) => t.corrects).filter((id): id is string => id !== null));
    this.rows = p.terms.filter((t) => !corrected.has(t.id)).sort(termsOrder);
    this.groups = [...p.groupIds]
      .sort(cmp)
      .map((id) => env.groups.get(id))
      .filter((g): g is HrEngineGroup => g !== undefined);
    const rules = [...p.rules].sort((a, b) => cmp(a.id, b.id));
    const earliest = this.rows[0]?.effectiveFrom ?? null;
    this.events = raiseEvents(rules, p.startDate ?? earliest, earliest, env.last);
    this.clock = p.time && env.cutoff !== null ? new Map(p.time.days.map((d) => [d.date, d])) : null;
    // PD-16: the first group's working week (the group whose time policy applies), else Mon–Fri 8 h.
    this.schedule = this.groups[0]?.schedule ?? HR_DEFAULT_SCHEDULE;
    const calendarId = p.calendarId ?? null;
    this.holidays = (calendarId !== null && env.calendars.get(calendarId)) || new Set<string>();
    this.absenceDays = new Map((p.absenceDays ?? []).map((d) => [d.date, d]));
    this.manualAbsences = new Map((p.inputs?.absences ?? []).map((a) => [a.date, a.kind]));
  }

  /** The time policy of a day's terms row: the row's override, else the first group's, else `monitor`. */
  private policyOf(row: HrTerms): "monitor" | "deduct" {
    return row.timePolicy ?? this.groups[0]?.timePolicy ?? "monitor";
  }

  /** A working day of the schedule that is not a holiday of the person's calendar (PD-15). */
  private workingDay(date: string): boolean {
    return isScheduledDay(this.schedule, date) && !this.holidays.has(date);
  }

  /**
   * Review ME-02: the one base of every derived "day not paid" line on monthly terms (a missed day on `deduct`, an
   * approved unpaid day): the month's scheduled working days minus the holidays of the person's calendar.
   */
  private workingDaysOfMonth(): number {
    return this.env.days.filter((d) => this.workingDay(d)).length;
  }

  /**
   * What covers a day besides work (D-25, PD-12). A manual 07.19 absence wins over the approved absence day of its own
   * date (review ME-06: per date, never the whole month) and keeps 07.19's paid rules (vacation by `paidVacations`, holiday by `paidHolidays`, other kinds unpaid); a holiday of the
   * person's calendar on a scheduled day is paid by `paidHolidays`; an approved absence day carries its own flags.
   */
  private cover(value: DayValue): Cover | null {
    const { date, row } = value;
    const manual = this.manualAbsences.get(date);
    if (manual === "vacation")
      return { label: "vacation", halves: 2, paid: row.paidVacations, reducesMonthly: false };
    if (manual === "holiday")
      return { label: "holiday", halves: 2, paid: row.paidHolidays, reducesMonthly: false };
    if (manual !== undefined) return { label: "absence", halves: 2, paid: false, reducesMonthly: false };
    if (isScheduledDay(this.schedule, date) && this.holidays.has(date)) {
      return { label: "holiday", halves: 2, paid: row.paidHolidays, reducesMonthly: false };
    }
    if (!this.workingDay(date)) return null;
    const day = this.absenceDays.get(date);
    if (!day) return null;
    return {
      label: day.typeKey === "vacation" ? "vacation" : "absence",
      halves: day.half ? 1 : 2,
      paid: day.paid,
      reducesMonthly: !day.paid && day.reducesMonthly,
    };
  }

  /** Halves of a day the person is expected to work (0, 1 or 2): a working day minus what an absence covers. */
  private expectedHalves(date: string, cover: Cover | null): number {
    return this.workingDay(date) ? Math.max(0, 2 - (cover?.halves ?? 0)) : 0;
  }

  /**
   * PD-18, PD-31, review HI-01: days after the cutoff, before `timeFrom` or before the person's own clock start count
   * as worked; their clock facts are not final (or the person could not clock yet).
   */
  private assumed(date: string): boolean {
    const { cutoff, timeFrom } = this.env;
    const personFrom = this.p.time?.from ?? null;
    return (
      (cutoff !== null && date > cutoff) ||
      (timeFrom !== null && date < timeFrom) ||
      (personFrom !== null && date < personFrom)
    );
  }

  /**
   * D-25, PD-18: worked = closed, valid and at least the minimum (half of it for a half day); an unclosed or invalid
   * day is held (an attention item, never deducted); no entry or too little is missed.
   */
  private classify(date: string, halves: number): DayClass {
    if (this.assumed(date)) return "assumed";
    const day = this.clock?.get(date);
    if (!day) return "missed";
    if (!day.closed || day.invalid) return "held";
    const minimum = Math.ceil((this.env.rules.minWorkedMinutes * halves) / 2);
    return day.workedMinutes >= minimum ? "worked" : "missed";
  }

  /**
   * PD-19 daily: the base pays every expected day (worked, assumed, held or missed); under `deduct` one deduction
   * line per currency and route lists the missed dates. Under `monitor` pay never depends on the clock.
   */
  private derivedDailyLines(days: readonly DayValue[]): void {
    const base = new DerivedLines(CENTI);
    const missed = new DerivedLines(CENTI);
    for (const value of days) {
      const { date, row } = value;
      const cover = this.cover(value);
      const halves = this.expectedHalves(date, cover);
      const deduct = this.policyOf(row) === "deduct";
      if (halves > 0) {
        const qty = BigInt(halves) * HALF;
        base.add(value, DAYS_PART, qty, date);
        if (deduct && this.classify(date, halves) === "missed") missed.add(value, DAYS_PART, qty, date, true);
      } else if (cover === null && deduct && this.classify(date, 2) === "worked") {
        // A closed day worked outside the schedule is paid on deduct; monitor pay never depends on the clock.
        base.add(value, EXTRA_PART, CENTI, date);
      }
      if (cover?.paid) base.add(value, COVER_DAY_PARTS[cover.label], BigInt(cover.halves) * HALF, date);
    }
    base.emit(this.out, this.p.personId, "base", 1);
    missed.emit(this.out, this.p.personId, "deduction", -1, (dates) => ` not worked (${datesText(dates)})`);
  }

  /**
   * D-25, D-43, PD-19 hourly: exact clock minutes of closed days, scheduled minutes for days counted as worked (after
   * the cutoff, before `timeFrom`; a held day at least those), and paid absences at scheduled minutes. One part per
   * rate segment, divisor 60, rounded once per line. A day without entry pays nothing.
   */
  private derivedHourlyLines(days: readonly DayValue[]): void {
    const base = new DerivedLines(60n);
    for (const value of days) {
      const { date, row } = value;
      const cover = this.cover(value);
      const halves = this.expectedHalves(date, cover);
      const daily = expectedDailyMinutes(this.schedule, row.weeklyMinutes ?? null);
      const expected = Math.round((daily * halves) / 2);
      let minutes = 0;
      const day = this.clock?.get(date);
      if (this.assumed(date)) minutes = expected;
      else if (day)
        minutes = day.closed && !day.invalid ? day.workedMinutes : Math.max(expected, day.workedMinutes);
      base.add(value, HOURS_PART, BigInt(minutes), date);
      if (cover?.paid) {
        base.add(value, COVER_HOUR_PARTS[cover.label], BigInt(Math.round((daily * cover.halves) / 2)), date);
      }
    }
    base.emit(this.out, this.p.personId, "base", 1);
  }

  /**
   * PD-19, review HI-02: monthly terms deduct derived missed days, deciding the time policy per day (the terms row in
   * force that day, like the daily path and `app.hr_needs_manager`): a day under a `monitor` row is never deducted, a
   * day under a `deduct` row always is, whatever the last row says. One line per (amount, currency, route) segment,
   * each day valued at its own segment's monthly amount, listing its dates. Review ME-02: priced over the month's
   * working days (`workingDaysOfMonth`), the same base as an approved unpaid day, so missing a day never costs less
   * than asking for it unpaid. The 07.19 calendar-day formula stays only for the manual `missedDays` input.
   */
  private derivedMissedLine(): void {
    const segments = new Map<
      string,
      { value: DayValue & { amount: number }; qty: bigint; dates: string[] }
    >();
    for (const value of this.timeline) {
      if (value.basis !== "monthly" || value.amount === null) continue;
      if (this.policyOf(value.row) !== "deduct") continue;
      const halves = this.expectedHalves(value.date, this.cover(value));
      if (halves === 0 || this.classify(value.date, halves) !== "missed") continue;
      const key = `${value.amount}|${value.currency}|${value.routeId ?? ""}`;
      const segment = segments.get(key) ?? { value: { ...value, amount: value.amount }, qty: 0n, dates: [] };
      segment.qty += BigInt(halves) * HALF;
      segment.dates.push(value.date);
      segments.set(key, segment);
    }
    const workingDays = this.workingDaysOfMonth();
    if (workingDays === 0) return;
    for (const { value, qty, dates } of segments.values()) {
      const amount = 0 - mulDivRound(value.amount, qty, CENTI * BigInt(workingDays));
      const breakdown = `${quantityText(qty, "missed day", "missed days")} × ${formatMinor(value.amount, value.currency)} / ${workingDays} working days (${datesText(dates)})`;
      this.out.personLine(
        this.p.personId,
        value.routeId,
        "deduction",
        amount,
        value.currency,
        clip(breakdown),
        "time",
      );
    }
  }

  /**
   * D-44, PD-19: an approved unpaid absence on monthly terms whose policy `reducesMonthly` takes `unpaid × amount /
   * working days of the month` (schedule minus holidays), under either time policy (an absence is not clock data).
   * A manual 07.19 absence wins on its own date only (`cover`), so the other approved unpaid days still count.
   */
  private unpaidLine(): void {
    if (!this.p.absenceDays?.length) return;
    const segments = new Map<
      string,
      { value: DayValue & { amount: number }; halves: bigint; dates: string[] }
    >();
    for (const value of this.timeline) {
      if (value.basis !== "monthly" || value.amount === null) continue;
      const cover = this.cover(value);
      if (!cover?.reducesMonthly) continue;
      const key = `${value.amount}|${value.currency}|${value.routeId ?? ""}`;
      const segment = segments.get(key) ?? {
        value: { ...value, amount: value.amount },
        halves: 0n,
        dates: [],
      };
      segment.halves += BigInt(cover.halves);
      segment.dates.push(value.date);
      segments.set(key, segment);
    }
    const workingDays = this.workingDaysOfMonth();
    if (workingDays === 0) return;
    for (const { value, halves, dates } of segments.values()) {
      const qty = halves * HALF;
      const amount = 0 - mulDivRound(value.amount, qty, CENTI * BigInt(workingDays));
      const breakdown = `${quantityText(qty, "unpaid day", "unpaid days")} × ${formatMinor(value.amount, value.currency)} / ${workingDays} working days (${datesText(dates)})`;
      this.out.personLine(
        this.p.personId,
        value.routeId,
        "deduction",
        amount,
        value.currency,
        clip(breakdown),
        "time",
      );
    }
  }

  private resolveRoute(routeId: string | null): string | null {
    const id = routeId ?? this.groups.find((g) => g.defaultRouteId !== null)?.defaultRouteId ?? null;
    return id !== null && this.env.routes.has(id) ? id : null;
  }

  private baseOn(date: string): HrTerms | undefined {
    let found: HrTerms | undefined;
    for (const row of this.rows) {
      if (row.effectiveFrom <= date) found = row;
      else break;
    }
    return found;
  }

  /** The base row in force on `date` plus every non-gated step dated after the row and on or before `date`. */
  private valueOn(date: string): DayValue | null {
    const row = this.baseOn(date);
    if (!row) return null;
    let amount = row.amountMinor;
    let raised = false;
    if (amount !== null && row.basis !== "invoice") {
      for (const event of this.events) {
        if (event.date > date) break;
        if (event.date <= row.effectiveFrom || event.rule.requiresApproval) continue;
        if (event.rule.currency !== row.currency) {
          this.out.anomaly("raise_currency_mismatch", this.p.personId, null);
          continue;
        }
        amount = applyStep(event.rule, amount);
        raised = true;
      }
    }
    return {
      date,
      row,
      basis: row.basis,
      amount,
      currency: row.currency,
      routeId: this.resolveRoute(row.routeId),
      raised,
    };
  }

  compute(): void {
    const { p, env, out } = this;
    const employed = env.days.filter(
      (d) => (p.startDate === null || d >= p.startDate) && (p.endDate === null || d <= p.endDate),
    );
    for (const date of employed) {
      const value = this.valueOn(date);
      if (value) this.timeline.push(value);
    }
    if (employed.length > 0 && this.timeline.length === 0) {
      const routeId = this.resolveRoute(null);
      if (routeId !== null && env.routes.get(routeId)?.kind === "invoice") this.invoiceLine(routeId);
      else {
        out.withoutTerms.push(p.personId);
        out.anomaly("no_terms", p.personId, routeId);
      }
    } else {
      this.monthlyLines();
      for (const spec of QUANTITY_BASES) this.quantityLine(spec);
      this.missedDaysLine();
      this.unpaidLine();
      const invoiceDay = this.timeline.find((v) => v.basis === "invoice");
      if (invoiceDay) this.invoiceLine(invoiceDay.routeId);
      this.raiseSteps();
    }
    const lastValue = this.timeline.at(-1);
    const routeId = lastValue ? lastValue.routeId : this.resolveRoute(this.baseOn(env.last)?.routeId ?? null);
    for (const a of [...p.adjustments].sort((x, y) => cmp(x.id, y.id))) {
      const breakdown = `${ADJUSTMENT_LABEL[a.kind]} for ${a.period}: ${a.reason}`;
      out.personLine(p.personId, routeId, a.kind, a.amountMinor, a.currency, breakdown, "adjustment");
    }
    this.timeAnomalies(employed, routeId);
  }

  /** How much of a day an absence or a holiday covers (D-24): a manual absence wins on its own date (ME-06). */
  private coveredHalves(date: string): 0 | 1 | 2 {
    if (this.manualAbsences.has(date) || this.holidays.has(date)) return 2;
    const day = this.absenceDays.get(date);
    if (!day) return 0;
    return day.half ? 1 : 2;
  }

  /**
   * D-24, PD-18, PD-31: time anomalies of a person on the clock (either policy). Per day from the first employed day
   * to the cutoff (not before `timeFrom`) through `dayAnomalies`; weekly deviation only for ISO weeks entirely inside
   * the period, the employment and `[timeFrom, cutoff]` (partial weeks are the daily job's). One anomaly per (code,
   * person): `HrAnomaly` carries no date, the panel recomputes dated cells with the same functions.
   */
  private timeAnomalies(employed: readonly string[], routeId: string | null): void {
    if (this.clock === null) return;
    const clock = this.clock;
    const { rules } = this.env;
    const counted = new Set(employed.filter((d) => !this.assumed(d)));
    for (const date of [...counted].sort(cmp)) {
      const codes = dayAnomalies({
        day: clock.get(date) ?? null,
        scheduled: isScheduledDay(this.schedule, date),
        coveredHalves: this.coveredHalves(date),
        rules,
      });
      for (const code of codes) this.out.anomaly(code, this.p.personId, routeId);
    }
    for (const date of [...counted].sort(cmp)) {
      if (isoWeekday(date) !== 1) continue;
      const week = Array.from({ length: 7 }, (_, i) => addDays(date, i));
      if (!week.every((d) => counted.has(d))) continue;
      let worked = 0;
      let expectedHalfMinutes = 0;
      for (const d of week) {
        worked += clock.get(d)?.workedMinutes ?? 0;
        if (!this.workingDay(d)) continue;
        const daily = expectedDailyMinutes(this.schedule, this.baseOn(d)?.weeklyMinutes ?? null);
        expectedHalfMinutes += daily * (2 - this.coveredHalves(d));
      }
      const expected = Math.round(expectedHalfMinutes / 2);
      if (expected === 0) continue;
      const code = weekDeviation({ workedMinutes: worked, expectedMinutes: expected, rules });
      if (code !== null) this.out.anomaly(code, this.p.personId, routeId);
    }
  }

  /** D-23: consecutive days with the same (basis, amount, currency, route) form a segment, prorated by calendar days. */
  private monthlyLines(): void {
    const { timeline } = this;
    const monthDays = this.env.days.length;
    let i = 0;
    while (i < timeline.length) {
      const first = timeline[i] as DayValue;
      let j = i + 1;
      while (j < timeline.length && sameValue(timeline[j] as DayValue, first)) j += 1;
      if (first.basis === "monthly" && first.amount !== null) {
        const segDays = j - i;
        const amount = mulDivRound(first.amount, BigInt(segDays), BigInt(monthDays));
        const rate = formatMinor(first.amount, first.currency);
        const breakdown =
          segDays === monthDays ? `${rate} monthly` : `${segDays}/${monthDays} days × ${rate}`;
        const source = first.raised ? "raise" : "terms";
        this.out.personLine(
          this.p.personId,
          first.routeId,
          "base",
          amount,
          first.currency,
          breakdown,
          source,
        );
      }
      i = j;
    }
  }

  /** The covered value shared by every day of an entry, or null when a day is uncovered or the terms change. */
  private entryValue(entry: HrQuantityEntry, covered: ReadonlyMap<string, DayValue>): DayValue | null {
    if (entry.from < this.env.first || entry.to > this.env.last) return null;
    const value = covered.get(entry.from);
    if (!value) return null;
    for (let d = entry.from; d < entry.to; ) {
      d = addDays(d, 1);
      const next = covered.get(d);
      if (!next || !sameValue(next, value)) return null;
    }
    return value;
  }

  /**
   * PD-06: one line per person, basis and currency/route. Each entry is valued at the rate in force on its days
   * (refused when the rate changes inside it); daily terms add paid absence days; products are summed exactly and
   * rounded once.
   */
  private quantityLine(spec: QuantitySpec): void {
    const { p, out } = this;
    const covered = new Map(this.timeline.filter((v) => v.basis === spec.basis).map((v) => [v.date, v]));
    const firstCovered = covered.values().next().value;
    if (!firstCovered) return;
    // 07.20 (D-25, PD-19): manual inputs win per field; without them, clock facts derive the line.
    if (this.clock !== null && spec.basis === "daily" && (p.inputs?.days.length ?? 0) === 0) {
      this.derivedDailyLines([...covered.values()]);
      return;
    }
    if (this.clock !== null && spec.basis === "hourly" && (p.inputs?.hours.length ?? 0) === 0) {
      this.derivedHourlyLines([...covered.values()]);
      return;
    }
    const lines = new Map<string, QuantityLine>();
    const add = (
      value: DayValue,
      part: Omit<QuantityPart, "qty" | "firstDate">,
      qty: bigint,
      date: string,
    ) => {
      const key = `${value.currency}|${value.routeId ?? ""}`;
      const line = lines.get(key) ?? { currency: value.currency, routeId: value.routeId, parts: new Map() };
      lines.set(key, line);
      const partKey = `${part.order}|${part.rate}|${part.minutes ? "m" : ""}`;
      const existing = line.parts.get(partKey);
      if (existing) existing.qty += qty;
      else line.parts.set(partKey, { ...part, qty, firstDate: date });
    };
    let refused = false;
    const entries = [...((p.inputs && spec.entries(p.inputs)) ?? [])].sort(entryOrder);
    for (const entry of entries) {
      const value = this.entryValue(entry, covered);
      if (!value) {
        refused = true;
        out.anomaly("hours_span_rate_change", p.personId, (covered.get(entry.from) ?? firstCovered).routeId);
        continue;
      }
      const rate = value.amount ?? 0;
      add(
        value,
        { order: 0, singular: spec.singular, plural: spec.plural, rate },
        centi(entry.quantity),
        entry.from,
      );
      if (entry.km !== undefined && value.row.perKmMinor !== null) {
        const perKm = value.row.perKmMinor;
        add(value, { order: 1, singular: "km", plural: "km", rate: perKm }, centi(entry.km), entry.from);
      }
    }
    if (spec.basis === "daily" && p.inputs) {
      for (const absence of [...p.inputs.absences].sort((a, b) => cmp(a.date, b.date))) {
        const value = covered.get(absence.date);
        if (!value) continue;
        const rate = value.amount ?? 0;
        if (absence.kind === "vacation" && value.row.paidVacations) {
          add(
            value,
            { order: 2, singular: "paid vacation day", plural: "paid vacation days", rate },
            CENTI,
            absence.date,
          );
        } else if (absence.kind === "holiday" && value.row.paidHolidays) {
          add(
            value,
            { order: 3, singular: "paid holiday day", plural: "paid holiday days", rate },
            CENTI,
            absence.date,
          );
        }
      }
    }
    if (refused) return;
    if (lines.size === 0) {
      out.anomaly("input_missing", p.personId, firstCovered.routeId);
      return;
    }
    // Review HI-03: approved paid absences and the calendar's paid holidays reach entered days and hours too (a person
    // whose clock does not count, or whose manager typed the month), each date once: a manual absence wins on its own
    // date. Daily terms add days; hourly terms add the scheduled minutes (D-43). 07.19 snapshots carry neither.
    if (spec.basis === "daily" || spec.basis === "hourly") {
      for (const value of covered.values()) {
        if (this.manualAbsences.has(value.date)) continue;
        const cover = this.cover(value);
        if (!cover?.paid) continue;
        const rate = value.amount ?? 0;
        const labels = COVER_INPUT_LABELS[cover.label];
        if (spec.basis === "daily") {
          add(value, { order: labels.order, ...labels.days, rate }, BigInt(cover.halves) * HALF, value.date);
        } else {
          const daily = expectedDailyMinutes(this.schedule, value.row.weeklyMinutes ?? null);
          const minutes = BigInt(Math.round((daily * cover.halves) / 2));
          add(value, { order: labels.order, ...labels.hours, rate, minutes: true }, minutes, value.date);
        }
      }
    }
    for (const line of lines.values()) {
      const parts = [...line.parts.values()].sort(
        (a, b) => a.order - b.order || cmp(a.firstDate, b.firstDate) || a.rate - b.rate,
      );
      // Entered quantities are hundredths; scheduled minutes (hourly paid absences) join over one exact divisor.
      const withMinutes = parts.some((part) => part.minutes);
      let sum = 0n;
      for (const part of parts) {
        const weight = withMinutes ? (part.minutes ? CENTI : 60n) : 1n;
        sum += part.qty * BigInt(part.rate) * weight;
      }
      const text = parts
        .map(
          (part) =>
            `${part.minutes ? `${formatMinutes(Number(part.qty))}${part.singular}` : quantityText(part.qty, part.singular, part.plural)} × ${formatMinorPlain(part.rate, line.currency)}`,
        )
        .join(" + ");
      const amount = roundRational(sum, withMinutes ? CENTI * 60n : CENTI);
      out.personLine(
        p.personId,
        line.routeId,
        "base",
        amount,
        line.currency,
        `${text} ${line.currency}`,
        "input",
      );
    }
  }

  /** PD-06: `deduct` on monthly terms turns missed days into a deduction at the monthly amount in force last. */
  private missedDaysLine(): void {
    const missedDays = this.p.inputs?.missedDays ?? null;
    const last = this.timeline.filter((v) => v.basis === "monthly").at(-1);
    if (!last || last.amount === null) return;
    if (missedDays === null) {
      // 07.20 (D-25, PD-19): without manual missed days, clock facts derive them.
      if (this.clock !== null) this.derivedMissedLine();
      return;
    }
    const policy = last.row.timePolicy ?? this.groups[0]?.timePolicy ?? "monitor";
    const missed = centi(missedDays);
    if (policy !== "deduct" || missed === 0n) return;
    const monthDays = this.env.days.length;
    const amount = 0 - mulDivRound(last.amount, missed, CENTI * BigInt(monthDays));
    const breakdown = `${quantityText(missed, "missed day", "missed days")} × ${formatMinor(last.amount, last.currency)} / ${monthDays} days`;
    this.out.personLine(
      this.p.personId,
      last.routeId,
      "deduction",
      amount,
      last.currency,
      breakdown,
      "input",
    );
  }

  /** D-06: an invoice external's line is the entered invoice amount; nothing is invented without one. */
  private invoiceLine(routeId: string | null): void {
    const invoice = this.p.inputs?.invoice ?? null;
    if (invoice === null) {
      this.out.anomaly("invoice_missing", this.p.personId, routeId);
      return;
    }
    const breakdown = `Invoice ${formatMinor(invoice.amountMinor, invoice.currency)}`;
    this.out.personLine(
      this.p.personId,
      routeId,
      "invoice",
      invoice.amountMinor,
      invoice.currency,
      breakdown,
      "invoice",
    );
  }

  /**
   * PD-04: steps falling on covered days of the period are reported; a gated step is never applied and waits (with a
   * `raise_due` anomaly) until an approval terms row exists for (rule, date) or a newer terms row replaces its base.
   */
  private raiseSteps(): void {
    const { p, out, env } = this;
    const lastValue = this.timeline.at(-1);
    if (!lastValue) return;
    const coveredDates = new Set(this.timeline.map((v) => v.date));
    for (const { date, rule } of this.events) {
      const row = this.baseOn(date);
      if (!row || row.basis === "invoice" || row.amountMinor === null) continue;
      const step = { personId: p.personId, ruleId: rule.id, effectiveOn: date, levelName: rule.levelName };
      const flags = { currency: rule.currency, requiresApproval: rule.requiresApproval };
      if (!rule.requiresApproval) {
        if (!coveredDates.has(date) || date <= row.effectiveFrom || rule.currency !== row.currency) continue;
        const amountMinor = this.valueOn(date)?.amount ?? 0;
        out.dueSteps.push({ ...step, amountMinor, ...flags, applied: true });
        continue;
      }
      const approval = this.rows.find((r) => r.fromRaiseRuleId === rule.id && r.raiseStepOn === date);
      if (approval) {
        if (date >= env.first && date <= env.last) {
          out.dueSteps.push({ ...step, amountMinor: approval.amountMinor ?? 0, ...flags, applied: true });
        }
        continue;
      }
      if (date > lastValue.date || date <= lastValue.row.effectiveFrom) continue;
      if (rule.currency !== row.currency) {
        out.anomaly("raise_currency_mismatch", p.personId, null);
        continue;
      }
      const before = this.valueOn(date)?.amount ?? row.amountMinor;
      out.dueSteps.push({ ...step, amountMinor: applyStep(rule, before), ...flags, applied: false });
      out.anomaly("raise_due", p.personId, null);
    }
  }
}

interface QuantitySpec {
  basis: "daily" | "hourly" | "per_unit";
  entries: (inputs: HrMonthlyInputs) => readonly HrQuantityEntry[];
  singular: string;
  plural: string;
}

const QUANTITY_BASES: readonly QuantitySpec[] = [
  { basis: "daily", entries: (i) => i.days, singular: "day", plural: "days" },
  { basis: "hourly", entries: (i) => i.hours, singular: "h", plural: "h" },
  { basis: "per_unit", entries: (i) => i.units, singular: "unit", plural: "units" },
];

interface QuantityPart {
  order: number;
  singular: string;
  plural: string;
  rate: number;
  qty: bigint;
  firstDate: string;
  /** Review HI-03: `qty` is minutes (an hourly paid absence at scheduled hours), `singular` the label's suffix. */
  minutes?: true;
}

/** Review HI-03: the labels of an approved absence or a holiday added to entered days or hours (07.19's orders). */
const COVER_INPUT_LABELS: Record<
  Cover["label"],
  {
    order: number;
    days: Pick<QuantityPart, "singular" | "plural">;
    hours: Pick<QuantityPart, "singular" | "plural">;
  }
> = {
  vacation: {
    order: 2,
    days: { singular: "paid vacation day", plural: "paid vacation days" },
    hours: { singular: " paid vacation", plural: " paid vacation" },
  },
  holiday: {
    order: 3,
    days: { singular: "paid holiday day", plural: "paid holiday days" },
    hours: { singular: " paid holiday", plural: " paid holiday" },
  },
  absence: {
    order: 4,
    days: { singular: "paid absence day", plural: "paid absence days" },
    hours: { singular: " paid absence", plural: " paid absence" },
  },
};

interface QuantityLine {
  currency: HrCurrency;
  routeId: string | null;
  parts: Map<string, QuantityPart>;
}

/**
 * D-05, D-08, PD-03: pay totals per route and currency; a route funded in another currency converts its pay total once
 * with the latest frozen quote for the pair, then the commission is its own line (percent of the counter-value plus
 * the fixed part). A via-intermediary route funded in its own pay currency is still funded (CR-02): the pay total plus
 * the commission, without FX. Route lines follow every person line, in route id order.
 */
function routeTotals(
  out: MonthBuilder,
  routes: readonly HrEngineRoute[],
  quotes: readonly FxQuote[],
  issues: readonly HrRouteIssue[],
): HrRouteTotals[] {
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
    let funding: HrRouteFunding | null = null;
    let fundingStatus: HrRouteFundingStatus = "none";
    const from = route.payCurrency;
    const to = route.fundingCurrency;
    if (route.kind === "via_intermediary" && to === from) {
      // CR-02: a via route funded in its own pay currency still sends the aggregate and its commission, without FX.
      funding = fundRoute(out, route, routePay[from] ?? 0, from, null);
      fundingStatus = "ok";
    } else if (to !== null && to !== from) {
      const quote = quotes.find(
        (q) => (q.base === from && q.quote === to) || (q.base === to && q.quote === from),
      );
      if (!quote) {
        fundingStatus = "rate_missing";
        out.anomaly("fx_missing", null, route.routeId);
      } else {
        funding = fundRoute(out, route, routePay[from] ?? 0, to, quote);
        fundingStatus = "ok";
      }
    }
    // The build's own findings for this route, in the contract's code order (a route without pay reports none).
    for (const code of HrRouteIssue.shape.code.options) {
      if (issues.some((i) => i.routeId === route.routeId && i.code === code))
        out.anomaly(code, null, route.routeId);
    }
    totals.push({
      routeId: route.routeId,
      kind: route.kind,
      headcount: people.get(route.routeId)?.size ?? 0,
      pay: routePay,
      funding,
      fundingStatus,
    });
  }
  return totals;
}

/**
 * The funding of a via route. With a quote, the pay total is converted once (a `counter_value` line, source `fx`);
 * without one (the funding currency is the pay currency, CR-02) the counter-value is the pay total itself and no FX
 * line is written. The commission line follows either way.
 */
function fundRoute(
  out: MonthBuilder,
  route: HrEngineRoute,
  payTotal: number,
  to: HrCurrency,
  quote: FxQuote | null,
): HrRouteFunding {
  const from = route.payCurrency;
  let counter = payTotal;
  let counterText = `Pay total ${formatMinor(payTotal, from)}, no conversion`;
  if (quote) {
    const converted = convertMinor(payTotal, from, to, quote);
    counter = converted.amountMinor;
    const sign = converted.operation === "multiply" ? "×" : "÷";
    counterText = `${formatMinor(payTotal, from)} ${sign} ${quote.rate} (${fxPairLabel(quote)}, ${quote.label}) = ${formatMinor(counter, to)}`;
  }
  const line = (kind: HrLineKind, amountMinor: number, breakdown: string, source: HrLineSource) =>
    out.lines.push({
      personId: null,
      routeId: route.routeId,
      kind,
      amountMinor,
      currency: to,
      breakdown,
      source,
    });
  if (quote) line("counter_value", counter, counterText, "fx");
  const breakdown = [counterText];
  const percent = parseRational(route.commissionPercent);
  const fixed = route.commissionFixedMinor;
  let commission = 0;
  if (percent.num > 0n || fixed > 0) {
    commission = safeSum(mulDivRound(counter, percent.num, percent.den * CENTI), fixed);
    const fixedText = fixed > 0 ? ` + ${formatMinor(fixed, to)}` : "";
    const text = `${route.commissionPercent} % × ${formatMinor(counter, to)}${fixedText} = ${formatMinor(commission, to)}`;
    line("commission", commission, text, "commission");
    breakdown.push(text);
  }
  return {
    currency: to,
    counterValueMinor: counter,
    commissionMinor: commission,
    totalMinor: safeSum(counter, commission),
    quoteId: quote?.id ?? null,
    breakdown,
  };
}

/** Computes one month from its snapshot. Pure: the same input (in any array order) gives the same output. */
export function computeMonth(raw: HrEngineInput): HrEngineOutput {
  const input = HrEngineInput.parse(raw);
  const routes = [...input.routes].sort((a, b) => cmp(a.routeId, b.routeId));
  const routeMap = new Map(routes.map((r) => [r.routeId, r]));
  const groupMap = new Map(input.groups.map((g) => [g.groupId, g]));
  const days = periodDays(input.period);
  const { first, last } = periodBounds(input.period);
  const env: MonthEnv = {
    days,
    first,
    last,
    groups: groupMap,
    routes: routeMap,
    cutoff: input.timeCutoff ?? null,
    timeFrom: input.timeFrom ?? null,
    rules: input.timeRules ?? {
      minWorkedMinutes: HR_TIME_DEFAULTS.minWorkedMinutes,
      weeklyDeviationPercent: HR_TIME_DEFAULTS.weeklyDeviationPercent,
      longDayMinutes: HR_TIME_DEFAULTS.longDayMinutes,
      longBreakMinutes: HR_TIME_DEFAULTS.longBreakMinutes,
    },
    calendars: new Map((input.calendars ?? []).map((c) => [c.calendarId, new Set(c.dates)])),
  };
  const out = new MonthBuilder(routeMap);
  for (const p of [...input.people].sort((a, b) => cmp(a.personId, b.personId))) {
    new PersonMonth(out, p, env).compute();
  }
  const routeTotalsOut = routeTotals(
    out,
    routes,
    [...input.quotes].sort(quoteOrder),
    input.routeIssues ?? [],
  );
  return {
    period: input.period,
    lines: out.lines,
    anomalies: out.anomalies,
    dueSteps: out.dueSteps,
    withoutTerms: out.withoutTerms,
    routes: routeTotalsOut,
  };
}
