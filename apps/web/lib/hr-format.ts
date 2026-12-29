import {
  formatMinor,
  type HrAnomaly,
  type HrCurrency,
  type HrDueStep,
  type HrFxSource,
  type HrLineSource,
  type HrMonthStatus,
  type HrPayoutStatus,
  type HrPayRoute,
  type HrReceiptStatus,
  type HrRouteKind,
  type HrTermsBasis,
  type HrTimePolicy,
  type Totals,
} from "@ocw/contracts";
import { clockFormat } from "./clock";

/**
 * 07.19 (D-11, D-21, ADR-0054): the HR panel's words. Every amount goes through contracts' `formatMinor` (the same
 * bytes as the engine's breakdowns, the cards and the agent); nothing here adds, converts or rounds money. Periods and
 * calendar days are the organization's own strings, written without a locale or a time zone.
 */

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const BASIS: Record<HrTermsBasis, string> = {
  monthly: "a month",
  daily: "a day",
  hourly: "an hour",
  per_unit: "a unit",
  invoice: "by invoice",
};

/** "a month", "an hour", "by invoice". */
export function basisLabel(basis: HrTermsBasis): string {
  return BASIS[basis];
}

/** `"2026-12"` → "December 2026". */
export function periodLabel(period: string): string {
  const [year, month] = period.split("-");
  const name = MONTHS[Number(month) - 1];
  return name && year ? `${name} ${year}` : period;
}

/** `"2026-01-01"` → "1 Jan 2026" (a calendar day of the organization, never shifted by a zone). */
export function dateLabel(date: string): string {
  const [year, month, day] = date.split("-");
  const name = MONTHS[Number(month) - 1];
  return name && year && day ? `${Number(day)} ${name.slice(0, 3)} ${year}` : date;
}

/** The day an instant falls on in `timeZone` (default: the browser's), as "29 Dec 2026". */
export function instantDateLabel(iso: string, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
  return dateLabel(parts);
}

/** An instant with its time in `timeZone`, as "Thu 24 Dec 2026, 09:00". */
export function instantLabel(iso: string, timeZone: string): string {
  const date = instantDateLabel(iso, timeZone);
  const time = clockFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(new Date(iso));
  return `${weekday} ${date}, ${time}`;
}

/** "1,240.00 USD a month"; invoice terms carry no amount: "By invoice, in EUR". */
export function termsAmountLine(terms: {
  basis: HrTermsBasis;
  amountMinor: number | null;
  currency: HrCurrency;
}): string {
  if (terms.basis === "invoice" || terms.amountMinor === null) return `By invoice, in ${terms.currency}`;
  return `${formatMinor(terms.amountMinor, terms.currency)} ${basisLabel(terms.basis)}`;
}

const ROUTE_KIND: Record<HrRouteKind, string> = {
  direct: "Direct",
  via_intermediary: "Via intermediary",
  invoice: "By invoice",
};

export function routeKindLabel(kind: HrRouteKind): string {
  return ROUTE_KIND[kind];
}

const TIME_POLICY: Record<HrTimePolicy, string> = {
  monitor: "Monitor only",
  deduct: "Deduct missed days",
};

export function timePolicyLabel(policy: HrTimePolicy): string {
  return TIME_POLICY[policy];
}

const PAYOUT_STATUS: Record<HrPayoutStatus, string> = {
  pending: "Pending",
  paid: "Paid",
  problem: "Problem",
  void: "Cancelled",
};

export function payoutStatusLabel(status: HrPayoutStatus): string {
  return PAYOUT_STATUS[status];
}

const FX_SOURCE: Record<HrFxSource, { short: string; long: string }> = {
  airwallex: { short: "Airwallex", long: "Airwallex live rate" },
  ecb: { short: "ECB", long: "ECB reference rate" },
  manual: { short: "Manual", long: "Manual rate, entered each month" },
};

/** "Airwallex" in tables; "Airwallex live rate" in forms. */
export function fxSourceLabel(source: HrFxSource, long = false): string {
  return long ? FX_SOURCE[source].long : FX_SOURCE[source].short;
}

/** A route's commission as stored: "0.5 %", "0.5 % + 2.00 EUR", or "—" when the route has no funding step. */
export function commissionLabel(
  route: Pick<HrPayRoute, "fundingCurrency" | "commissionPercent" | "commissionFixedMinor">,
): string {
  if (route.fundingCurrency === null) return "—";
  const fixed = route.commissionFixedMinor;
  const percent = `${route.commissionPercent} %`;
  return fixed > 0 ? `${percent} + ${formatMinor(fixed, route.fundingCurrency)}` : percent;
}

// ── Month tab (07.19-18) ───────────────────────────────────────────────────────────────────────────────────────────

const MONTH_STATUS: Record<HrMonthStatus, string> = {
  draft: "Draft",
  proposed: "In review",
  confirmed: "Confirmed",
  paying: "Confirmed",
  closed: "Paid",
};

/** The stepper's words: draft "Draft", proposed "In review", confirmed and paying "Confirmed", closed "Paid". */
export function monthStatusLabel(status: HrMonthStatus): string {
  return MONTH_STATUS[status];
}

/** `"2026-12-28"` → "28 Dec" (the year is the period's, already on screen). */
export function dayMonthLabel(date: string): string {
  const [, month, day] = date.split("-");
  const name = MONTHS[Number(month) - 1];
  return name && day ? `${Number(day)} ${name.slice(0, 3)}` : date;
}

/** The day an instant falls on in `timeZone`, as "26 Dec". */
export function instantDayMonthLabel(iso: string, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
  return dayMonthLabel(parts);
}

/** A route's pay-by day in the period's month: `("2026-12", 28)` → "28 Dec". */
export function payByLabel(period: string, day: number): string {
  return dayMonthLabel(`${period}-${String(day).padStart(2, "0")}`);
}

/** The API's totals per currency, each formatted, in the order given. */
export function totalsParts(totals: Totals): string[] {
  return (Object.entries(totals) as [HrCurrency, number | undefined][])
    .filter((e): e is [HrCurrency, number] => e[1] !== undefined)
    .map(([currency, minor]) => formatMinor(minor, currency));
}

/** "8,264.50 USD · 1,540.00 EUR" (never summed across currencies); "Nothing to pay" when empty. */
export function totalsLine(totals: Totals, separator = " · "): string {
  const parts = totalsParts(totals);
  return parts.length ? parts.join(separator) : "Nothing to pay";
}

/** "1 person", "3 people". */
export function peopleCount(n: number): string {
  return n === 1 ? "1 person" : `${n} people`;
}

const LINE_SOURCE: Record<HrLineSource, string> = {
  terms: "From terms",
  input: "From inputs",
  invoice: "Invoice",
  adjustment: "Adjustment",
  raise: "Raise",
  fx: "Exchange rate",
  commission: "Commission",
  time: "From the clock",
  import: "Imported",
};

/** Where an engine line comes from, in words. */
export function lineSourceLabel(source: HrLineSource): string {
  return LINE_SOURCE[source];
}

// ── Receipts (07.21, D-24, PD-10) ─────────────────────────────────────────────────────────────────────────────────

const RECEIPT_STATUS: Record<HrReceiptStatus, string> = {
  received: "Received",
  problem: "Problem reported",
};

/** A paid payout's receipt in words; "" while nothing has been paid (nothing to confirm yet). */
export function receiptLabel(
  status: HrReceiptStatus | null | undefined,
  payoutStatus: HrPayoutStatus,
): string {
  if (payoutStatus !== "paid") return "";
  return status ? RECEIPT_STATUS[status] : "Waiting for the person's answer";
}

/** A route's received count as the API counts it: "Received 1 of 2". */
export function receivedSummary(counts: { done: number; total: number }): string {
  return `Received ${counts.done} of ${counts.total}`;
}

/** The period (`YYYY-MM`) `now` falls in, in `timeZone` (the organization's), as the API's Build now picks it. */
export function currentPeriodIn(timeZone: string | undefined, now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${year}-${month}`;
}

// ── vs last month (display only, D-11, T-07.19-18-02) ───────────────────────────────────────────────────────────

/** A difference is highlighted when it moves more than this share of last month's amount. Display only. */
export const DELTA_HIGHLIGHT_PERCENT = 10;

const entriesOf = (t: Totals) =>
  (Object.entries(t) as [HrCurrency, number | undefined][]).filter(
    (e): e is [HrCurrency, number] => e[1] !== undefined,
  );

/**
 * This month minus last month, per currency, in integer minor units (the one number the panel computes, for display
 * only; never sent anywhere). A currency present in one month only counts as zero in the other. Null without a
 * previous month.
 */
export function deltaMinor(totals: Totals, previous: Totals | null): Totals | null {
  if (previous === null) return null;
  const out: Totals = {};
  for (const [currency, minor] of entriesOf(totals)) out[currency] = minor - (previous[currency] ?? 0);
  for (const [currency, minor] of entriesOf(previous)) if (!(currency in out)) out[currency] = -minor;
  return out;
}

/** `|Δ| × 100 > previous × 10`, in exact integers (a currency new this month is always highlighted). */
function highlighted(delta: number, previous: number): boolean {
  const magnitude = BigInt(delta < 0 ? -delta : delta);
  const base = BigInt(previous < 0 ? -previous : previous);
  return magnitude * 100n > base * BigInt(DELTA_HIGHLIGHT_PERCENT);
}

export interface DeltaItem {
  currency: HrCurrency;
  /** "+180.00 USD", "-100.01 USD" or "No change". */
  text: string;
  highlight: boolean;
}

/** The "vs last month" cell in words: one item per currency; null when the person was not paid last month ("New"). */
export function deltaItems(totals: Totals, previous: Totals | null): DeltaItem[] | null {
  const delta = deltaMinor(totals, previous);
  if (delta === null || previous === null) return null;
  return entriesOf(delta).map(([currency, minor]) => ({
    currency,
    text: minor === 0 ? "No change" : `${minor > 0 ? "+" : ""}${formatMinor(minor, currency)}`,
    highlight: minor !== 0 && highlighted(minor, previous[currency] ?? 0),
  }));
}

// ── Attention items (D-07) ──────────────────────────────────────────────────────────────────────────────────────

export type AttentionFix =
  | { kind: "person"; href: string; label: string }
  | { kind: "rate"; routeId: string; label: string }
  | { kind: "settings"; href: string; label: string }
  /** 07.20 (D-24): a link to the person's time (the team week, filtered to them). */
  | { kind: "time"; href: string; label: string };

export interface AttentionContext {
  personName: (personId: string) => string;
  routeName: (routeId: string) => string;
  /** The month's due raise steps; a `raise_due` item names its person's first step still waiting for approval. */
  dueSteps: readonly HrDueStep[];
  /** The organization's FX deviation limit (PD-22), "5" by default. */
  fxDeviationPercent: string;
}

const personFix = (personId: string | null, tab: "terms" | "inputs", label: string): AttentionFix =>
  personId === null
    ? { kind: "settings", href: "/hr/people", label: "Open People" }
    : { kind: "person", href: `/hr/people/${personId}?tab=${tab}`, label };

const SETTINGS = (label: string): AttentionFix => ({ kind: "settings", href: "/hr/settings", label });

const timeFix = (personId: string | null, label: string): AttentionFix => ({
  kind: "time",
  href: personId === null ? "/hr/time" : `/hr/time?person=${encodeURIComponent(personId)}`,
  label,
});

/** One attention item in words, with the one link or button that fixes it (D-07). */
export function anomalyText(a: HrAnomaly, ctx: AttentionContext): { text: string; fix: AttentionFix } {
  const who = a.personId === null ? "someone" : ctx.personName(a.personId);
  const route = a.routeId === null ? "a route" : ctx.routeName(a.routeId);
  const rate = (label: string): AttentionFix =>
    a.routeId === null ? SETTINGS("Open settings") : { kind: "rate", routeId: a.routeId, label };
  switch (a.code) {
    case "no_terms":
      return { text: `No pay terms: ${who}`, fix: personFix(a.personId, "terms", "Add terms") };
    case "no_route":
      return { text: `No pay route: ${who}`, fix: personFix(a.personId, "terms", "Set a route") };
    case "route_no_payer":
      return { text: `No payer on ${route}`, fix: SETTINGS("Set a payer") };
    case "route_no_intermediary":
      return { text: `No intermediary on ${route}`, fix: SETTINGS("Set an intermediary") };
    case "fx_missing":
      return { text: `Exchange rate missing for ${route} — the payer was asked`, fix: rate("Enter rate") };
    case "fx_deviation":
      return {
        text: `Rate jumped more than ${ctx.fxDeviationPercent} % on ${route}`,
        fix: rate("Enter rate"),
      };
    case "input_missing":
      return {
        text: `Days, hours or units missing: ${who}`,
        fix: personFix(a.personId, "inputs", "Enter inputs"),
      };
    case "invoice_missing":
      return { text: `Invoice missing: ${who}`, fix: personFix(a.personId, "inputs", "Enter invoice") };
    case "currency_mismatch":
      return {
        text: `Pay currency doesn't match ${route}: ${who}`,
        fix: personFix(a.personId, "terms", "Check terms"),
      };
    case "raise_currency_mismatch":
      return {
        text: `Raise rule in another currency: ${who}`,
        fix: personFix(a.personId, "terms", "Check raise rules"),
      };
    case "hours_span_rate_change":
      return {
        text: `Hours span a pay change: ${who}`,
        fix: personFix(a.personId, "inputs", "Split the hours"),
      };
    case "raise_due": {
      const step = ctx.dueSteps.find((s) => s.personId === a.personId && !s.applied);
      const detail = step
        ? ` (${step.levelName ?? formatMinor(step.amountMinor, step.currency)} from ${dayMonthLabel(step.effectiveOn)})`
        : "";
      return {
        text: `Raise to approve: ${who}${detail}`,
        fix: personFix(a.personId, "terms", "Review raise"),
      };
    }
    case "no_entry":
      return { text: `No clock entry on a working day: ${who}`, fix: timeFix(a.personId, "Open time") };
    case "unclosed_day":
      return { text: `Day without a clock-out: ${who}`, fix: timeFix(a.personId, "Fix the day") };
    case "long_day":
      return { text: `Day over the long-day limit: ${who}`, fix: timeFix(a.personId, "Open time") };
    case "long_break":
      return { text: `Break over the long-break limit: ${who}`, fix: timeFix(a.personId, "Open time") };
    case "hours_over":
      return { text: `More hours than expected in a week: ${who}`, fix: timeFix(a.personId, "Open time") };
    case "hours_under":
      return { text: `Fewer hours than expected in a week: ${who}`, fix: timeFix(a.personId, "Open time") };
    case "invalid_sequence":
      return { text: `Clock entries out of order: ${who}`, fix: timeFix(a.personId, "Fix the day") };
  }
}
