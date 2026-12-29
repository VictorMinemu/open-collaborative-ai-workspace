import { type AgentCardField, type ApprovalHeadline, formatMinor, type HrCurrency } from "@ocw/contracts";
import { hrPeople, type Tx, withSavepoint } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import { type ApplyResult, type ApprovalKind, type ApprovalRow, actionHash } from "../approval";
import type { PermissionService } from "../organization";
import { attempt } from "./absence-kind";
import { openInHr, sameId } from "./access";
import type { PayoutRow } from "./hr-cards";
import { periodLabel } from "./month-kind";
import { payoutPeriod, readPayoutRow, recordReceipt } from "./receipts";

/**
 * Phase 07.21 (D-04, D-06, D-24, PD-10, PD-16; ADR-0056): `hr.payout_receipt`, the question a recipient answers once
 * their payout is marked paid: "Did you receive 1,240.00 USD for January 2032?" Yes / There is a problem.
 * `server_apply`, 30 days, private.
 *
 * - Opened only by the user-less `hr.receipt_notify { ask }` job, for a person with an account (D-06), with its card in
 *   the recipient's 1:1 DM with the HR agent (`receipt-notify.ts`).
 * - Decided only by the payout's person's user (compared case-insensitively), on a `paid` payout not yet received:
 *   nobody else, the operator and managers included (the request is hidden from them).
 * - Hash `[payout id, month id, confirmation seq, amount, currency, person id]`, read from the stored payout only.
 * - Yes (approve) → `apply` records `received` (final). There is a problem (deny, with the decision's optional note)
 *   → `settled` records `problem` with that note; the job then asks the route's operator and tells the managers.
 * - `gone` once the payout is void (`payout_void`) or already answered (`receipt_answered`, e.g. from the panel).
 */

export const HR_PAYOUT_RECEIPT_KIND = "hr.payout_receipt";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RESOURCE = "hr_payout";
const GONE_TITLE = "This payment question is no longer open";
const TARGET = "/hr/me";
export const RECEIPT_LABELS = { approve: "Yes", deny: "There is a problem", open: "Open in panel" } as const;
const SUMMARY =
  "Choose Yes once the money is in your account. If something is wrong, choose There is a problem and say what " +
  "happened: HR and the person who paid you will look into it.";

/** The stored action of a receipt question: a changed amount, a reopen or another person never applies it. */
export const receiptAtoms = (p: PayoutRow) =>
  [p.id, p.monthId, p.confirmationSeq, p.amountMinor, p.currency, p.personId] as const;

/** `Did you receive 1,240.00 USD for January 2032?` */
export function receiptQuestion(p: { amountMinor: number; currency: string; period: string | null }): string {
  const amount = formatMinor(p.amountMinor, p.currency as HrCurrency);
  return p.period ? `Did you receive ${amount} for ${periodLabel(p.period)}?` : `Did you receive ${amount}?`;
}

async function personUserId(tx: Tx, personId: string): Promise<string | null> {
  const [row] = await tx
    .select({ userId: hrPeople.userId })
    .from(hrPeople)
    .where(eq(hrPeople.id, personId))
    .limit(1);
  return row?.userId ?? null;
}

export function payoutReceiptKind(deps: {
  core: Pick<Core, "audit" | "jobs">;
  perms: PermissionService;
}): ApprovalKind {
  const { core } = deps;

  async function stored(tx: Tx, req: ApprovalRow): Promise<PayoutRow> {
    const p = await readPayoutRow(tx, req.resourceId);
    if (!p) throw conflict(GONE_TITLE, "payout_gone");
    return p;
  }

  async function wordsOf(tx: Tx, req: ApprovalRow) {
    const p = await readPayoutRow(tx, req.resourceId);
    if (!p) return null;
    const period = await payoutPeriod(tx, p);
    const fields: AgentCardField[] = [
      { label: "Payment", value: formatMinor(p.amountMinor, p.currency as HrCurrency) },
      ...(period ? [{ label: "Pay run", value: periodLabel(period) }] : []),
    ];
    return { payout: p, title: receiptQuestion({ ...p, period }).slice(0, 200), fields };
  }

  return {
    kind: HR_PAYOUT_RECEIPT_KIND satisfies "hr.payout_receipt",
    mode: "server_apply",
    resourceType: RESOURCE,
    ttlMs: TTL_MS,

    async hashInput(tx, req) {
      return receiptAtoms(await stored(tx, req));
    },

    async canDecide(tx, deciderUserId, req) {
      const p = await readPayoutRow(tx, req.resourceId);
      if (p?.status !== "paid" || p.receiptStatus === "received") return false;
      return sameId(await personUserId(tx, p.personId), deciderUserId);
    },

    async audience(_tx, req) {
      return req.requestedForUserId ? [req.requestedForUserId] : [];
    },

    async gone(tx, req) {
      const p = await readPayoutRow(tx, req.resourceId);
      if (!p) return "payout_gone";
      if (p.status === "void") return "payout_void";
      return p.receiptStatus === null ? null : "receipt_answered";
    },

    async isPrivate() {
      return true;
    },

    async view(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) return { type: "fields", title: GONE_TITLE, fields: [] };
      return { type: "fields", title: w.title, fields: w.fields };
    },

    async headline(tx, req, viewerUserId): Promise<ApprovalHeadline> {
      const w = await wordsOf(tx, req);
      return {
        title: w ? w.title : GONE_TITLE,
        context: "HR",
        requester: "HR",
        tags: [],
        ...(w ? await openInHr(tx, deps.perms, viewerUserId, "hr.read", TARGET) : {}),
      };
    },

    async card(tx, req) {
      const w = await wordsOf(tx, req);
      if (!w) throw conflict(GONE_TITLE, "payout_gone");
      return {
        cardKind: "hr",
        card: {
          kind: "approval",
          title: w.title,
          fields: w.fields,
          status: "pending",
          actions: [{ kind: "open", label: RECEIPT_LABELS.open, target: TARGET }],
          summary: SUMMARY,
        },
        labels: { ...RECEIPT_LABELS },
      };
    },

    async apply(tx, req): Promise<ApplyResult> {
      const p = await readPayoutRow(tx, req.resourceId);
      if (!p) return { ok: false, code: "payout_gone" };
      if (actionHash(HR_PAYOUT_RECEIPT_KIND, receiptAtoms(p)) !== req.actionHash) {
        return { ok: false, code: "payout_changed" };
      }
      // As the recipient (their row policy and the database guard decide again).
      return attempt(tx, async (sp) => {
        await recordReceipt(sp, core, { payoutId: p.id, outcome: "received" });
      });
    },

    async settled(tx, req) {
      if (req.status !== "denied") return;
      // "There is a problem": the decision's note is the recipient's own words (private: audited as its length).
      await withSavepoint(
        tx,
        async (sp) => {
          try {
            await recordReceipt(sp, core, {
              payoutId: req.resourceId,
              outcome: "problem",
              note: req.decisionNote,
            });
            return true;
          } catch (err) {
            // Already answered or no longer paid: the denial stands and nothing else changes.
            if (err instanceof HttpError) return false;
            throw err;
          }
        },
        (ok) => ok,
      );
    },
  };
}
