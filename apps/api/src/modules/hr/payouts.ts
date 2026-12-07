import type { HrEngineOutput } from "@ocw/contracts";
import { hrPayouts, hrPayRoutes, hrPeople, type Tx } from "@ocw/db";
import { inArray } from "drizzle-orm";

/**
 * Phase 07.19 (D-05, D-27, D-39, PD-14, Pitfall 12; ADR-0054): the payouts a confirmation opens, one per person and
 * route with the person's total on that route. `payee_label` (the person's display name) and `operator_user_id` (who
 * marks it paid: the intermediary on a via-intermediary route, the payer otherwise) are snapshotted now, so an operator
 * never needs to read `hr_people`. Runs inside the confirm's `apply`, under the HR lens.
 *
 * A (person, route) pair holds one live payout (`hr_payouts_one_live_idx`), so a person whose lines on one route are
 * in two currencies (the engine's `currency_mismatch`) refuses the confirmation, like a negative total does: nothing is
 * paid in a currency the route does not pay, and nothing negative is ever sent. A zero total opens no payout.
 */
export type OpenPayoutsResult = { ok: true; count: number } | { ok: false; code: string };

export async function openPayouts(
  tx: Tx,
  month: { id: string; organizationId: string },
  output: HrEngineOutput,
  confirmationSeq: number,
): Promise<OpenPayoutsResult> {
  const totals = new Map<
    string,
    { personId: string; routeId: string; currency: string; amountMinor: number }
  >();
  for (const line of output.lines) {
    if (line.personId === null || line.routeId === null) continue;
    const key = `${line.personId}:${line.routeId}`;
    const current = totals.get(key);
    if (!current) {
      totals.set(key, {
        personId: line.personId,
        routeId: line.routeId,
        currency: line.currency,
        amountMinor: line.amountMinor,
      });
      continue;
    }
    if (current.currency !== line.currency) return { ok: false, code: "currency_mismatch" };
    current.amountMinor += line.amountMinor;
    if (!Number.isSafeInteger(current.amountMinor)) return { ok: false, code: "amount_overflow" };
  }
  const rows = [...totals.values()]
    .filter((t) => t.amountMinor !== 0)
    .sort((a, b) => (a.personId + a.routeId < b.personId + b.routeId ? -1 : 1));
  if (rows.some((t) => t.amountMinor < 0)) return { ok: false, code: "negative_payout" };
  if (rows.length === 0) return { ok: true, count: 0 };

  const routes = new Map(
    (
      await tx
        .select({
          id: hrPayRoutes.id,
          kind: hrPayRoutes.kind,
          payerUserId: hrPayRoutes.payerUserId,
          intermediaryUserId: hrPayRoutes.intermediaryUserId,
        })
        .from(hrPayRoutes)
        .where(inArray(hrPayRoutes.id, [...new Set(rows.map((r) => r.routeId))]))
    ).map((r) => [r.id, r]),
  );
  const names = new Map(
    (
      await tx
        .select({ id: hrPeople.id, displayName: hrPeople.displayName })
        .from(hrPeople)
        .where(inArray(hrPeople.id, [...new Set(rows.map((r) => r.personId))]))
    ).map((p) => [p.id, p.displayName]),
  );

  await tx.insert(hrPayouts).values(
    rows.map((t) => {
      const route = routes.get(t.routeId);
      const operator =
        route?.kind === "via_intermediary" ? route.intermediaryUserId : (route?.payerUserId ?? null);
      return {
        organizationId: month.organizationId,
        monthId: month.id,
        routeId: t.routeId,
        personId: t.personId,
        confirmationSeq,
        payeeLabel: (names.get(t.personId) ?? "Unknown person").slice(0, 120),
        operatorUserId: operator,
        amountMinor: t.amountMinor,
        currency: t.currency,
      };
    }),
  );
  return { ok: true, count: rows.length };
}
