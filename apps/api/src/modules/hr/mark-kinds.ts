import { type ApprovalHeadline, formatMinor, type HrCurrency } from "@ocw/contracts";
import { hrFundings, hrPayouts, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import {
  type ApplyResult,
  type ApprovalKind,
  type ApprovalRow,
  type ApprovalService,
  actionHash,
} from "../approval";
import type { PermissionService } from "../organization";
import { openInHr } from "./access";
import {
  cardTopics,
  type FundingRow,
  fundingOpen,
  fundingOperator,
  fundingStage,
  type PayoutRow,
  payoutOpen,
  touchStepCards,
} from "./hr-cards";

/**
 * Phase 07.19 (D-05, D-26, D-39, PD-09, PD-14 … PD-16; ADR-0054): the marks that move a confirmed month's money.
 * One request per row and step, without a card of its own: the row's button on the step card (`hr-cards.ts`) and the
 * panel both post `POST /approvals/:id/decision`, so every mark is the same audited decision. `server_apply`, 60 days.
 *
 * - `hr.payout_mark`: the payout's snapshotted operator (the intermediary on a via route, the payer on a direct one)
 *   marks it paid. Hash `[payout.id, month_id, confirmation_seq, amount_minor, currency, operator_user_id]`: a changed
 *   amount, a reopen (a new confirmation) or another operator never applies a stale mark.
 * - `hr.funding_mark`: the payer marks the aggregate funding sent (`send`), then the intermediary marks it received
 *   (`receive`); the stage is the row's (`sent_at`), so a stale `send` request never applies after the funding was sent.
 *   Sent → the receive request and the intermediary's instructions (`hr.notify { step: "intermediary" }`).
 * - Nobody else decides (managers follow the progress, they do not mark), and the month moves only through
 *   `app.hr_month_progress` (paying at the first mark, closed when every payout is paid, PD-09).
 * - Audit rows carry ids, the stage and the month's status only: never a name or an amount.
 * - 07.21 (D-04, PD-10): a payout's Paid queues `hr.receipt_notify { ask }` (the recipient's receipt question).
 */

export const HR_PAYOUT_MARK_KIND = "hr.payout_mark";
export const HR_FUNDING_MARK_KIND = "hr.funding_mark";
const TTL_MS = 60 * 24 * 60 * 60 * 1000;
const PAYOUT_GONE = "This payout is no longer open";
const FUNDING_GONE = "This funding is no longer open";

/** PD-12-style stored action of a payout mark. */
export const payoutAtoms = (p: PayoutRow) =>
  [p.id, p.monthId, p.confirmationSeq, p.amountMinor, p.currency, p.operatorUserId ?? ""] as const;

/** The stored action of a funding mark: the stage and its operator are part of it. */
export const fundingAtoms = (f: FundingRow) =>
  [
    f.id,
    f.monthId,
    f.confirmationSeq,
    fundingStage(f),
    f.totalMinor ?? -1,
    f.currency,
    fundingOperator(f) ?? "",
  ] as const;

async function readPayout(tx: Tx, id: string, lock = false): Promise<PayoutRow | null> {
  const q = tx.select().from(hrPayouts).where(eq(hrPayouts.id, id)).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return row ?? null;
}

async function readFunding(tx: Tx, id: string, lock = false): Promise<FundingRow | null> {
  const q = tx.select().from(hrFundings).where(eq(hrFundings.id, id)).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return row ?? null;
}

/** The month's status after a mark (`app.hr_month_progress`, SECURITY DEFINER: an operator never writes a month). */
export async function monthProgress(tx: Tx, monthId: string): Promise<string | null> {
  const res = await tx.execute(sql`select app.hr_month_progress(${monthId}::uuid) as status`);
  return ((res.rows[0] as { status: string | null } | undefined)?.status ?? null) as string | null;
}

const money = (minor: number | null, currency: string) =>
  minor === null ? "Waiting for the rate" : formatMinor(minor, currency as HrCurrency);

/** An operator's step, with the way to their own steps while it exists. */
const headline = async (
  tx: Tx,
  perms: PermissionService,
  viewerUserId: string,
  title: string | null,
  gone: string,
): Promise<ApprovalHeadline> => ({
  title: (title ?? gone).slice(0, 200),
  context: "HR",
  requester: "HR",
  tags: [],
  ...(title === null ? {} : await openInHr(tx, perms, viewerUserId, "hr.read", "/hr/payouts")),
});

export function payoutMarkKind(deps: {
  core: Pick<Core, "audit" | "realtime" | "jobs">;
  perms: PermissionService;
}): ApprovalKind {
  const { core } = deps;
  const stored = async (tx: Tx, row: ApprovalRow) => {
    const p = await readPayout(tx, row.resourceId);
    if (!p) throw conflict(PAYOUT_GONE, "payout_gone");
    return p;
  };
  return {
    kind: HR_PAYOUT_MARK_KIND,
    mode: "server_apply",
    resourceType: "hr_payout",
    ttlMs: TTL_MS,

    async hashInput(tx, row) {
      return payoutAtoms(await stored(tx, row));
    },

    async canDecide(tx, deciderUserId, row) {
      const p = await readPayout(tx, row.resourceId);
      return !!p && p.operatorUserId === deciderUserId && payoutOpen(p);
    },

    async audience(tx, row) {
      const p = await readPayout(tx, row.resourceId);
      return p?.operatorUserId ? [p.operatorUserId] : [];
    },

    async gone(tx, row) {
      const p = await readPayout(tx, row.resourceId);
      if (!p) return null;
      return p.status === "void" ? "month_reopened" : null;
    },

    async isPrivate() {
      return true;
    },

    async view(tx, row) {
      const p = await readPayout(tx, row.resourceId);
      if (!p) return { type: "fields", title: PAYOUT_GONE, fields: [] };
      return {
        type: "fields",
        title: `Pay ${p.payeeLabel}`.slice(0, 200),
        fields: [
          { label: "Payout", value: money(p.amountMinor, p.currency) },
          { label: "To", value: p.payeeLabel },
        ],
      };
    },

    async headline(tx, row, viewerUserId) {
      const p = await readPayout(tx, row.resourceId);
      const title = p ? `Pay ${p.payeeLabel} ${money(p.amountMinor, p.currency)}` : null;
      return headline(tx, deps.perms, viewerUserId, title, PAYOUT_GONE);
    },

    async applyTopics(tx, row) {
      const p = await readPayout(tx, row.resourceId);
      return p ? cardTopics(tx, [p.cardMessageId]) : [];
    },

    async apply(tx, row, ctx): Promise<ApplyResult> {
      const p = await readPayout(tx, row.resourceId, true);
      if (!p || !payoutOpen(p)) return { ok: false, code: "payout_not_open" };
      if (actionHash(HR_PAYOUT_MARK_KIND, payoutAtoms(p)) !== row.actionHash) {
        return { ok: false, code: "payout_changed" };
      }
      await tx
        .update(hrPayouts)
        .set({ status: "paid", paidAt: sql`now()`, paidBy: ctx.deciderUserId, updatedAt: sql`now()` })
        .where(eq(hrPayouts.id, p.id));
      const status = await monthProgress(tx, p.monthId);
      await touchStepCards(tx, core, [p.cardMessageId]);
      // 07.21 (D-04, D-06, PD-10): the recipient is asked whether the money arrived. The operator cannot read whether
      // the person has an account (their row is the person's and the managers'), so the user-less job decides: a
      // person without one is never asked; a rerun asks nothing new.
      await core.jobs.sendInTx(tx, "hr.receipt_notify", {
        organizationId: p.organizationId,
        step: "ask",
        payoutId: p.id,
      });
      await core.audit.record(tx, {
        action: "hr.payout_marked",
        resourceType: "hr_payout",
        resourceId: p.id,
        metadata: {
          payoutId: p.id,
          monthId: p.monthId,
          routeId: p.routeId,
          approvalId: row.id,
          confirmationSeq: p.confirmationSeq,
          monthStatus: status,
        },
      });
      return { ok: true };
    },
  };
}

export function fundingMarkKind(deps: {
  core: Pick<Core, "audit" | "realtime" | "jobs">;
  perms: PermissionService;
  approvals: () => ApprovalService;
}): ApprovalKind {
  const { core } = deps;
  const stored = async (tx: Tx, row: ApprovalRow) => {
    const f = await readFunding(tx, row.resourceId);
    if (!f) throw conflict(FUNDING_GONE, "funding_gone");
    return f;
  };
  const label = (f: FundingRow) =>
    fundingStage(f) === "send" ? "Send the funding" : "Confirm the funding arrived";
  return {
    kind: HR_FUNDING_MARK_KIND,
    mode: "server_apply",
    resourceType: "hr_funding",
    ttlMs: TTL_MS,

    async hashInput(tx, row) {
      return fundingAtoms(await stored(tx, row));
    },

    async canDecide(tx, deciderUserId, row) {
      const f = await readFunding(tx, row.resourceId);
      return !!f && f.totalMinor !== null && fundingOperator(f) === deciderUserId && fundingOpen(f);
    },

    async audience(tx, row) {
      const f = await readFunding(tx, row.resourceId);
      const operator = f ? fundingOperator(f) : null;
      return operator ? [operator] : [];
    },

    async gone(tx, row) {
      const f = await readFunding(tx, row.resourceId);
      if (!f) return null;
      return f.status === "void" ? "month_reopened" : null;
    },

    async isPrivate() {
      return true;
    },

    async view(tx, row) {
      const f = await readFunding(tx, row.resourceId);
      if (!f) return { type: "fields", title: FUNDING_GONE, fields: [] };
      return {
        type: "fields",
        title: label(f),
        fields: [{ label: "Funding", value: money(f.totalMinor, f.currency) }],
      };
    },

    async headline(tx, row, viewerUserId) {
      const f = await readFunding(tx, row.resourceId);
      const title = f ? `${label(f)}: ${money(f.totalMinor, f.currency)}` : null;
      return headline(tx, deps.perms, viewerUserId, title, FUNDING_GONE);
    },

    async applyTopics(tx, row) {
      const f = await readFunding(tx, row.resourceId);
      if (!f) return [];
      if (fundingStage(f) === "receive") return cardTopics(tx, [f.receiveCardMessageId]);
      // Sent → the receive request is announced to the intermediary.
      return [
        ...(await cardTopics(tx, [f.sendCardMessageId])),
        ...(f.intermediaryUserId ? [`user:${f.intermediaryUserId}`] : []),
      ];
    },

    async apply(tx, row, ctx): Promise<ApplyResult> {
      const f = await readFunding(tx, row.resourceId, true);
      if (!f || f.totalMinor === null || !fundingOpen(f)) return { ok: false, code: "funding_not_open" };
      if (actionHash(HR_FUNDING_MARK_KIND, fundingAtoms(f)) !== row.actionHash) {
        return { ok: false, code: "funding_changed" };
      }
      const stage = fundingStage(f);
      if (stage === "send") {
        await tx
          .update(hrFundings)
          .set({ status: "sent", sentAt: sql`now()`, sentBy: ctx.deciderUserId, updatedAt: sql`now()` })
          .where(eq(hrFundings.id, f.id));
        // The intermediary's mark exists from now on, and the platform tells them what arrived (D-05, D-35).
        if (f.intermediaryUserId) {
          const receive = await deps.approvals().request(tx, {
            kind: HR_FUNDING_MARK_KIND,
            resourceId: f.id,
            requestedByAgentId: null,
            requestedForUserId: null,
            eventId: null,
          });
          await tx.update(hrFundings).set({ receiveRequestId: receive.id }).where(eq(hrFundings.id, f.id));
          await core.jobs.sendInTx(tx, "hr.notify", {
            organizationId: f.organizationId,
            monthId: f.monthId,
            routeId: f.routeId,
            step: "intermediary",
            questionId: null,
          });
        }
      } else {
        await tx
          .update(hrFundings)
          .set({
            status: "received",
            receivedAt: sql`now()`,
            receivedBy: ctx.deciderUserId,
            receivedMinor: f.totalMinor,
            updatedAt: sql`now()`,
          })
          .where(eq(hrFundings.id, f.id));
      }
      const status = await monthProgress(tx, f.monthId);
      // Each step card lives in its operator's own DM: the decider re-announces the one they read.
      await touchStepCards(tx, core, [stage === "send" ? f.sendCardMessageId : f.receiveCardMessageId]);
      await core.audit.record(tx, {
        action: "hr.funding_marked",
        resourceType: "hr_funding",
        resourceId: f.id,
        metadata: {
          fundingId: f.id,
          monthId: f.monthId,
          routeId: f.routeId,
          approvalId: row.id,
          stage,
          confirmationSeq: f.confirmationSeq,
          monthStatus: status,
        },
      });
      return { ok: true };
    },
  };
}
