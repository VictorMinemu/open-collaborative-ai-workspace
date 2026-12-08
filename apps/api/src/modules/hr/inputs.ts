import {
  type HrCurrency,
  type HrInputAbsence,
  type HrInputsPut,
  type HrMonthlyInputs,
  type HrQuantityEntry,
  periodBounds,
} from "@ocw/contracts";
import { hrMonthlyInputs, messages, type Tx, tenantOf } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { attachmentRowsByIds } from "../artifact";
import { createConversationAccess } from "../chat";
import { assertMonthOpen } from "./adjustments";
import { assertNotOwnPay } from "./own-pay";
import { rebuildProposedMonths } from "./stale";

/**
 * Phase 07.19 (D-06, D-22, PD-06; ADR-0054): one person's manual inputs for one month (worked days, hours, units,
 * absences, missed days, an invoice). One mutable row per (person, period), replaced as a whole while the month is open
 * and frozen once it is confirmed (409 `month_closed`, the month row locked against a concurrent Confirm). Reads run as
 * the caller (the person's own row through RLS, everyone's under the HR lens); writes under the lens. 07.20 feeds clock
 * data through the same shape.
 */

type InputsRow = typeof hrMonthlyInputs.$inferSelect;

const EMPTY: HrInputsPut = { days: [], hours: [], units: [], absences: [], missedDays: null, invoice: null };

function toInputs(r: InputsRow): HrMonthlyInputs {
  return {
    personId: r.personId,
    period: r.period,
    days: r.days as HrQuantityEntry[],
    hours: r.hours as HrQuantityEntry[],
    units: r.units as HrQuantityEntry[],
    absences: r.absences as HrInputAbsence[],
    missedDays: r.missedDays,
    invoice:
      r.invoiceMinor === null || r.invoiceCurrency === null
        ? null
        : {
            amountMinor: r.invoiceMinor,
            currency: r.invoiceCurrency as HrCurrency,
            attachmentId: r.invoiceAttachmentId,
            note: r.invoiceNote ?? "",
          },
  };
}

/** The person's inputs for `period` the transaction may read; an empty set when none were entered. */
export async function readInputs(tx: Tx, personId: string, period: string): Promise<HrMonthlyInputs> {
  const [row] = await tx
    .select()
    .from(hrMonthlyInputs)
    .where(and(eq(hrMonthlyInputs.personId, personId), eq(hrMonthlyInputs.period, period)))
    .limit(1);
  return row ? toInputs(row) : { personId, period, ...EMPTY };
}

/** The conversation kinds whose files a manager may cite from the panel (the download rule's readable kinds). */
const INVOICE_FILE_KINDS = ["channel", "dm", "group", "ai_chat"] as const;

/**
 * Code review IN-04: a manager cites, from the panel, only a file they can open themselves: ready, in a conversation
 * the resolver lets them read, and linked to a live message or their own unlinked upload (the rule of
 * `GET /attachments/:id/download`). 400 `attachment_not_found` otherwise, never a hint which. A file already on the
 * person's inputs is kept as it is, so another manager re-saving the month's inputs is never refused for it (the
 * agent's proposals apply ADR-0037's one-row rule when they cite a file).
 */
export async function assertInvoiceFileReadable(
  core: Core,
  tx: Tx,
  p: { userId: string; personId: string; period: string; attachmentId: string | null },
): Promise<void> {
  if (!p.attachmentId) return;
  const stored = await readInputs(tx, p.personId, p.period);
  if (stored.invoice?.attachmentId === p.attachmentId) return;
  const refused = () => new HttpError(400, "attachment_not_found", "That invoice file does not exist");
  const [file] = await attachmentRowsByIds(tx, [p.attachmentId]);
  if (file?.status !== "ready") throw refused();
  if (file.messageId) {
    const [msg] = await tx
      .select({ deletedAt: messages.deletedAt })
      .from(messages)
      .where(eq(messages.id, file.messageId))
      .limit(1);
    if (!msg || msg.deletedAt) throw refused();
  } else if (file.workPromptId || file.uploaderId !== p.userId) {
    throw refused();
  }
  const readable = await createConversationAccess(core).readableIds(tx, p.userId, {
    kinds: INVOICE_FILE_KINDS,
  });
  if (!readable.includes(file.conversationId)) throw refused();
}

/** 400 `date_outside_period` unless every entry and absence falls inside the period. */
function assertWithinPeriod(period: string, body: HrInputsPut): void {
  const { first, last } = periodBounds(period);
  const inside = (d: string) => d >= first && d <= last;
  const entries = [...body.days, ...body.hours, ...body.units];
  const ok =
    entries.every((e) => inside(e.from) && inside(e.to)) && body.absences.every((a) => inside(a.date));
  if (!ok) throw new HttpError(400, "date_outside_period", `Every date must fall in ${period}`);
}

/**
 * Replaces the person's inputs for an open month (the caller holds the HR lens and found the person). An invoice's
 * attachment must be a live file of this organization (400 `attachment_not_found`; RLS hides other tenants' files).
 * Audited `hr.inputs_set { personId, period }`.
 */
export async function putInputs(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  personId: string,
  period: string,
  body: HrInputsPut,
  updatedBy: string,
): Promise<HrMonthlyInputs> {
  // PD-16 (code review CR-02): nobody enters their own month (an invoice included).
  await assertNotOwnPay(tx, personId, updatedBy);
  assertWithinPeriod(period, body);
  await assertMonthOpen(tx, period);
  const attachmentId = body.invoice?.attachmentId ?? null;
  if (attachmentId) {
    const [file] = await attachmentRowsByIds(tx, [attachmentId]);
    if (file?.status !== "ready") {
      throw new HttpError(400, "attachment_not_found", "That invoice file does not exist");
    }
  }
  const values = {
    days: body.days,
    hours: body.hours,
    units: body.units,
    absences: body.absences,
    missedDays: body.missedDays,
    invoiceMinor: body.invoice?.amountMinor ?? null,
    invoiceCurrency: body.invoice?.currency ?? null,
    invoiceAttachmentId: attachmentId,
    invoiceNote: body.invoice && body.invoice.note !== "" ? body.invoice.note : null,
    updatedBy,
  };
  const [row] = await tx
    .insert(hrMonthlyInputs)
    .values({ organizationId: tenantOf(tx).organizationId, personId, period, ...values })
    .onConflictDoUpdate({
      target: [hrMonthlyInputs.personId, hrMonthlyInputs.period],
      set: { ...values, updatedAt: new Date().toISOString() },
    })
    .returning();
  if (!row) throw new Error("inputs upsert failed");
  await core.audit.record(tx, {
    action: "hr.inputs_set",
    resourceType: "hr_person",
    resourceId: personId,
    metadata: { personId, period },
  });
  await rebuildProposedMonths(core, tx, period);
  return toInputs(row);
}
