import {
  AGENT_CARD_HR_ROWS_MAX,
  type AgentCardHrLink,
  type AgentCardHrRow,
  type AgentCardStatus,
  formatMinor,
  type HrCurrency,
} from "@ocw/contracts";
import { approvalRequests, hrFundings, hrPayouts, hrPayRoutes, messages, type Tx } from "@ocw/db";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { HrCards } from "../../lib/chat-agent-bridge";
import { convTopic, loadDirectory, updatePlatformCard } from "../chat";

/**
 * Phase 07.19 (D-05, D-35, D-39, PD-23; ADR-0054): the pay-run step cards. The platform posts ONE `hr` card per route
 * step in the operator's DM with the HR agent (`notify.ts`); this file composes what every reader sees on it from the
 * funding and payout rows that name the card, as the reader (RLS: the route's payer and intermediary, or the job):
 *
 * - the payer's card of a via-intermediary route lists its funding (`funding_send`);
 * - the intermediary's card lists the funding they receive (`funding_receive`) and then each payout;
 * - a direct route's payer card lists the payouts.
 *
 * The funding row and the payout rows are different kinds, so every client shows them apart (D-05). A row that waits
 * for an earlier step (the receipt before the payer sent it, a funding without a rate) has no request; every other
 * open row names its `hr.funding_mark` / `hr.payout_mark` request and hash, and its button posts the approval decision
 * route (the panel posts the same). `canMark` is per viewer: an open row they operate. Rows are capped at the contract's
 * 60 (the panel lists every payout).
 */

export type FundingRow = typeof hrFundings.$inferSelect;
export type PayoutRow = typeof hrPayouts.$inferSelect;

/** `send` until the payer marks it sent (`sent_at`), then `receive` (the intermediary's). */
export const fundingStage = (f: Pick<FundingRow, "sentAt">): "send" | "receive" =>
  f.sentAt === null ? "send" : "receive";

/** Who marks the funding's current stage: the payer sends, the intermediary confirms receipt (D-05). */
export const fundingOperator = (f: Pick<FundingRow, "sentAt" | "payerUserId" | "intermediaryUserId">) =>
  fundingStage(f) === "send" ? f.payerUserId : f.intermediaryUserId;

/** The open request of the funding's current stage. */
export const fundingRequestId = (f: Pick<FundingRow, "sentAt" | "sendRequestId" | "receiveRequestId">) =>
  fundingStage(f) === "send" ? f.sendRequestId : f.receiveRequestId;

/** A funding still waiting for its payer's mark: pending, or a problem the payer reported. */
export const fundingOpen = (f: Pick<FundingRow, "sentAt" | "status">): boolean =>
  fundingStage(f) === "send"
    ? f.status === "pending" || f.status === "problem"
    : f.status === "sent" || f.status === "problem";

export const payoutOpen = (p: Pick<PayoutRow, "status">): boolean =>
  p.status === "pending" || p.status === "problem";

/**
 * The pay-run periods of `monthIds` the caller may know (`app.hr_operator_month_periods`: months whose money they move,
 * or every one for a user-less job). Months are the managers' (PD-08); a period is never personal.
 */
export async function operatorPeriods(tx: Tx, monthIds: readonly string[]): Promise<Map<string, string>> {
  if (monthIds.length === 0) return new Map();
  const res = await tx.execute(
    sql`select id, period from app.hr_operator_month_periods(${`{${[...new Set(monthIds)].join(",")}}`}::uuid[])`,
  );
  return new Map((res.rows as Array<{ id: string; period: string }>).map((r) => [r.id, r.period]));
}

const amount = (minor: number | null, currency: string): string =>
  minor === null ? "Waiting for the rate" : formatMinor(minor, currency as HrCurrency);

const byLabel = (a: PayoutRow, b: PayoutRow) =>
  a.payeeLabel < b.payeeLabel ? -1 : a.payeeLabel > b.payeeLabel ? 1 : a.id < b.id ? -1 : 1;

/** The rows a step card shows, read as the reader: fundings naming the card, then its payouts by label. */
async function stepRows(tx: Tx, messageIds: readonly string[]) {
  const ids = [...messageIds];
  const fundings = ids.length
    ? await tx
        .select()
        .from(hrFundings)
        .where(or(inArray(hrFundings.sendCardMessageId, ids), inArray(hrFundings.receiveCardMessageId, ids)))
    : [];
  const payouts = ids.length
    ? (await tx.select().from(hrPayouts).where(inArray(hrPayouts.cardMessageId, ids))).sort(byLabel)
    : [];
  return { fundings, payouts };
}

/** Each pending request among `ids` with its hash (a decided, expired or unknown one is absent). */
async function pendingRequests(tx: Tx, ids: Array<string | null>): Promise<Map<string, string>> {
  const live = [...new Set(ids.filter((id): id is string => id !== null))];
  if (live.length === 0) return new Map();
  const rows = await tx
    .select({ id: approvalRequests.id, actionHash: approvalRequests.actionHash })
    .from(approvalRequests)
    .where(
      and(
        inArray(approvalRequests.id, live),
        eq(approvalRequests.status, "pending"),
        sql`${approvalRequests.expiresAt} > now()`,
      ),
    );
  return new Map(rows.map((r) => [r.id, r.actionHash]));
}

type RowStatus = AgentCardHrRow["status"];

function fundingRowStatus(f: FundingRow, side: "send" | "receive"): RowStatus {
  if (f.status === "void") return "void";
  if (side === "send") {
    if (f.status === "awaiting_rate") return "waiting";
    if (f.sentAt !== null) return "done";
    return f.status === "problem" ? "problem" : "pending";
  }
  if (f.status === "received") return "done";
  if (f.sentAt === null) return "waiting";
  return f.status === "problem" ? "problem" : "pending";
}

function payoutRowStatus(p: PayoutRow): RowStatus {
  if (p.status === "paid") return "done";
  if (p.status === "void") return "void";
  return p.status === "problem" ? "problem" : "pending";
}

interface ComposedStep {
  monthId: string;
  routeId: string;
  rows: Array<AgentCardHrRow & { operatorUserId: string | null }>;
}

/** The composed steps of the cards among `messageIds`, keyed by card message id. */
async function composeSteps(tx: Tx, messageIds: readonly string[]): Promise<Map<string, ComposedStep>> {
  const { fundings, payouts } = await stepRows(tx, messageIds);
  const requests = await pendingRequests(tx, [
    ...fundings.flatMap((f) => [f.sendRequestId, f.receiveRequestId]),
    ...payouts.map((p) => p.requestId),
  ]);
  const dir = fundings.length > 0 ? await loadDirectory(tx) : null;
  const nameOf = (id: string | null, fallback: string) =>
    (id ? dir?.users.get(id)?.displayName : undefined) ?? fallback;
  const steps = new Map<string, ComposedStep>();
  const stepOf = (messageId: string, monthId: string, routeId: string): ComposedStep => {
    const found = steps.get(messageId);
    if (found) return found;
    const created: ComposedStep = { monthId, routeId, rows: [] };
    steps.set(messageId, created);
    return created;
  };
  const ref = (status: RowStatus, requestId: string | null) => {
    const hash =
      status === "pending" || status === "problem" ? requestId && requests.get(requestId) : undefined;
    return hash && requestId
      ? { approvalId: requestId, actionHash: hash }
      : { approvalId: null, actionHash: null };
  };
  for (const f of fundings) {
    if (f.sendCardMessageId && messageIds.includes(f.sendCardMessageId)) {
      const status = fundingRowStatus(f, "send");
      stepOf(f.sendCardMessageId, f.monthId, f.routeId).rows.push({
        kind: "funding_send",
        id: f.id,
        label: `Funding to ${nameOf(f.intermediaryUserId, "the intermediary")}`.slice(0, 160),
        amountText: amount(f.totalMinor, f.currency),
        status,
        ...ref(status, f.sendRequestId),
        operatorUserId: f.payerUserId,
      });
    }
    if (f.receiveCardMessageId && messageIds.includes(f.receiveCardMessageId)) {
      const status = fundingRowStatus(f, "receive");
      stepOf(f.receiveCardMessageId, f.monthId, f.routeId).rows.push({
        kind: "funding_receive",
        id: f.id,
        label: `Funding from ${nameOf(f.payerUserId, "the payer")}`.slice(0, 160),
        amountText: amount(f.totalMinor, f.currency),
        status,
        ...ref(status, f.receiveRequestId),
        operatorUserId: f.intermediaryUserId,
      });
    }
  }
  for (const p of payouts) {
    if (!p.cardMessageId) continue;
    const status = payoutRowStatus(p);
    stepOf(p.cardMessageId, p.monthId, p.routeId).rows.push({
      kind: "payout",
      id: p.id,
      label: p.payeeLabel.slice(0, 160),
      amountText: formatMinor(p.amountMinor, p.currency as HrCurrency),
      status,
      ...ref(status, p.requestId),
      operatorUserId: p.operatorUserId,
    });
  }
  return steps;
}

/** The provider chat reads `hr` step cards through (registered on the bridge by `registerHrDecisions`). */
export function createHrCards(): HrCards {
  return {
    async linkOf(tx, messageIds) {
      const out = new Map<string, AgentCardHrLink>();
      if (messageIds.length === 0) return out;
      const steps = await composeSteps(tx, messageIds);
      if (steps.size === 0) return out;
      const periods = await operatorPeriods(
        tx,
        [...steps.values()].map((s) => s.monthId),
      );
      const routeIds = [...new Set([...steps.values()].map((s) => s.routeId))];
      const routes = new Map(
        (
          await tx
            .select({ id: hrPayRoutes.id, name: hrPayRoutes.name })
            .from(hrPayRoutes)
            .where(inArray(hrPayRoutes.id, routeIds))
        ).map((r) => [r.id, r.name]),
      );
      for (const [messageId, step] of steps) {
        const period = periods.get(step.monthId);
        if (!period) continue;
        const rows = step.rows.slice(0, AGENT_CARD_HR_ROWS_MAX).map(({ operatorUserId: _, ...row }) => row);
        const live = rows.filter((r) => r.status !== "void");
        out.set(messageId, {
          monthId: step.monthId,
          period,
          routeName: (routes.get(step.routeId) ?? "Route").slice(0, 80),
          rows,
          done: live.filter((r) => r.status === "done").length,
          total: live.length,
          canMark: false,
          panelRoute: `/hr/payouts?period=${period}`,
        });
      }
      return out;
    },
    async canMark(tx, messageIds, viewerId) {
      const out = new Set<string>();
      if (messageIds.length === 0) return out;
      for (const [messageId, step] of await composeSteps(tx, messageIds)) {
        if (step.rows.some((r) => r.operatorUserId === viewerId && r.approvalId !== null)) out.add(messageId);
      }
      return out;
    },
  };
}

/** The card's status from its rows: `succeeded` when every live row is done, `cancelled` when all are void. */
function stepStatus(rows: AgentCardHrRow[]): AgentCardStatus {
  const live = rows.filter((r) => r.status !== "void");
  if (live.length === 0) return rows.length > 0 ? "cancelled" : "pending";
  return live.every((r) => r.status === "done") ? "succeeded" : "pending";
}

/** The conversation streams of these step cards (a mark's `applyTopics`: locked before any `user:` stream). */
export async function cardTopics(tx: Tx, messageIds: ReadonlyArray<string | null>): Promise<string[]> {
  const ids = [...new Set(messageIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ conversationId: messages.conversationId })
    .from(messages)
    .where(inArray(messages.id, ids));
  return [...new Set(rows.map((r) => convTopic(r.conversationId)))];
}

/**
 * Re-announces step cards after their rows changed (a mark, a problem, a reopen): the status follows the rows and the
 * version goes up, so every reader gets `message.updated` with the fresh `hr` link (`updatePlatformCard`).
 */
export async function touchStepCards(
  tx: Tx,
  core: Pick<Core, "realtime">,
  messageIds: ReadonlyArray<string | null>,
): Promise<void> {
  const ids = [...new Set(messageIds.filter((id): id is string => id !== null))].sort();
  if (ids.length === 0) return;
  const steps = await composeSteps(tx, ids);
  for (const id of ids) {
    const rows = steps.get(id)?.rows ?? [];
    await updatePlatformCard(tx, core, { messageId: id, status: stepStatus(rows) });
  }
}

/** Fundings and payouts of a month that are not void (one confirmation's live rows). */
export async function liveRowsOfMonth(tx: Tx, monthId: string) {
  const fundings = await tx
    .select()
    .from(hrFundings)
    .where(and(eq(hrFundings.monthId, monthId), ne(hrFundings.status, "void")));
  const payouts = await tx
    .select()
    .from(hrPayouts)
    .where(and(eq(hrPayouts.monthId, monthId), ne(hrPayouts.status, "void")));
  return { fundings, payouts };
}
