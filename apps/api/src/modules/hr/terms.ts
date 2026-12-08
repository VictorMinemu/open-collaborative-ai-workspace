import type { HrCurrency, HrTerms, HrTermsCreate } from "@ocw/contracts";
import { hrTerms, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { assertNotOwnPay } from "./own-pay";
import { requireLiveRoute } from "./pay-routes";
import { rebuildProposedMonths } from "./stale";

/**
 * Phase 07.19 (D-03, D-20, D-24, D-40; ADR-0054): a person's effective-dated terms, append-only. A change or a
 * correction is a new row (`corrects` names the wrong one); nothing here ever updates or deletes a row, and the
 * database role the API uses holds neither privilege on the table. Reads run as the transaction's user (the person's
 * own member, or a manager under the HR lens); writes run under the lens.
 */

export type TermsRow = typeof hrTerms.$inferSelect;

export function toTerms(r: TermsRow): HrTerms {
  return {
    id: r.id,
    personId: r.personId,
    effectiveFrom: r.effectiveFrom,
    basis: r.basis,
    amountMinor: r.amountMinor,
    currency: r.currency as HrCurrency,
    perKmMinor: r.perKmMinor,
    routeId: r.routeId,
    paidVacations: r.paidVacations,
    paidHolidays: r.paidHolidays,
    timePolicy: r.timePolicy,
    reason: r.reason ?? "",
    corrects: r.corrects,
    fromRaiseRuleId: r.fromRaiseRuleId,
    raiseStepOn: r.raiseStepOn,
    createdBy: r.createdBy,
    createdByAgentId: r.createdByAgentId,
    createdAt: new Date(r.createdAt).toISOString(),
    // PD-02: `HrTerms` is part of stored engine snapshots, so a key that was absent in 07.19 stays absent when unset.
    ...(r.weeklyMinutes !== null ? { weeklyMinutes: r.weeklyMinutes } : {}),
  };
}

/** The person's terms timeline the transaction may read, oldest first (entry order within one date). */
export async function listTerms(tx: Tx, personId: string): Promise<HrTerms[]> {
  const rows = await tx
    .select()
    .from(hrTerms)
    .where(eq(hrTerms.personId, personId))
    .orderBy(asc(hrTerms.effectiveFrom), asc(hrTerms.createdAt), asc(hrTerms.id));
  return rows.map(toTerms);
}

/**
 * Appends one terms row for a person the caller already found (under the HR lens). The route must be live; a
 * correction must name a row of the same person. Insert only. 07.19-17 (PD-04): `raiseStep` makes the row the approval
 * of a gated raise step (`from_raise_rule_id`, `raise_step_on`); its amount is the engine's, computed by the caller.
 */
export async function appendTerms(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  personId: string,
  body: HrTermsCreate,
  actor: { userId: string | null; agentId?: string | null },
  raiseStep?: { ruleId: string; on: string },
): Promise<HrTerms> {
  // PD-16 (code review CR-02): nobody sets their own terms, whichever route or card calls this.
  await assertNotOwnPay(tx, personId, actor.userId);
  if (body.routeId) await requireLiveRoute(tx, body.routeId);
  if (body.corrects) {
    const [wrong] = await tx
      .select({ id: hrTerms.id })
      .from(hrTerms)
      .where(and(eq(hrTerms.id, body.corrects), eq(hrTerms.personId, personId)))
      .limit(1);
    if (!wrong) throw new HttpError(400, "terms_not_found", "The terms row to correct does not exist");
  }
  const [row] = await tx
    .insert(hrTerms)
    .values({
      organizationId: tenantOf(tx).organizationId,
      personId,
      effectiveFrom: body.effectiveFrom,
      basis: body.basis,
      amountMinor: body.amountMinor,
      currency: body.currency,
      perKmMinor: body.perKmMinor,
      routeId: body.routeId,
      paidVacations: body.paidVacations,
      paidHolidays: body.paidHolidays,
      timePolicy: body.timePolicy,
      reason: body.reason === "" ? null : body.reason,
      corrects: body.corrects,
      weeklyMinutes: body.weeklyMinutes ?? null,
      fromRaiseRuleId: raiseStep?.ruleId ?? null,
      raiseStepOn: raiseStep?.on ?? null,
      createdBy: actor.userId,
      createdByAgentId: actor.agentId ?? null,
    })
    .returning();
  if (!row) throw new Error("terms insert failed");
  await core.audit.record(tx, {
    action: "hr.terms_added",
    resourceType: "hr_person",
    resourceId: personId,
    metadata: {
      personId,
      termsId: row.id,
      basis: row.basis,
      corrects: row.corrects,
      ...(raiseStep ? { raiseRuleId: raiseStep.ruleId } : {}),
    },
  });
  await rebuildProposedMonths(core, tx, null);
  return toTerms(row);
}
