import {
  type AgentCardField,
  type ApprovalHeadline,
  FxQuote,
  formatMinor,
  type HrAnomalyCode,
  type HrCurrency,
  HrEngineInput,
  HrEngineOutput,
  type HrRouteFunding,
  periodBounds,
  type Totals,
} from "@ocw/contracts";
import {
  conversationMembers,
  conversations,
  hrLedger,
  hrMonths,
  hrPayRoutes,
  hrQuestions,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { conflict } from "../../lib/errors";
import {
  type ApplyResult,
  type ApprovalKind,
  type ApprovalRow,
  type ApprovalService,
  actionHash,
} from "../approval";
import type { PermissionService } from "../organization";
import { decideHr, listHrManagers, openInHr, withHrLens } from "./access";
import { loadEngineInput } from "./load";
import { openPayouts } from "./payouts";
import { rebuildStaleMonth } from "./stale";

/**
 * Phase 07.19 (D-09, D-26, D-27, D-36, PD-12, PD-17, Pitfall 5; ADR-0054): `hr.month_confirm`, the one Confirm of a
 * built month. `server_apply`, 30 days. The job that built the month requests it and mirrors it as ONE platform `hr`
 * card (Confirm month / Not now / Open in panel) in the managers' conversation; the panel decides the same request
 * through `POST /approvals/:id/decision`, so card and panel share one audited path.
 *
 * - Hash tuple `[month.id, period, snapshot_hash, build_seq]`: a rebuild bumps `build_seq` (and the hash of new
 *   facts), so a stale card answers `approval_action_changed` and the job closes it as gone (`month_rebuilt`).
 * - Deciders: whoever holds `hr.manage` now (the resolver, live at every read and decision).
 * - Every hook reads the month the same way (`readMonth`): a user-less transaction (the job) reads it directly; a
 *   person's reads go through the HR lens, set only after the resolver allowed them `hr.manage` (a non-manager reads
 *   nothing).
 * - The card and the inbox view are non-personal (PD-17): period, pay-by, headcount, totals per route and attention
 *   counts; never a person's name or amount. Per-person lines live only in the panel. A total never lets one person's
 *   pay be derived (07.19 review WR-05, `summaryAudience`): a route of one shows its total only to one manager (their
 *   1:1 DM, their own inbox); where readers are all managers a route of one shows its count; where anyone else reads,
 *   every route shows its count only.
 * - `apply` re-locks the month, requires `proposed`, the same hash and the same stored facts (07.19 review CR-01: a
 *   fact edited since the build answers `month_stale`, and `settled` queues the rebuild), writes the `confirmed` ledger
 *   lines of the next confirmation and one payout per person and route, and audits `hr.month_confirmed` with ids and
 *   counts only.
 */

export const HR_MONTH_CONFIRM_KIND = "hr.month_confirm";
const RESOURCE_TYPE = "hr_month";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GONE_TITLE = "These payments are no longer available";
/** What the request is, for someone who has never seen one (a headline's context: at most 120 characters). */
const WHAT_IT_DOES =
  "Check who gets paid and how much. Confirming tells the payers what to send. No money moves.";
const panelTarget = (month: Pick<MonthRow, "period">) => `/hr/month?period=${month.period}`;

export type MonthRow = typeof hrMonths.$inferSelect;

/** The months' readers: the job (user-less) directly; a person only through the HR lens, as a manager. */
export async function readAsHr<T>(
  tx: Tx,
  perms: PermissionService,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  const userId = tenantOf(tx).userId ?? null;
  if (!userId) return { ok: true, value: await fn() };
  if (!(await decideHr(tx, perms, userId, "hr.manage"))) return { ok: false };
  return { ok: true, value: await withHrLens(tx, perms, userId, fn) };
}

async function loadMonth(tx: Tx, id: string): Promise<MonthRow | null> {
  const [row] = await tx.select().from(hrMonths).where(eq(hrMonths.id, id)).limit(1);
  return row ?? null;
}

/** The month a request names, as this transaction may read it: `undefined` = not allowed to read, null = gone. */
async function readMonth(tx: Tx, perms: PermissionService, id: string): Promise<MonthRow | null | undefined> {
  const read = await readAsHr(tx, perms, () => loadMonth(tx, id));
  return read.ok ? read.value : undefined;
}

/** PD-12: the stored action of a month confirm. */
export function monthAtoms(m: Pick<MonthRow, "id" | "period" | "snapshotHash" | "buildSeq">) {
  return [m.id, m.period, m.snapshotHash, m.buildSeq] as const;
}

export function monthHash(m: Pick<MonthRow, "id" | "period" | "snapshotHash" | "buildSeq">): string {
  return actionHash(HR_MONTH_CONFIRM_KIND, monthAtoms(m));
}

// ---------------------------------------------------------------- wording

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
];

/** `2026-12` → `December 2026`. */
export function periodLabel(period: string): string {
  const [y, m] = period.split("-");
  return `${MONTHS[Number(m) - 1] ?? m} ${y}`;
}

/** Totals per currency, ascending by currency: `1,500.00 EUR + 1,240.00 USD`. */
export function totalsText(totals: Totals): string {
  return (Object.entries(totals) as Array<[HrCurrency, number]>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, minor]) => formatMinor(minor, currency))
    .join(" + ");
}

const ATTENTION: Record<HrAnomalyCode, [string, string]> = {
  no_terms: ["without terms", "without terms"],
  no_route: ["person without a route", "people without a route"],
  route_no_payer: ["route without a payer", "routes without a payer"],
  route_no_intermediary: ["route without an intermediary", "routes without an intermediary"],
  fx_missing: ["rate missing", "rates missing"],
  fx_deviation: ["rate off its last value", "rates off their last value"],
  input_missing: ["input missing", "inputs missing"],
  invoice_missing: ["invoice missing", "invoices missing"],
  currency_mismatch: ["currency mismatch", "currency mismatches"],
  raise_currency_mismatch: ["raise in another currency", "raises in another currency"],
  hours_span_rate_change: ["hours across a rate change", "hours across a rate change"],
  raise_due: ["raise to approve", "raises to approve"],
  // 07.20 (D-24): the time codes. The limits are the organization's, so no threshold is named here.
  no_entry: ["day without a clock entry", "days without a clock entry"],
  unclosed_day: ["unclosed day", "unclosed days"],
  long_day: ["long day", "long days"],
  long_break: ["long break", "long breaks"],
  hours_over: ["week over the expected hours", "weeks over the expected hours"],
  hours_under: ["week under the expected hours", "weeks under the expected hours"],
  invalid_sequence: ["day with clock entries out of order", "days with clock entries out of order"],
};

/**
 * Counts per anomaly code in the code order of the contract: `1 without terms · 2 raises to approve`. `except` leaves
 * out codes the caller words itself (the card's per-route FX items).
 */
export function attentionText(
  output: HrEngineOutput,
  except: ReadonlySet<HrAnomalyCode> = new Set(),
): string | null {
  const counts = new Map<HrAnomalyCode, number>();
  for (const a of output.anomalies) {
    if (!except.has(a.code)) counts.set(a.code, (counts.get(a.code) ?? 0) + 1);
  }
  const parts = (Object.keys(ATTENTION) as HrAnomalyCode[])
    .filter((code) => counts.has(code))
    .map((code) => {
      const n = counts.get(code) ?? 0;
      const [one, many] = ATTENTION[code];
      return `${n} ${n === 1 ? one : many}`;
    });
  return parts.length ? parts.join(" · ") : null;
}

/**
 * The people in the month: everyone with at least one line plus everyone left without terms (still in the pay run,
 * listed under attention). A person paid on two routes counts once.
 */
export function headcountOf(output: HrEngineOutput): number {
  const people = new Set(output.lines.map((l) => l.personId).filter((id): id is string => id !== null));
  for (const id of output.withoutTerms) people.add(id);
  return people.size;
}

/** The FX quotes frozen in the month's snapshot, by id (07.19-11). */
function frozenQuotes(month: MonthRow): Map<string, FxQuote> {
  const raw = (month.snapshot as { quotes?: unknown } | null)?.quotes;
  const parsed = z.array(FxQuote).safeParse(raw ?? []);
  const out = new Map<string, FxQuote>();
  for (const q of parsed.success ? parsed.data : []) if (q.id) out.set(q.id, q);
  return out;
}

/** D-08: ` · fund 7,640.94 EUR (1.087015, Airwallex, 24 Dec 2026 09:00)`: the funding total and the frozen rate. */
function fundingText(funding: HrRouteFunding | null, quotes: Map<string, FxQuote>): string {
  if (!funding) return "";
  const quote = funding.quoteId ? quotes.get(funding.quoteId) : undefined;
  const rate = quote ? ` (${quote.rate}, ${quote.label})` : "";
  return ` · fund ${formatMinor(funding.totalMinor, funding.currency)}${rate}`;
}

/** The anomaly codes the card words per route (`FX missing: Provider — payer asked`). */
const FX_WORDED: ReadonlySet<HrAnomalyCode> = new Set(["fx_missing", "route_no_payer"]);

/**
 * 07.19-11 (D-07, PD-22): one item per route left without a rate and what happens next: the payer was asked (an open
 * `fx_rate` question), there is nobody to ask, or the question could not be posted. Read as the month's reader (the
 * job, or a manager under the lens: the caller wraps it in `readAsHr`).
 */
async function fxAttention(
  tx: Tx,
  month: MonthRow,
  output: HrEngineOutput,
  routes: Map<string, { name: string }>,
): Promise<string[]> {
  const missing = output.routes.filter((r) => r.fundingStatus === "rate_missing").map((r) => r.routeId);
  if (missing.length === 0) return [];
  const open = await tx
    .select({ routeId: hrQuestions.routeId })
    .from(hrQuestions)
    .where(
      and(
        eq(hrQuestions.kind, "fx_rate"),
        eq(hrQuestions.monthId, month.id),
        eq(hrQuestions.status, "open"),
        inArray(hrQuestions.routeId, missing),
      ),
    );
  const asked = new Set(open.map((q) => q.routeId));
  const noPayer = new Set(output.anomalies.filter((a) => a.code === "route_no_payer").map((a) => a.routeId));
  return missing.map((routeId) => {
    const next = asked.has(routeId)
      ? "payer asked"
      : noPayer.has(routeId)
        ? "no payer to ask"
        : "payer not reached";
    return `FX missing: ${clip(routes.get(routeId)?.name ?? "Route", 60)} — ${next}`;
  });
}

/**
 * WR-05: who reads a month summary. `one_manager`: one person who holds `hr.manage` (their 1:1 DM, their own inbox);
 * `managers`: every human reader holds it; `anyone`: someone else may read it (a public channel, a member who is not
 * a manager, or a conversation this transaction cannot read).
 */
export type SummaryAudience = "one_manager" | "managers" | "anyone";

export async function summaryAudience(
  tx: Tx,
  perms: PermissionService,
  conversationId: string | null,
): Promise<SummaryAudience> {
  if (!conversationId) return "anyone";
  const [conv] = await tx
    .select({ kind: conversations.kind, visibility: conversations.visibility })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!conv || conv.visibility === "public") return "anyone";
  const humans = await tx
    .select({ id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(
      and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.memberKind, "user")),
    );
  if (humans.length === 0) return "anyone";
  for (const h of humans) {
    if (!(await decideHr(tx, perms, h.id, "hr.manage"))) return "anyone";
  }
  return conv.kind === "dm" && humans.length === 1 ? "one_manager" : "managers";
}

/** A route's field value for `audience` (WR-05). */
function routeValue(r: HrEngineOutput["routes"][number], audience: SummaryAudience, amounts: string): string {
  const count = `${r.headcount} ${r.headcount === 1 ? "person" : "people"}`;
  if (audience === "anyone" || (audience === "managers" && r.headcount < 2)) return count;
  return amounts;
}

interface MonthSummary {
  title: string;
  fields: AgentCardField[];
  summary: string;
  attention: boolean;
  /** The month in the HR panel. */
  target: string;
}

const clip = (v: string, max: number) => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

const SHORT_MONTHS = MONTHS.map((m) => m.slice(0, 3));

/**
 * 07.20 (D-40, PD-18): a month built mid-period counts the days after its time cutoff as worked; the card says so (no
 * person data). Only when the cutoff falls inside the period (first day ≤ cutoff < last day): a month built before it
 * started, after it ended or without time facts reads as in 07.19.
 */
function cutoffText(month: MonthRow): string | null {
  const snapshot = month.snapshot as { timeCutoff?: unknown; people?: unknown } | null;
  const cutoff = snapshot?.timeCutoff;
  if (typeof cutoff !== "string") return null;
  // Review HI-03: a month whose clock does not count carries a cutoff too (for later absence decisions); no day of it
  // is "counted as worked", so the card says nothing.
  const people = Array.isArray(snapshot?.people) ? (snapshot.people as { time?: unknown }[]) : [];
  if (!people.some((p) => p.time !== undefined)) return null;
  const { first, last } = periodBounds(month.period);
  if (cutoff < first || cutoff >= last) return null;
  const label = `${Number(cutoff.slice(8, 10))} ${SHORT_MONTHS[Number(cutoff.slice(5, 7)) - 1] ?? ""}`;
  return `Days after ${label} are counted as worked; any difference settles next month.`;
}

/**
 * The non-personal summary of a built month (PD-17), shared by the card and the inbox view: Period, Pay by, People,
 * one field per route (its pay totals, and the funding when one is computed, as `audience` may read them: WR-05),
 * Needs attention. At most 12 fields.
 */
export async function summarizeMonth(
  tx: Tx,
  month: MonthRow,
  audience: SummaryAudience,
): Promise<MonthSummary> {
  const title = `${month.status === "proposed" ? "Payments to confirm" : "Payments"} · ${periodLabel(month.period)}`;
  const output = HrEngineOutput.parse(month.output);
  const routeIds = output.routes.map((r) => r.routeId);
  const routeRows = routeIds.length
    ? await tx
        .select({ id: hrPayRoutes.id, name: hrPayRoutes.name, payByDay: hrPayRoutes.payByDay })
        .from(hrPayRoutes)
        .where(inArray(hrPayRoutes.id, routeIds))
    : [];
  const routes = new Map(routeRows.map((r) => [r.id, r]));
  const people = headcountOf(output);
  const fx = await fxAttention(tx, month, output, routes);
  const rest = attentionText(output, FX_WORDED);
  const cutoff = cutoffText(month);
  const attention = [...fx, ...(rest ? [rest] : []), ...(cutoff ? [cutoff] : [])].join(" · ") || null;

  const fields: AgentCardField[] = [{ label: "Period", value: periodLabel(month.period) }];
  const payBy = routeRows.length ? Math.min(...routeRows.map((r) => r.payByDay)) : null;
  if (payBy !== null) fields.push({ label: "Pay by", value: `${payBy} ${periodLabel(month.period)}` });
  fields.push({ label: "People", value: String(people) });
  const budget = 12 - fields.length - (attention ? 1 : 0);
  const shown = output.routes.length > budget ? output.routes.slice(0, budget - 1) : output.routes;
  const quotes = frozenQuotes(month);
  for (const r of shown) {
    const pay = totalsText(r.pay) || "Nothing to pay";
    fields.push({
      label: clip(routes.get(r.routeId)?.name ?? "Route", 60),
      value: clip(routeValue(r, audience, pay + fundingText(r.funding, quotes)), 500),
    });
  }
  if (shown.length < output.routes.length) {
    fields.push({ label: "Other routes", value: `${output.routes.length - shown.length} more` });
  }
  if (attention) fields.push({ label: "Needs attention", value: clip(attention, 500) });

  const routeCount = output.routes.length;
  const summary =
    `The payments for ${periodLabel(month.period)} are ready: ${people} ${people === 1 ? "person" : "people"} on ` +
    `${routeCount} ${routeCount === 1 ? "route" : "routes"}` +
    (attention ? `; needs attention: ${attention}` : "") +
    ". Confirm it here or open it in the panel.";
  return {
    title,
    fields,
    summary: clip(summary, 2_000),
    attention: attention !== null,
    target: panelTarget(month),
  };
}

// ---------------------------------------------------------------- the kind

export function monthConfirmKind(deps: {
  core: Pick<Core, "audit" | "jobs">;
  perms: PermissionService;
  /** 07.19-14: the mark requests Confirm opens (the service the kinds are registered on). */
  approvals: () => ApprovalService;
}): ApprovalKind {
  const { core, perms } = deps;

  /**
   * The month's summary, read entirely as the month's reader (the HR lens for a manager, PD-08). `where`: the card's
   * conversation (WR-05: its readers decide what it shows), or `inbox` for a manager's own view.
   */
  async function summaryOf(tx: Tx, monthId: string, where: "card" | "inbox"): Promise<MonthSummary | null> {
    const read = await readAsHr(tx, perms, async () => {
      const month = await loadMonth(tx, monthId);
      if (!month?.output) return null;
      const audience =
        where === "inbox" ? "one_manager" : await summaryAudience(tx, perms, month.conversationId);
      return summarizeMonth(tx, month, audience);
    });
    return read.ok ? read.value : null;
  }

  async function storedMonth(tx: Tx, row: ApprovalRow): Promise<MonthRow> {
    const month = await readMonth(tx, perms, row.resourceId);
    if (!month) throw conflict(GONE_TITLE, "month_gone");
    return month;
  }

  return {
    kind: HR_MONTH_CONFIRM_KIND,
    mode: "server_apply",
    resourceType: RESOURCE_TYPE,
    ttlMs: TTL_MS,

    async hashInput(tx, row) {
      return monthAtoms(await storedMonth(tx, row));
    },

    async canDecide(tx, deciderUserId) {
      return decideHr(tx, perms, deciderUserId, "hr.manage");
    },

    async audience(tx) {
      return listHrManagers(tx, perms);
    },

    async gone(tx, row) {
      const month = await readMonth(tx, perms, row.resourceId);
      if (month === undefined) return null;
      if (month === null) return "month_gone";
      if (monthHash(month) !== row.actionHash) return "month_rebuilt";
      return month.status === "proposed" ? null : "month_not_proposed";
    },

    async isPrivate() {
      return true;
    },

    // 07.19-14: Confirm opens a mark request for every route operator (announced on their `user:` streams).
    async applyTopics(tx, row) {
      const read = await readAsHr(tx, perms, async () => {
        const month = await loadMonth(tx, row.resourceId);
        const ids = month?.output ? HrEngineOutput.parse(month.output).routes.map((r) => r.routeId) : [];
        if (ids.length === 0) return [];
        const ops = await tx
          .select({
            id: hrPayRoutes.id,
            payer: hrPayRoutes.payerUserId,
            relay: hrPayRoutes.intermediaryUserId,
          })
          .from(hrPayRoutes)
          .where(inArray(hrPayRoutes.id, ids));
        // The operators Confirm snapshots (CR-01) and, for older snapshots, the routes' own.
        const snapped = new Map(
          ((month?.snapshot as HrEngineInput | null)?.routes ?? []).map((r) => [r.routeId, r]),
        );
        const people = ops.flatMap((o) => {
          const s = snapped.get(o.id);
          return [o.payer, o.relay, s?.payerUserId ?? null, s?.intermediaryUserId ?? null];
        });
        return [...new Set(people.filter((id): id is string => !!id))];
      });
      return read.ok ? read.value.map((id) => `user:${id}`) : [];
    },

    async view(tx, row) {
      const s = await summaryOf(tx, row.resourceId, "inbox");
      if (!s) return { type: "fields", title: GONE_TITLE, fields: [] };
      return { type: "fields", title: s.title, fields: s.fields };
    },

    async headline(tx, row, viewerUserId): Promise<ApprovalHeadline> {
      const s = await summaryOf(tx, row.resourceId, "inbox");
      if (!s) return { title: GONE_TITLE, context: null, requester: "HR", tags: [] };
      return {
        title: s.title,
        context: WHAT_IT_DOES,
        requester: "HR",
        tags: s.attention ? [{ label: "Needs attention", tone: "warning" }] : [],
        ...(await openInHr(tx, perms, viewerUserId, "hr.manage", s.target, "Open the month")),
      };
    },

    async card(tx, row) {
      const month = await storedMonth(tx, row);
      const s = await summaryOf(tx, row.resourceId, "card");
      if (!s) throw conflict(GONE_TITLE, "month_gone");
      return {
        cardKind: "hr",
        card: {
          kind: "approval",
          title: s.title,
          fields: s.fields,
          status: "pending",
          actions: [{ kind: "open", label: "Open in panel", target: panelTarget(month) }],
          summary: s.summary,
        },
        labels: { approve: "Confirm month", deny: "Not now", open: "Open in panel" },
      };
    },

    async apply(tx, row, ctx): Promise<ApplyResult> {
      return withHrLens(tx, perms, ctx.deciderUserId, async () => {
        const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.id, row.resourceId)).for("update");
        if (month?.status !== "proposed") return { ok: false, code: "month_not_proposed" };
        if (monthHash(month) !== row.actionHash) return { ok: false, code: "month_rebuilt" };
        const snapshot = HrEngineInput.parse(month.snapshot);
        // CR-01: the stored facts are part of what is confirmed. Recomputed under the month lock with the month's own
        // frozen rates: a fact changed since the build refuses the Confirm (`settled` queues the rebuild).
        // 07.20 (PD-18, Pitfall 1): the snapshot's own time cutoff (absent in a month built without time facts, which
        // then reloads exactly as built), so clock taps made since the build never stale it.
        const fresh = await loadEngineInput(tx, {
          period: month.period,
          quotes: snapshot.quotes,
          routeIssues: snapshot.routeIssues,
          timeCutoff: snapshot.timeCutoff,
        });
        if (canonicalHash(fresh) !== month.snapshotHash) return { ok: false, code: "month_stale" };
        const output = HrEngineOutput.parse(month.output);
        const seq = month.confirmationSeq + 1;
        if (output.lines.length > 0) {
          await tx.insert(hrLedger).values(
            output.lines.map((l) => ({
              organizationId: month.organizationId,
              monthId: month.id,
              period: month.period,
              personId: l.personId,
              routeId: l.routeId,
              kind: l.kind,
              stage: "confirmed" as const,
              amountMinor: l.amountMinor,
              currency: l.currency,
              breakdown: l.breakdown,
              source: l.source,
              confirmationSeq: seq,
              createdBy: ctx.deciderUserId,
            })),
          );
        }
        const payouts = await openPayouts(
          { core, approvals: deps.approvals() },
          tx,
          { id: month.id, organizationId: month.organizationId },
          snapshot,
          output,
          seq,
        );
        if (!payouts.ok) return payouts;
        // WR-07: with no payout to make, nothing will ever mark the month paid: it closes now.
        const nothingToPay = payouts.count === 0;
        await tx
          .update(hrMonths)
          .set({
            status: nothingToPay ? "closed" : "confirmed",
            confirmationSeq: seq,
            confirmedAt: sql`now()`,
            confirmedBy: ctx.deciderUserId,
            ...(nothingToPay ? { closedAt: sql`now()` } : {}),
            updatedAt: sql`now()`,
          })
          .where(eq(hrMonths.id, month.id));
        await core.audit.record(tx, {
          action: "hr.month_confirmed",
          resourceType: RESOURCE_TYPE,
          resourceId: month.id,
          metadata: {
            monthId: month.id,
            period: month.period,
            approvalId: row.id,
            confirmationSeq: seq,
            lines: output.lines.length,
            payouts: payouts.count,
            fundings: payouts.fundings,
          },
        });
        // 07.20 (D-40, PD-20): a month confirmed again after a reopen already has time rows citing it; their people are
        // reconciled against this confirmation, so the earlier rows and the new snapshot net out.
        const cited = await tx
          .selectDistinct({ personId: hrLedger.personId })
          .from(hrLedger)
          .where(
            and(
              eq(hrLedger.correctsMonthId, month.id),
              eq(hrLedger.source, "time"),
              eq(hrLedger.stage, "agreed"),
            ),
          );
        const { first, last } = periodBounds(month.period);
        for (const personId of cited
          .map((c) => c.personId)
          .filter((id): id is string => id !== null)
          .sort()) {
          await core.jobs.sendInTx(tx, "hr.time_changed", {
            organizationId: month.organizationId,
            personId,
            from: first,
            to: last,
          });
        }
        return { ok: true };
      });
    },

    // CR-01: a Confirm refused because the facts changed rebuilds the month at once, so a fresh card replaces it.
    async settled(tx, row, ctx) {
      if (row.status !== "failed" || row.resultCode !== "month_stale") return;
      await withHrLens(tx, perms, ctx.deciderUserId, () => rebuildStaleMonth(core, tx, row.resourceId));
    },
  };
}
