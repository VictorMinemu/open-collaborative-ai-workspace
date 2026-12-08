import { HrMyPayment, HrReceiptAnswer, type HrReceiptStatus, IdParams } from "@ocw/contracts";
import { approvalRequests, hrLedger, hrPayouts, hrPeople, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { attachmentKey, attachmentRowsByIds, type ObjectStorage } from "../artifact";
import { orgResource, type PermissionService } from "../organization";
import { decideHr, userOf, withHrLens } from "./access";
import type { PayoutRow } from "./hr-cards";
import { operatorPeriods } from "./hr-cards";
import { personPayments, withCanAnswer } from "./me";
import { HR_PAYOUT_RECEIPT_KIND } from "./receipt-kind";

/**
 * Phase 07.21 (D-04, D-24, PD-10, PD-17; ADR-0056): recipients confirm what they received.
 *
 * `recordReceipt` is the one writer of a payout's receipt columns, run as the recipient (the card's decision or the
 * panel route; the database lets only the paid person write them, on a `paid` payout, and `received` is final):
 * - `received` sets `receipt_status` and `received_at` (a problem may later become received; the note and the image
 *   stay for the people who follow it up);
 * - `problem` sets `receipt_status`, the optional note and the optional image (the latest answer replaces both).
 * A problem, and a problem turned received, queue `hr.receipt_notify { problem }`: the user-less job opens (or closes)
 * the question to the route's operator and tells the managers (a member cannot write `hr_questions`). Audit
 * `hr.receipt_recorded { payoutId, outcome }`: never the note, never a file name.
 *
 * The panel (`registerHrReceiptRoutes`), every route a signed-in member's after `hr.read`:
 * - `POST /hr/payouts/:id/receipt { outcome, note?, attachmentId? }`: the recipient only (their own person, resolved
 *   from the session; 404 for anyone else), on a paid payout (409 `not_paid`) not yet received (409
 *   `already_received`). A Yes decides the open `hr.payout_receipt` request through the approval service (the same
 *   decision as the card); a problem, or a Yes without an open request, is recorded directly and any open request
 *   closes as gone. The image must be the recipient's own ready image upload (400 `bad_attachment`). 20 a minute.
 * - `GET /hr/payouts/:id/receipt-image`: the recipient, the payout's operator or a manager (decided with the HR lens);
 *   404 for anyone else and when there is no image; 503 `attachments_disabled` without object storage. The bytes are
 *   streamed from the recipient's own upload (never copied), `no-store`, `nosniff`, sandboxed.
 */

/** Answers a recipient may send in a minute. */
export const HR_RECEIPT_ANSWERS_PER_MINUTE = 20;

/** The sniffed image types a receipt image may have (never SVG: it can carry script). */
const RECEIPT_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const sameId = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

const NOT_FOUND = "Payout not found";

/** The pay-run period of a payout, as the reader may know it: their own ledger lines, else the operator's periods. */
export async function payoutPeriod(
  tx: Tx,
  p: Pick<PayoutRow, "monthId" | "personId">,
): Promise<string | null> {
  const [line] = await tx
    .select({ period: hrLedger.period })
    .from(hrLedger)
    .where(
      and(
        eq(hrLedger.monthId, p.monthId),
        eq(hrLedger.personId, p.personId),
        eq(hrLedger.stage, "confirmed"),
      ),
    )
    .limit(1);
  if (line) return line.period;
  return (await operatorPeriods(tx, [p.monthId])).get(p.monthId) ?? null;
}

export async function readPayoutRow(tx: Tx, id: string, lock = false): Promise<PayoutRow | null> {
  const q = tx.select().from(hrPayouts).where(eq(hrPayouts.id, id)).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return row ?? null;
}

/** 409 unless the payout can be answered now: `not_paid`, `already_received`. */
export function assertAnswerable(p: Pick<PayoutRow, "status" | "receiptStatus">): void {
  if (p.status !== "paid") throw conflict("This payment is not marked paid yet", "not_paid");
  if (p.receiptStatus === "received")
    throw conflict("This payment was already confirmed", "already_received");
}

/** Writes the recipient's answer (see the file comment). Returns the updated row. */
export async function recordReceipt(
  tx: Tx,
  core: Pick<Core, "audit" | "jobs">,
  input: {
    payoutId: string;
    outcome: HrReceiptStatus;
    note?: string | null;
    attachmentId?: string | null;
  },
): Promise<PayoutRow> {
  const before = await readPayoutRow(tx, input.payoutId);
  if (!before) throw notFound(NOT_FOUND, "payout_not_found");
  assertAnswerable(before);
  const problem = input.outcome === "problem";
  const note = problem ? (input.note ?? "").trim().slice(0, 500) || null : undefined;
  const [after] = await tx
    .update(hrPayouts)
    .set({
      receiptStatus: input.outcome,
      ...(problem
        ? { receivedNote: note ?? null, receiptAttachmentId: input.attachmentId ?? null }
        : { receivedAt: sql`now()` }),
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(hrPayouts.id, before.id),
        eq(hrPayouts.status, "paid"),
        or(isNull(hrPayouts.receiptStatus), eq(hrPayouts.receiptStatus, "problem")),
      ),
    )
    .returning();
  if (!after) {
    const now = await readPayoutRow(tx, input.payoutId);
    if (!now) throw notFound(NOT_FOUND, "payout_not_found");
    assertAnswerable(now);
    throw conflict("This payment changed; try again", "payout_changed");
  }
  await core.audit.record(tx, {
    action: "hr.receipt_recorded",
    resourceType: "hr_payout",
    resourceId: after.id,
    metadata: { payoutId: after.id, outcome: input.outcome },
  });
  if (problem || before.receiptStatus === "problem") {
    await core.jobs.sendInTx(tx, "hr.receipt_notify", {
      organizationId: tenantOf(tx).organizationId,
      step: "problem",
      payoutId: after.id,
    });
  }
  return after;
}

/** 400 `bad_attachment` unless `attachmentId` is the recipient's own ready, unpurged image upload. */
async function assertOwnImage(tx: Tx, attachmentId: string, userId: string): Promise<void> {
  const [a] = await attachmentRowsByIds(tx, [attachmentId]);
  if (
    !a ||
    !sameId(a.uploaderId, userId) ||
    a.status !== "ready" ||
    a.purgedAt !== null ||
    !RECEIPT_IMAGE_TYPES.has(a.contentType ?? "")
  ) {
    throw badRequest("Attach an image you uploaded yourself", "bad_attachment");
  }
}

/** The caller's own person id (RLS: a member reads only the person linked to their account), or null. */
async function ownPersonId(tx: Tx, userId: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: hrPeople.id })
    .from(hrPeople)
    .where(eq(hrPeople.userId, userId))
    .limit(1);
  return row?.id ?? null;
}

/** The pending, unexpired receipt request of a payout (the one its card offers), or null. */
async function openRequest(tx: Tx, p: PayoutRow): Promise<{ id: string; actionHash: string } | null> {
  if (!p.receiptRequestId) return null;
  const [row] = await tx
    .select({ id: approvalRequests.id, actionHash: approvalRequests.actionHash })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, p.receiptRequestId),
        eq(approvalRequests.kind, HR_PAYOUT_RECEIPT_KIND),
        eq(approvalRequests.status, "pending"),
        gt(approvalRequests.expiresAt, sql`now()`),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** The recipient's answer from the panel (see the file comment). Returns their payment as My HR shows it. */
export async function answerReceipt(
  tx: Tx,
  core: Pick<Core, "audit" | "jobs">,
  approvals: ApprovalService,
  input: { payoutId: string; userId: string; answer: HrReceiptAnswer },
): Promise<HrMyPayment> {
  const personId = await ownPersonId(tx, input.userId);
  const p = personId ? await readPayoutRow(tx, input.payoutId) : null;
  if (!p || p.personId !== personId) throw notFound(NOT_FOUND, "payout_not_found");
  assertAnswerable(p);
  const { outcome, note, attachmentId } = input.answer;
  if (attachmentId) await assertOwnImage(tx, attachmentId, input.userId);
  const open = await openRequest(tx, p);
  if (outcome === "received" && open) {
    // The same decision as the card's Yes (its `apply` records the receipt, the card mirrors it).
    const decided = await approvals.decide(tx, {
      id: open.id,
      deciderUserId: input.userId,
      outcome: "approved",
      actionHash: open.actionHash,
    });
    if (decided.status !== "applied") throw conflict("This payment changed; try again", "payout_changed");
  } else {
    await recordReceipt(tx, core, {
      payoutId: p.id,
      outcome,
      note: note ?? null,
      attachmentId: attachmentId ?? null,
    });
    if (p.receiptRequestId) await approvals.closeGone(tx, { ids: [p.receiptRequestId] });
  }
  const mine = await personPayments(tx, p.personId, Number.MAX_SAFE_INTEGER);
  const payment = mine.find((m) => m.payoutId === p.id);
  if (!payment) throw notFound(NOT_FOUND, "payout_not_found");
  return withCanAnswer(payment);
}

export function registerHrReceiptRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  deps: { approvals: ApprovalService; storage: ObjectStorage | null },
): void {
  const tags = ["hr"];
  const user = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
  };

  const withHr = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "hr.read", orgResource());
      return fn(tx);
    });

  // Checked after requireUser, so the key is the user.
  const answerLimit = app.rateLimit({
    max: HR_RECEIPT_ANSWERS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-receipt:${req.auth?.userId ?? req.ip}`,
  });

  app.post(
    "/hr/payouts/:id/receipt",
    {
      ...user,
      preHandler: answerLimit,
      schema: { tags, params: IdParams, body: HrReceiptAnswer, response: { 200: HrMyPayment } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, (tx) =>
        answerReceipt(tx, core, deps.approvals, {
          payoutId: req.params.id,
          userId: userOf(req),
          answer: req.body,
        }),
      );
    },
  );

  app.get(
    "/hr/payouts/:id/receipt-image",
    { ...user, schema: { tags, params: IdParams } },
    async (req, reply) => {
      const row = await withHr(req, async (tx) => {
        const me = userOf(req);
        const manager = await decideHr(tx, perms, me, "hr.manage");
        const read = () => readPayoutRow(tx, req.params.id);
        // A manager reads it with the HR lens; anyone else as themselves (RLS: the operator and the paid person).
        const p = manager ? await withHrLens(tx, perms, me, read) : await read();
        if (!p) throw notFound(NOT_FOUND, "payout_not_found");
        if (!manager && !sameId(p.operatorUserId, me) && (await ownPersonId(tx, me)) !== p.personId) {
          throw notFound(NOT_FOUND, "payout_not_found");
        }
        if (!p.receiptAttachmentId) throw notFound("No receipt image", "no_image");
        const [a] = await attachmentRowsByIds(tx, [p.receiptAttachmentId]);
        // Review WR-09: a purged image (its message deleted and swept) has no bytes left to stream.
        if (a?.status !== "ready" || a.purgedAt !== null || !RECEIPT_IMAGE_TYPES.has(a.contentType ?? "")) {
          throw notFound("No receipt image", "no_image");
        }
        return a;
      });
      if (!deps.storage) throw new HttpError(503, "attachments_disabled", "File storage is not configured");
      const body = await deps.storage.stream(
        attachmentKey(row.organizationId, row.conversationId, row.id, "original"),
      );
      return reply
        .header("content-type", row.contentType as string)
        .header("content-disposition", "inline")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("cache-control", "no-store")
        .send(body);
    },
  );
}
