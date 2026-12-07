import type { HrCurrency, HrPayRoute, HrPayRouteCreate } from "@ocw/contracts";
import { hrPayRoutes, type Tx, tenantOf } from "@ocw/db";
import { asc, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { assertActiveMember } from "./access";

/**
 * Phase 07.19 (D-05, D-07, D-08, D-24; ADR-0054): pay routes. Configuration every member with `hr.read` reads (the
 * table has no row policy beyond the tenant's); only managers write, under the HR lens (the caller runs these inside
 * `withHrLens`). Archived, never deleted. Audit carries ids only.
 */

export type PayRouteRow = typeof hrPayRoutes.$inferSelect;

const iso = (v: string | null): string | null => (v === null ? null : new Date(v).toISOString());

export function toPayRoute(r: PayRouteRow): HrPayRoute {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    payerUserId: r.payerUserId,
    intermediaryUserId: r.intermediaryUserId,
    payCurrency: r.payCurrency as HrCurrency,
    fundingCurrency: (r.fundingCurrency as HrCurrency | null) ?? null,
    fxSource: r.fxSource ?? null,
    commissionPercent: r.commissionPercent ?? "0",
    commissionFixedMinor: r.commissionFixedMinor ?? 0,
    payByDay: r.payByDay,
    archivedAt: iso(r.archivedAt),
  };
}

export async function listPayRoutes(tx: Tx): Promise<HrPayRoute[]> {
  const rows = await tx.select().from(hrPayRoutes).orderBy(asc(hrPayRoutes.createdAt), asc(hrPayRoutes.id));
  return rows.map(toPayRoute);
}

/** The tenant's route `id` (null when absent: RLS hides every other organization's). */
export async function findPayRoute(tx: Tx, id: string): Promise<PayRouteRow | null> {
  const [row] = await tx.select().from(hrPayRoutes).where(eq(hrPayRoutes.id, id)).limit(1);
  return row ?? null;
}

/** Inserts a route (the caller holds the HR lens). Payer and intermediary must be active members. */
export async function createPayRoute(
  core: Pick<Core, "audit">,
  tx: Tx,
  body: HrPayRouteCreate,
): Promise<HrPayRoute> {
  if (body.payerUserId) await assertActiveMember(tx, body.payerUserId);
  if (body.intermediaryUserId) await assertActiveMember(tx, body.intermediaryUserId);
  const [row] = await tx
    .insert(hrPayRoutes)
    .values({
      organizationId: tenantOf(tx).organizationId,
      name: body.name,
      kind: body.kind,
      payerUserId: body.payerUserId,
      intermediaryUserId: body.intermediaryUserId,
      payCurrency: body.payCurrency,
      fundingCurrency: body.fundingCurrency,
      fxSource: body.fxSource,
      commissionPercent: body.commissionPercent,
      commissionFixedMinor: body.commissionFixedMinor,
      payByDay: body.payByDay,
    })
    .returning();
  if (!row) throw new Error("pay route insert failed");
  await core.audit.record(tx, {
    action: "hr.route_created",
    resourceType: "hr_pay_route",
    resourceId: row.id,
    metadata: { routeId: row.id, kind: row.kind },
  });
  return toPayRoute(row);
}

/** Whether the tenant has any route (preset A applies only to an organization with none). */
export async function hasPayRoutes(tx: Tx): Promise<boolean> {
  const [row] = await tx.select({ id: hrPayRoutes.id }).from(hrPayRoutes).limit(1);
  return row !== undefined;
}

/** A live route of the tenant, for terms and groups: 400 `route_not_found` when missing, `route_archived` when archived. */
export async function requireLiveRoute(tx: Tx, id: string): Promise<PayRouteRow> {
  const row = await findPayRoute(tx, id);
  if (!row) throw new HttpError(400, "route_not_found", "That pay route does not exist");
  if (row.archivedAt !== null) throw new HttpError(400, "route_archived", "That pay route is archived");
  return row;
}
