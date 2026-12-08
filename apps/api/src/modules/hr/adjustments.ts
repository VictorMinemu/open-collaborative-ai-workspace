import type { HrAdjustment, HrAdjustmentCreate, HrCurrency, HrMonthStatus } from "@ocw/contracts";
import { hrLedger, hrMonths, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { assertNotOwnPay } from "./own-pay";
import { rebuildProposedMonths } from "./stale";

/**
 * Phase 07.19 (D-06, D-08, D-27, PD-07; ADR-0054): adjustments are `agreed` ledger lines waiting for their month (extras
 * agreed in writing are compensated the next month). The ledger is append-only (the app role cannot update or delete a
 * line), and a month past `proposed` is never touched again: an adjustment for it is refused with 409 `month_closed`
 * and goes to a later period with `correctsMonthId` naming the month it corrects. Writes run under the HR lens.
 */

/** Months that took their Confirm: their inputs and lines are frozen (D-27). */
const CLOSED: ReadonlySet<HrMonthStatus> = new Set(["confirmed", "paying", "closed"]);

const LABEL = { adjustment: "Adjustment", bonus: "Bonus", deduction: "Deduction" } as const;

const monthClosed = () =>
  new HttpError(409, "month_closed", "That month is already confirmed; use a later month for the correction");

/**
 * 409 `month_closed` when the organization's month for `period` is past `proposed`. The month row (when it exists) is
 * locked for the rest of the transaction, so a Confirm running at the same time either sees this write or makes it
 * fail here. Call it under the HR lens (months are the managers').
 */
export async function assertMonthOpen(tx: Tx, period: string): Promise<void> {
  const [month] = await tx
    .select({ status: hrMonths.status })
    .from(hrMonths)
    .where(eq(hrMonths.period, period))
    .limit(1)
    .for("update");
  if (month && CLOSED.has(month.status)) throw monthClosed();
}

type LedgerRow = typeof hrLedger.$inferSelect;

export function toAdjustment(r: LedgerRow): HrAdjustment {
  return {
    id: r.id,
    personId: r.personId as string,
    period: r.period,
    kind: r.kind as HrAdjustment["kind"],
    amountMinor: r.amountMinor,
    currency: r.currency as HrCurrency,
    reason: r.reason ?? "",
    correctsMonthId: r.correctsMonthId,
  };
}

/**
 * Appends an `agreed` adjustment line for a person the caller already found (under the HR lens). The target month must
 * be open; a correction must name an existing month of an earlier period (400 `month_not_found` / `bad_correction`).
 * The breakdown is the engine's text for the line. Audited `hr.adjustment_added` with ids, period and kind only.
 */
export async function addAdjustment(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  personId: string,
  body: HrAdjustmentCreate,
  actor: { userId: string | null; agentId?: string | null },
): Promise<HrAdjustment> {
  // PD-16 (code review CR-02): nobody adds a ledger line to their own pay.
  await assertNotOwnPay(tx, personId, actor.userId);
  await assertMonthOpen(tx, body.period);
  if (body.correctsMonthId) {
    const [corrected] = await tx
      .select({ period: hrMonths.period })
      .from(hrMonths)
      .where(eq(hrMonths.id, body.correctsMonthId))
      .limit(1);
    if (!corrected) throw new HttpError(400, "month_not_found", "The month to correct does not exist");
    if (corrected.period >= body.period) {
      throw new HttpError(400, "bad_correction", "A correction goes to a month after the one it corrects");
    }
  }
  const [row] = await tx
    .insert(hrLedger)
    .values({
      organizationId: tenantOf(tx).organizationId,
      monthId: null,
      period: body.period,
      personId,
      routeId: null,
      kind: body.kind,
      stage: "agreed",
      amountMinor: body.amountMinor,
      currency: body.currency,
      breakdown: `${LABEL[body.kind]} for ${body.period}: ${body.reason}`.slice(0, 500),
      source: "adjustment",
      correctsMonthId: body.correctsMonthId,
      reason: body.reason,
      createdBy: actor.userId,
      createdByAgentId: actor.agentId ?? null,
    })
    .returning();
  if (!row) throw new Error("adjustment insert failed");
  await core.audit.record(tx, {
    action: "hr.adjustment_added",
    resourceType: "hr_person",
    resourceId: personId,
    metadata: {
      personId,
      adjustmentId: row.id,
      period: row.period,
      kind: row.kind,
      correctsMonthId: row.correctsMonthId,
    },
  });
  await rebuildProposedMonths(core, tx, row.period);
  return toAdjustment(row);
}
