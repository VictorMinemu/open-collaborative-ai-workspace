import {
  formatMinor,
  type HrCurrency,
  type HrFxSource,
  type HrLineSource,
  type HrMonthStatus,
  type HrPayoutStatus,
  type HrPayRoute,
  type HrRouteKind,
  type HrTermsBasis,
  type HrTimePolicy,
  type Totals,
} from "@ocw/contracts";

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
  const time = new Intl.DateTimeFormat("en-GB", {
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
};

/** Where an engine line comes from, in words. */
export function lineSourceLabel(source: HrLineSource): string {
  return LINE_SOURCE[source];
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
