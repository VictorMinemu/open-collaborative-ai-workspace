import {
  type FxQuote,
  formatMinor,
  fxPairLabel,
  HR_TOOL_LIMITS,
  type HrAnomaly,
  type HrAnomalyCode,
  type HrCurrency,
  type HrHistory,
  type HrHistoryPeriod,
  type HrLine,
  type HrLineKind,
  type HrMe,
  type HrMonthPersonRow,
  type HrMonthStatus,
  type HrMonthView,
  type HrMyPayment,
  type HrPerson,
  type HrTerms,
  type Totals,
} from "@ocw/contracts";

/**
 * Phase 07.19 (D-21, D-29, D-30, D-36, PD-17; ADR-0054, spec §2): the HR agent's answers, rendered on the server from the
 * stored rows and the engine's output. The model relays these sentences; it never receives raw amounts to combine.
 * Every amount goes through `formatMinor`, every date through `dayName` / `periodName`, and every breakdown is the
 * engine's own string copied verbatim. Pure functions (no I/O, no clock); each answer fits `HR_TOOL_LIMITS.textMaxChars`,
 * long lists are cut with "… and N more".
 */

export const HR_TEXT_MAX = HR_TOOL_LIMITS.textMaxChars;

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = [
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
];

/** `2026-01-01` → `1 Jan 2026` (the one date formatter of the answers). */
export function dayName(isoDate: string): string {
  const [y, m, d] = isoDate.slice(0, 10).split("-");
  return `${Number(d)} ${MONTHS_SHORT[Number(m) - 1] ?? m} ${y}`;
}

/** `2026-12` → `December 2026`. */
export function periodName(period: string): string {
  const [y, m] = period.split("-");
  return `${MONTHS_LONG[Number(m) - 1] ?? m} ${y}`;
}

const clip = (v: string, max: number): string => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

/**
 * `head` lines, then as many `items` as fit, then `tail`; when items are left out, "… and N more" takes their place.
 * The result never exceeds `max` characters (a single oversized line is clipped).
 */
export function fitText(
  head: readonly string[],
  items: readonly string[],
  tail: readonly string[] = [],
): string {
  const max = HR_TEXT_MAX;
  const fixed = [...head, ...tail].join("\n");
  const out: string[] = [...head];
  // Room for the "… and N more" line and the separators.
  const reserve = 40;
  let used = fixed.length;
  let shown = 0;
  for (const item of items) {
    const cost = item.length + 1;
    if (used + cost + reserve > max) break;
    out.push(item);
    used += cost;
    shown += 1;
  }
  if (shown < items.length) out.push(`… and ${items.length - shown} more`);
  out.push(...tail);
  return clip(out.join("\n"), max);
}

/** Totals per currency, ascending by currency: `1,500.00 EUR + 1,240.00 USD`; never a sum across currencies. */
export function totalsLine(totals: Totals): string {
  const parts = (Object.entries(totals) as Array<[HrCurrency, number]>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, minor]) => formatMinor(minor, currency));
  return parts.length ? parts.join(" + ") : "nothing";
}

function totalsOf(lines: readonly Pick<HrLine, "currency" | "amountMinor">[]): Totals {
  const out: Totals = {};
  for (const l of lines) out[l.currency] = (out[l.currency] ?? 0) + l.amountMinor;
  return out;
}

const BASIS_TEXT: Record<Exclude<HrTerms["basis"], "invoice">, string> = {
  monthly: "a month",
  daily: "a day",
  hourly: "an hour",
  per_unit: "per unit",
};

/** `1,240.00 USD a month from 1 Jan 2026`; invoice terms: `paid by invoice in EUR from 1 Jan 2026`. */
export function termsText(t: Pick<HrTerms, "basis" | "amountMinor" | "currency" | "effectiveFrom">): string {
  const from = `from ${dayName(t.effectiveFrom)}`;
  if (t.basis === "invoice" || t.amountMinor === null) return `paid by invoice in ${t.currency} ${from}`;
  return `${formatMinor(t.amountMinor, t.currency)} ${BASIS_TEXT[t.basis]} ${from}`;
}

const KIND_TEXT: Record<HrLineKind, string> = {
  base: "Pay",
  adjustment: "Adjustment",
  bonus: "Bonus",
  deduction: "Deduction",
  invoice: "Invoice",
  counter_value: "Counter-value",
  commission: "Commission",
};

/** One engine line: `Pay: 1,240.00 USD (1,240.00 USD monthly)`; the breakdown verbatim. */
export function lineText(l: Pick<HrLine, "kind" | "amountMinor" | "currency" | "breakdown">): string {
  return `${KIND_TEXT[l.kind]}: ${formatMinor(l.amountMinor, l.currency)} (${clip(l.breakdown, 300)})`;
}

const PAYOUT_TEXT: Record<HrMyPayment["status"], string> = {
  pending: "pending",
  paid: "paid",
  problem: "reported as a problem",
  void: "void",
};

/** `December 2026 · Provider · 1,240.00 USD · paid 28 Dec 2026`. */
export function paymentText(p: HrMyPayment): string {
  const status = p.status === "paid" && p.paidAt ? `paid ${dayName(p.paidAt)}` : PAYOUT_TEXT[p.status];
  return `${periodName(p.period)} · ${clip(p.routeName, 80)} · ${formatMinor(p.amountMinor, p.currency)} · ${status}`;
}

const ANOMALY_TEXT: Record<HrAnomalyCode, string> = {
  no_terms: "no pay terms",
  no_route: "no pay route",
  route_no_payer: "the route has no payer",
  route_no_intermediary: "the route has no intermediary",
  fx_missing: "the exchange rate is missing",
  fx_deviation: "the exchange rate moved past its limit",
  input_missing: "the month's days, hours or units are missing",
  invoice_missing: "the invoice is missing",
  currency_mismatch: "lines in two currencies on one route",
  raise_currency_mismatch: "a raise in another currency",
  hours_span_rate_change: "hours across a rate change",
  raise_due: "a raise step waits for approval",
  // 07.20 (D-24): the time codes; the limits are the organization's settings.
  no_entry: "a working day has no clock entry",
  unclosed_day: "the day has no clock-out",
  long_day: "a day over the long-day limit",
  long_break: "a break over the long-break limit",
  hours_over: "a week over the expected hours",
  hours_under: "a week under the expected hours",
  invalid_sequence: "clock entries out of order",
};

/** `Needs attention: the invoice is missing; a raise step waits for approval` (distinct codes, contract order). */
export function anomaliesText(anomalies: readonly Pick<HrAnomaly, "code">[]): string | null {
  const codes = [...new Set(anomalies.map((a) => a.code))];
  if (codes.length === 0) return null;
  const ordered = (Object.keys(ANOMALY_TEXT) as HrAnomalyCode[]).filter((c) => codes.includes(c));
  return `Needs attention: ${ordered.map((c) => ANOMALY_TEXT[c]).join("; ")}`;
}

const groupList = (ids: readonly string[], groups: ReadonlyMap<string, string>): string =>
  ids.length ? ids.map((id) => clip(groups.get(id) ?? "Unknown group", 80)).join(", ") : "no group";

const STATUS_TEXT: Record<HrPerson["status"], string> = {
  onboarding: "onboarding",
  active: "active",
  left: "left",
};

// ---------------------------------------------------------------- answers

/** The asker has no HR record (not a refusal: there is nothing to show). */
export const NO_RECORD_TEXT =
  "You have no HR record in this workspace yet. An HR manager can add you in the HR panel.";

/** `ocw_hr_me`: the asker's own record. */
export function meText(me: HrMe, groups: ReadonlyMap<string, string>): string {
  if (!me.person) return NO_RECORD_TEXT;
  const p = me.person;
  const head = [
    `Your HR record: ${clip(p.displayName, 120)} (${STATUS_TEXT[p.status]}).`,
    `Group: ${groupList(p.groupIds, groups)}.`,
    me.currentTerms ? `Current terms: ${termsText(me.currentTerms)}.` : "Current terms: none recorded.",
    me.payments.length ? "Last payments:" : "No payments yet.",
  ];
  return fitText(
    head,
    me.payments.map((x) => `- ${paymentText(x)}`),
  );
}

/** `ocw_hr_person`: one person's profile, current terms and last payments. */
export function personText(p: {
  person: HrPerson;
  groups: ReadonlyMap<string, string>;
  currentTerms: HrTerms | null;
  payments: readonly HrMyPayment[];
}): string {
  const { person } = p;
  const head = [
    `${clip(person.displayName, 120)} (${STATUS_TEXT[person.status]}${person.userId ? "" : ", no workspace account"}).`,
    `${person.startDate ? `Started ${dayName(person.startDate)}` : "No start date"}${person.endDate ? `, ended ${dayName(person.endDate)}` : ""}.`,
    `Group: ${groupList(person.groupIds, p.groups)}.`,
    p.currentTerms ? `Current terms: ${termsText(p.currentTerms)}.` : "Current terms: none recorded.",
    p.payments.length ? "Last payments:" : "No payments yet.",
  ];
  return fitText(
    head,
    p.payments.map((x) => `- ${paymentText(x)}`),
  );
}

/** `ocw_hr_people` for a manager in a 1:1 DM: names, groups and statuses. */
export function peopleText(people: readonly HrPerson[], groups: ReadonlyMap<string, string>): string {
  if (people.length === 0) return "No people match.";
  return fitText(
    [`${people.length} ${people.length === 1 ? "person" : "people"}:`],
    people.map(
      (p) =>
        `- ${clip(p.displayName, 120)} · ${groupList(p.groupIds, groups)} · ${STATUS_TEXT[p.status]} (id ${p.id})`,
    ),
  );
}

/** `ocw_hr_people` outside a 1:1 DM (D-36): counts by group and status, never a name. */
export function peopleCountsText(people: readonly HrPerson[], groups: ReadonlyMap<string, string>): string {
  const byGroup = new Map<string, number>();
  const byStatus = new Map<string, number>();
  for (const p of people) {
    const keys = p.groupIds.length ? p.groupIds : [""];
    for (const g of keys) byGroup.set(g, (byGroup.get(g) ?? 0) + 1);
    byStatus.set(p.status, (byStatus.get(p.status) ?? 0) + 1);
  }
  const groupParts = [...byGroup.entries()]
    .map(([id, n]) => [id ? clip(groups.get(id) ?? "Unknown group", 80) : "No group", n] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, n]) => `${name} ${n}`);
  const statusParts = (["active", "onboarding", "left"] as const)
    .filter((s) => byStatus.has(s))
    .map((s) => `${STATUS_TEXT[s]} ${byStatus.get(s)}`);
  return fitText(
    [
      `${people.length} ${people.length === 1 ? "person" : "people"} in HR.`,
      groupParts.length ? `By group: ${groupParts.join(" · ")}.` : "",
      statusParts.length ? `By status: ${statusParts.join(" · ")}.` : "",
      "Names and pay are only shared in a private chat with the HR agent.",
    ].filter((l) => l !== ""),
    [],
  );
}

const MONTH_STATUS_TEXT: Record<HrMonthStatus, string> = {
  draft: "being built",
  proposed: "waiting for confirmation",
  confirmed: "confirmed",
  paying: "confirmed, payments in progress",
  closed: "closed (everyone paid)",
};

export function monthStatusText(status: HrMonthStatus): string {
  return MONTH_STATUS_TEXT[status];
}

/** No month row for the period. */
export function noMonthText(period: string): string {
  return `No pay run for ${periodName(period)} has been built yet.`;
}

/** `ocw_hr_month` outside a 1:1 DM (PD-17): the card's own non-personal fields. */
export function monthSummaryText(p: {
  period: string;
  status: HrMonthStatus;
  fields: readonly { label: string; value: string }[];
}): string {
  return fitText(
    [`Pay run ${periodName(p.period)}: ${MONTH_STATUS_TEXT[p.status]}.`],
    p.fields.map((f) => `${clip(f.label, 80)}: ${clip(f.value, 500)}`),
    ["Per-person amounts are only shared in a private chat with the HR agent, or in the HR panel."],
  );
}

function personRowText(row: HrMonthPersonRow): string {
  const parts = row.lines.map((l) => lineText(l)).join("; ");
  return `- ${clip(row.displayName, 120)}: ${totalsLine(row.totals)} — ${parts}`;
}

/** `ocw_hr_month` for a manager in a 1:1 DM: per route, its totals and funding, then one row per person. */
export function monthManagerText(view: HrMonthView): string {
  const head = [
    `Pay run ${periodName(view.period)}: ${MONTH_STATUS_TEXT[view.status]}. People: ${view.headcount}.`,
  ];
  const items: string[] = [];
  for (const r of view.routes) {
    items.push(`${clip(r.name, 80)} (pay by day ${r.payByDay}): ${totalsLine(r.pay)}`);
    if (r.funding) {
      items.push(
        `  Funding ${formatMinor(r.funding.totalMinor, r.funding.currency)}: ${r.funding.breakdown.join("; ")}`,
      );
    } else if (r.fundingStatus === "rate_missing") {
      items.push("  Funding: the exchange rate is missing");
    }
    for (const row of r.people) items.push(personRowText(row));
  }
  if (view.unrouted.length) {
    items.push("Without a route:");
    for (const row of view.unrouted) items.push(personRowText(row));
  }
  if (view.withoutTerms.length) {
    items.push(`Without terms: ${view.withoutTerms.map((p) => clip(p.displayName, 120)).join(", ")}`);
  }
  const attention = anomaliesText(view.anomalies);
  return fitText(head, items, attention ? [attention] : []);
}

/** `ocw_hr_month` for a member in their DM: their own lines of the period (never the month's other people). */
export function monthOwnText(period: string, entry: HrHistoryPeriod | null): string {
  if (!entry) {
    return `Your pay for ${periodName(period)} is not confirmed yet. Once an HR manager confirms the month, I can tell you the amount.`;
  }
  return fitText(
    [`Your pay for ${periodName(period)} is confirmed: ${totalsLine(totalsOf(entry.lines))}.`],
    [
      ...entry.lines.map((l) => `- ${lineText(l)}`),
      ...entry.payouts.map((x) => `- Payout: ${paymentText(x)}`),
    ],
  );
}

/** `ocw_hr_history`: the last `months` confirmed months of a person, newest first. */
export function historyText(name: string, history: HrHistory, months: number): string {
  const periods = history.periods.slice(0, months);
  if (periods.length === 0) return `${clip(name, 120)} has no confirmed months yet.`;
  const items: string[] = [];
  for (const p of periods) {
    items.push(`${periodName(p.period)}: ${totalsLine(totalsOf(p.lines))}`);
    for (const l of p.lines) items.push(`  - ${lineText(l)}`);
    for (const x of p.payouts) items.push(`  - Payout: ${paymentText(x)}`);
  }
  return fitText([`Pay history of ${clip(name, 120)} (last ${periods.length} confirmed months):`], items);
}

/** `ocw_hr_calc`: the engine's lines for one person and month, with the breakdowns and the total. */
export function calcText(p: {
  name: string;
  period: string;
  lines: readonly HrLine[];
  anomalies: readonly Pick<HrAnomaly, "code">[];
}): string {
  const attention = anomaliesText(p.anomalies);
  return fitText(
    [
      `Calculation for ${clip(p.name, 120)}, ${periodName(p.period)} (from the stored terms and inputs, not saved):`,
    ],
    p.lines.map((l) => `- ${lineText(l)}`),
    [`Total ${totalsLine(totalsOf(p.lines))}`, ...(attention ? [attention] : [])],
  );
}

/** `ocw_hr_simulate`: the engine run on hypothetical terms or inputs; `breakdown = amount` per line. */
export function simulateText(p: {
  name: string;
  period: string;
  lines: readonly HrLine[];
  anomalies: readonly Pick<HrAnomaly, "code">[];
}): string {
  const attention = anomaliesText(p.anomalies);
  const tail = attention ? [attention] : [];
  if (p.lines.length === 1) {
    const [l] = p.lines as [HrLine];
    return fitText(
      [
        `Simulation, not saved: ${clip(l.breakdown, 300)} = ${formatMinor(l.amountMinor, l.currency)}`,
        `(${clip(p.name, 120)}, ${periodName(p.period)})`,
      ],
      [],
      tail,
    );
  }
  return fitText(
    [`Simulation, not saved (${clip(p.name, 120)}, ${periodName(p.period)}):`],
    p.lines.map((l) => `- ${clip(l.breakdown, 300)} = ${formatMinor(l.amountMinor, l.currency)}`),
    [`Total ${totalsLine(totalsOf(p.lines))}`, ...tail],
  );
}

/** `ocw_hr_convert`: `1,000.00 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00) = 919.95 EUR` (engine format). */
export function convertText(p: {
  amountMinor: number;
  from: HrCurrency;
  to: HrCurrency;
  resultMinor: number;
  operation: "multiply" | "divide";
  quote: Pick<FxQuote, "base" | "quote" | "rate" | "label">;
}): string {
  const sign = p.operation === "multiply" ? "×" : "÷";
  return `${formatMinor(p.amountMinor, p.from)} ${sign} ${p.quote.rate} (${fxPairLabel(p.quote)}, ${clip(p.quote.label, 80)}) = ${formatMinor(p.resultMinor, p.to)}`;
}

/** `ocw_hr_fx_rate`: the stored rate as the source gave it (never inverted). */
export function fxRateText(p: {
  quote: Pick<FxQuote, "base" | "quote" | "rate" | "label">;
  fresh: boolean;
  deviation?: boolean;
}): string {
  const { quote } = p;
  const rate = `${fxPairLabel(quote)} ${quote.rate}: 1 ${quote.base} = ${quote.rate} ${quote.quote} (${clip(quote.label, 80)})`;
  const lines = p.fresh
    ? [
        `Fresh rate, stored: ${rate}.`,
        p.deviation
          ? "It moved past the deviation limit from the rate in use, so no month uses it until a manager decides."
          : "No month uses it until the month is built or rebuilt.",
      ]
    : [`Rate in use: ${rate}.`];
  lines.push("For an amount in the other direction, use ocw_hr_convert; never divide or multiply yourself.");
  return clip(lines.join("\n"), HR_TEXT_MAX);
}
