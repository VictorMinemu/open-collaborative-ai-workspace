import { computeMonth, type FxQuote, type HrEngineInput, type HrEngineOutput } from "@ocw/contracts";
import { hrFundings, hrMonths, hrPayouts, hrPayRoutes, hrPeople, type Tx } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import { HR_FUNDING_MARK_KIND, HR_PAYOUT_MARK_KIND } from "./mark-kinds";

/**
 * Phase 07.19 (D-05, D-27, D-39, PD-14 … PD-16, Pitfall 12; ADR-0054): the money a confirmation opens.
 *
 * - One payout per person and route with the person's total on that route. `payee_label` (the person's display name)
 *   and `operator_user_id` (who marks it paid: the intermediary on a via-intermediary route, the payer otherwise, as
 *   the month's snapshot names them) are snapshotted now, so an operator never needs to read `hr_people`.
 * - One funding per via-intermediary route: the aggregate the payer sends the intermediary (counter-value + commission
 *   at the month's frozen rate, `fx_rate_id` = that `hr_fx_rates` row), or `awaiting_rate` with no amounts while the
 *   month has no rate (a manager's manual rate funds it later, `fundAwaitingRoute`). Payer and intermediary are
 *   snapshotted on it.
 * - Every open row gets its own mark request (`hr.payout_mark` for its operator, `hr.funding_mark` `send` for the
 *   payer), with no card of its own; then one `hr.notify` job per route step tells the operator (D-35): the payer of a
 *   funded via route (`funding_send`), the payer of a direct route (`payouts_direct`). The intermediary is told only
 *   once the payer marked the funding sent (`mark-kinds.ts`).
 *
 * Runs inside the confirm's `apply`, under the HR lens. A person line in another currency than its route's pay currency
 * (the month's snapshot) refuses the confirmation (`currency_mismatch`, CR-03), like a negative total does: nothing is
 * paid in a currency the route does not pay (and was never funded for), and nothing negative is ever sent. A person
 * line without a route refuses it too (`unrouted_lines`, WR-07): nobody is confirmed and left unpaid. A zero
 * total opens no payout. A row without an operator (a route without a payer) gets no request: the panel shows it.
 */
export type OpenPayoutsResult = { ok: true; count: number; fundings: number } | { ok: false; code: string };

/** The approval service of each running app (decisions register it with the kinds; routes and FX reach it here). */
const approvalsOfCore = new WeakMap<object, ApprovalService>();

export function bindHrApprovals(core: object, approvals: ApprovalService): void {
  approvalsOfCore.set(core, approvals);
}

export function hrApprovals(core: object): ApprovalService {
  const approvals = approvalsOfCore.get(core);
  if (!approvals) throw new Error("the HR approval kinds are not registered on this app");
  return approvals;
}

export interface MoneyDeps {
  core: Pick<Core, "jobs">;
  approvals: ApprovalService;
}

type NotifyStep = "funding_send" | "payouts_direct";

async function notify(
  deps: MoneyDeps,
  tx: Tx,
  p: { organizationId: string; monthId: string; routeId: string; step: NotifyStep },
): Promise<void> {
  await deps.core.jobs.sendInTx(tx, "hr.notify", { ...p, questionId: null });
}

/** A `send` mark request for a funded funding row, stored on the row (the payer decides it). */
async function requestSend(deps: MoneyDeps, tx: Tx, fundingId: string): Promise<void> {
  const req = await deps.approvals.request(tx, {
    kind: HR_FUNDING_MARK_KIND,
    resourceId: fundingId,
    requestedByAgentId: null,
    requestedForUserId: null,
    eventId: null,
  });
  await tx.update(hrFundings).set({ sendRequestId: req.id }).where(eq(hrFundings.id, fundingId));
}

export async function openPayouts(
  deps: MoneyDeps,
  tx: Tx,
  month: { id: string; organizationId: string },
  snapshot: Pick<HrEngineInput, "routes">,
  output: HrEngineOutput,
  confirmationSeq: number,
): Promise<OpenPayoutsResult> {
  const payCurrency = new Map(snapshot.routes.map((r) => [r.routeId, r.payCurrency as string]));
  const totals = new Map<
    string,
    { personId: string; routeId: string; currency: string; amountMinor: number }
  >();
  for (const line of output.lines) {
    if (line.personId === null) continue;
    // WR-07: a person's line without a route would be confirmed and never paid.
    if (line.routeId === null) return { ok: false, code: "unrouted_lines" };
    // CR-03: a route funds and pays only its own pay currency; a line in another one is never paid out.
    if (payCurrency.get(line.routeId) !== line.currency) return { ok: false, code: "currency_mismatch" };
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
  if (rows.length === 0) return { ok: true, count: 0, fundings: 0 };

  const routeIds = [...new Set(rows.map((r) => r.routeId))];
  // CR-01: who moves the money is the month's snapshot (what the managers confirmed), never the route as it is now;
  // the live row only fills in a snapshot built before the operators were part of it.
  const snapped = new Map(snapshot.routes.map((r) => [r.routeId, r]));
  const fromSnapshot = <
    T extends { id: string; payerUserId: string | null; intermediaryUserId: string | null },
  >(
    r: T,
  ): T => {
    const s = snapped.get(r.id);
    return {
      ...r,
      payerUserId: s?.payerUserId !== undefined ? s.payerUserId : r.payerUserId,
      intermediaryUserId: s?.intermediaryUserId !== undefined ? s.intermediaryUserId : r.intermediaryUserId,
    };
  };
  const routes = new Map(
    (
      await tx
        .select({
          id: hrPayRoutes.id,
          kind: hrPayRoutes.kind,
          payerUserId: hrPayRoutes.payerUserId,
          intermediaryUserId: hrPayRoutes.intermediaryUserId,
          payCurrency: hrPayRoutes.payCurrency,
          fundingCurrency: hrPayRoutes.fundingCurrency,
        })
        .from(hrPayRoutes)
        .where(inArray(hrPayRoutes.id, routeIds))
    ).map((r) => [r.id, fromSnapshot(r)]),
  );
  const names = new Map(
    (
      await tx
        .select({ id: hrPeople.id, displayName: hrPeople.displayName })
        .from(hrPeople)
        .where(inArray(hrPeople.id, [...new Set(rows.map((r) => r.personId))]))
    ).map((p) => [p.id, p.displayName]),
  );

  const payouts = await tx
    .insert(hrPayouts)
    .values(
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
    )
    .returning({ id: hrPayouts.id, operatorUserId: hrPayouts.operatorUserId });

  // D-05: one aggregate funding per via-intermediary route (in its own pay currency too, without FX: CR-02).
  let fundings = 0;
  const funded = new Set<string>();
  for (const totalsOfRoute of output.routes) {
    const route = routes.get(totalsOfRoute.routeId);
    if (route?.kind !== "via_intermediary" || totalsOfRoute.fundingStatus === "none") continue;
    const f = totalsOfRoute.funding;
    const [row] = await tx
      .insert(hrFundings)
      .values({
        organizationId: month.organizationId,
        monthId: month.id,
        routeId: route.id,
        confirmationSeq,
        payerUserId: route.payerUserId,
        intermediaryUserId: route.intermediaryUserId,
        // Without a rate the output names no funding: the route's funding currency.
        currency: f?.currency ?? route.fundingCurrency ?? route.payCurrency,
        counterValueMinor: f?.counterValueMinor ?? null,
        commissionMinor: f?.commissionMinor ?? null,
        totalMinor: f?.totalMinor ?? null,
        fxRateId: f?.quoteId ?? null,
        status: f ? "pending" : "awaiting_rate",
      })
      .returning({ id: hrFundings.id });
    if (!row) throw new Error("hr funding insert returned no row");
    fundings += 1;
    if (f && route.payerUserId) {
      await requestSend(deps, tx, row.id);
      funded.add(route.id);
    }
  }
  for (const p of payouts) {
    if (!p.operatorUserId) continue;
    const req = await deps.approvals.request(tx, {
      kind: HR_PAYOUT_MARK_KIND,
      resourceId: p.id,
      requestedByAgentId: null,
      requestedForUserId: null,
      eventId: null,
    });
    await tx.update(hrPayouts).set({ requestId: req.id }).where(eq(hrPayouts.id, p.id));
  }

  for (const routeId of routeIds.sort()) {
    const route = routes.get(routeId);
    if (!route) continue;
    if (route.kind === "via_intermediary") {
      if (funded.has(routeId)) {
        await notify(deps, tx, {
          organizationId: month.organizationId,
          monthId: month.id,
          routeId,
          step: "funding_send",
        });
      }
    } else if (route.payerUserId) {
      await notify(deps, tx, {
        organizationId: month.organizationId,
        monthId: month.id,
        routeId,
        step: "payouts_direct",
      });
    }
  }
  return { ok: true, count: payouts.length, fundings };
}

/**
 * 07.19-14 (D-07, D-08, PD-16): a manager's manual rate for a confirmed month's route that is `awaiting_rate`. The
 * route's funding is computed from the month's frozen snapshot with that one quote (the engine, never a guess), the
 * row gets its amounts and rate and turns `pending`, the payer's `send` request is opened and they are told. A month
 * not confirmed (or further) or a route without such a funding changes nothing. Runs under the HR lens.
 */
export async function fundAwaitingRoute(
  deps: MoneyDeps,
  tx: Tx,
  p: { monthId: string; routeId: string; quote: FxQuote },
): Promise<boolean> {
  const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.id, p.monthId)).limit(1);
  if (!month || !["confirmed", "paying"].includes(month.status) || !month.snapshot) return false;
  const [funding] = await tx
    .select()
    .from(hrFundings)
    .where(
      and(
        eq(hrFundings.monthId, p.monthId),
        eq(hrFundings.routeId, p.routeId),
        eq(hrFundings.status, "awaiting_rate"),
      ),
    )
    .for("update");
  if (!funding) return false;
  const snapshot = month.snapshot as HrEngineInput;
  const output = computeMonth({ ...snapshot, quotes: [p.quote] });
  const computed = output.routes.find((r) => r.routeId === p.routeId)?.funding;
  if (!computed) return false;
  await tx
    .update(hrFundings)
    .set({
      currency: computed.currency,
      counterValueMinor: computed.counterValueMinor,
      commissionMinor: computed.commissionMinor,
      totalMinor: computed.totalMinor,
      fxRateId: p.quote.id ?? null,
      status: "pending",
      updatedAt: sql`now()`,
    })
    .where(eq(hrFundings.id, funding.id));
  if (!funding.payerUserId) return true;
  await requestSend(deps, tx, funding.id);
  await notify(deps, tx, {
    organizationId: month.organizationId,
    monthId: month.id,
    routeId: p.routeId,
    step: "funding_send",
  });
  return true;
}
