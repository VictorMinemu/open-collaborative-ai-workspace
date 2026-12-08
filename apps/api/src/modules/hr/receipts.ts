import type { HrReceiptStatus } from "@ocw/contracts";
import { hrLedger, hrPayouts, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import type { PayoutRow } from "./hr-cards";
import { operatorPeriods } from "./hr-cards";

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
 */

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
