import {
  formatMinor,
  type HrCurrency,
  type HrHistory,
  type HrHistoryPeriod,
  type HrLine,
  type HrLog,
  type HrLogEntry,
  type HrMyPayment,
} from "@ocw/contracts";
import { hrLedger, hrMonthlyInputs, hrMonths, hrPayouts, hrRaiseRules, type Tx } from "@ocw/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { personPayments } from "./me";
import { type RaiseRuleRow, toRaiseRule } from "./rules";
import { listTerms } from "./terms";

/**
 * Phase 07.19 (D-03, D-27, PD-07; ADR-0054, spec §13): a person's pay history and change log, read from the HR tables
 * themselves (never the audit log). History is what was confirmed and paid: the lines of each month's confirmation in
 * force (`app.hr_confirmed_months`; a reopened month shows nothing until it is confirmed again, and the earlier lines
 * stay in the append-only ledger, 07.19 review WR-11) and the live payouts. It runs as the
 * caller (the person's own rows through RLS, or a manager under the HR lens). The log is the managers' (the routes run
 * it under the lens): terms, raise rules, inputs, adjustments and payouts, newest first.
 */

const HISTORY_PERIODS_MAX = 60;
const LINES_PER_PERIOD_MAX = 50;
const PAYOUTS_PER_PERIOD_MAX = 20;
const LOG_MAX = 200;

/**
 * The confirmation in force of each month (`app.hr_confirmed_months`): months reopened since (back to `draft` or
 * `proposed`) are absent.
 */
async function confirmationsInForce(tx: Tx, monthIds: readonly string[]): Promise<Map<string, number>> {
  if (monthIds.length === 0) return new Map();
  const res = await tx.execute(
    sql`select id, confirmation_seq from app.hr_confirmed_months(${`{${[...new Set(monthIds)].join(",")}}`}::uuid[])`,
  );
  return new Map(
    (res.rows as Array<{ id: string; confirmation_seq: number }>).map((r) => [
      r.id,
      Number(r.confirmation_seq),
    ]),
  );
}

/** `GET /hr/people/:id/history`: confirmed months, newest first, for a person the caller already found. */
export async function personHistory(tx: Tx, personId: string): Promise<HrHistory> {
  const lines = await tx
    .select()
    .from(hrLedger)
    .where(and(eq(hrLedger.personId, personId), eq(hrLedger.stage, "confirmed")))
    .orderBy(asc(hrLedger.createdAt), asc(hrLedger.id));
  // WR-11: only the confirmation each month is in now, never a voided one of a reopened month.
  const latest = await confirmationsInForce(
    tx,
    lines.map((l) => l.monthId).filter((id): id is string => id !== null),
  );
  const byMonth = new Map<string, HrHistoryPeriod>();
  for (const l of lines) {
    if (l.monthId === null || l.confirmationSeq !== latest.get(l.monthId)) continue;
    const entry = byMonth.get(l.monthId) ?? {
      period: l.period,
      monthId: l.monthId,
      confirmationSeq: l.confirmationSeq,
      lines: [],
      payouts: [],
    };
    const line: HrLine = {
      personId: l.personId,
      routeId: l.routeId,
      kind: l.kind,
      amountMinor: l.amountMinor,
      currency: l.currency as HrCurrency,
      breakdown: l.breakdown,
      source: l.source,
    };
    if (entry.lines.length < LINES_PER_PERIOD_MAX) entry.lines.push(line);
    byMonth.set(l.monthId, entry);
  }
  const payouts: HrMyPayment[] = await personPayments(tx, personId, Number.MAX_SAFE_INTEGER);
  for (const p of payouts) {
    const entry = byMonth.get(p.monthId);
    if (entry && entry.payouts.length < PAYOUTS_PER_PERIOD_MAX) entry.payouts.push(p);
  }
  const periods = [...byMonth.values()]
    .sort((a, b) => b.period.localeCompare(a.period) || a.monthId.localeCompare(b.monthId))
    .slice(0, HISTORY_PERIODS_MAX);
  return { personId, periods };
}

const BASIS = {
  monthly: "monthly",
  daily: "per day",
  hourly: "per hour",
  per_unit: "per unit",
  invoice: "by invoice",
} as const;

function ruleSummary(rule: RaiseRuleRow): string {
  if (rule.disabled) return "Raise rule disabled";
  const r = toRaiseRule(rule);
  const when =
    r.kind === "after_months"
      ? `after ${r.months} months`
      : r.kind === "every_months"
        ? `every ${r.months} months`
        : `on ${r.onDate}`;
  const amount =
    r.kind === "every_months"
      ? `+${formatMinor(r.deltaMinor ?? 0, r.currency)}`
      : formatMinor(r.amountMinor ?? 0, r.currency);
  const level = r.levelName ? ` (${r.levelName})` : "";
  const gate = r.requiresApproval ? ", needs approval" : "";
  const replaces = r.supersedes ? ", replaces an earlier rule" : "";
  return `Raise rule ${when}: ${amount}${level}${gate}${replaces}`;
}

const iso = (v: string): string => new Date(v).toISOString();

/** `GET /hr/people/:id/log` (managers, under the HR lens): newest first, at most 200 events. */
export async function personLog(tx: Tx, personId: string): Promise<HrLog> {
  const out: HrLogEntry[] = [];
  for (const t of await listTerms(tx, personId)) {
    const amount = t.amountMinor === null ? "" : ` ${formatMinor(t.amountMinor, t.currency)}`;
    out.push({
      at: t.createdAt,
      kind: "terms",
      refId: t.id,
      period: null,
      byUserId: t.createdBy,
      byAgentId: t.createdByAgentId,
      summary: `Terms from ${t.effectiveFrom}: ${BASIS[t.basis]}${amount}${t.corrects ? " (correction)" : ""}`,
    });
  }
  const rules = await tx.select().from(hrRaiseRules).where(eq(hrRaiseRules.personId, personId));
  for (const r of rules) {
    out.push({
      at: iso(r.createdAt),
      kind: "raise_rule",
      refId: r.id,
      period: null,
      byUserId: r.createdBy,
      byAgentId: null,
      summary: ruleSummary(r),
    });
  }
  const inputs = await tx.select().from(hrMonthlyInputs).where(eq(hrMonthlyInputs.personId, personId));
  for (const i of inputs) {
    const parts = [
      `${(i.days as unknown[]).length} day entries`,
      `${(i.hours as unknown[]).length} hour entries`,
      `${(i.units as unknown[]).length} unit entries`,
      `${(i.absences as unknown[]).length} absences`,
    ];
    if (i.missedDays !== null) parts.push(`${i.missedDays} missed days`);
    if (i.invoiceMinor !== null && i.invoiceCurrency !== null) {
      parts.push(`invoice ${formatMinor(i.invoiceMinor, i.invoiceCurrency as HrCurrency)}`);
    }
    out.push({
      at: iso(i.updatedAt),
      kind: "inputs",
      refId: i.id,
      period: i.period,
      byUserId: i.updatedBy,
      byAgentId: null,
      summary: `Inputs for ${i.period}: ${parts.join(", ")}`,
    });
  }
  const adjustments = await tx
    .select()
    .from(hrLedger)
    .where(and(eq(hrLedger.personId, personId), eq(hrLedger.stage, "agreed")));
  for (const a of adjustments) {
    out.push({
      at: iso(a.createdAt),
      kind: "adjustment",
      refId: a.id,
      period: a.period,
      byUserId: a.createdBy,
      byAgentId: a.createdByAgentId,
      summary: `${a.breakdown} (${formatMinor(a.amountMinor, a.currency as HrCurrency)})`,
    });
  }
  const payouts = await tx
    .select({ payout: hrPayouts, period: hrMonths.period })
    .from(hrPayouts)
    .innerJoin(hrMonths, eq(hrMonths.id, hrPayouts.monthId))
    .where(eq(hrPayouts.personId, personId));
  for (const { payout: p, period } of payouts) {
    out.push({
      at: iso(p.paidAt ?? p.updatedAt),
      kind: "payout",
      refId: p.id,
      period,
      byUserId: p.paidBy,
      byAgentId: null,
      summary: `Payout for ${period}: ${formatMinor(p.amountMinor, p.currency as HrCurrency)}, ${p.status}`,
    });
  }
  return out
    .map((e) => ({ ...e, summary: e.summary.slice(0, 300) }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.refId.localeCompare(a.refId))
    .slice(0, LOG_MAX);
}
