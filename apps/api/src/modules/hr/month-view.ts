import {
  type ApprovalRequestStatus,
  addToTotals,
  type HrCurrency,
  HrEngineOutput,
  type HrLine,
  type HrMonthPersonRow,
  type HrMonthRoute,
  type HrMonthSummary,
  type HrMonthView,
  type Totals,
} from "@ocw/contracts";
import { approvalRequests, hrLedger, hrMonths, hrPayRoutes, hrPeople, type Tx } from "@ocw/db";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { notFound } from "../../lib/errors";
import { headcountOf, type MonthRow } from "./month-kind";

/**
 * Phase 07.19 (D-09, D-31, PD-13, PD-17; ADR-0054): the month as the panel shows it, built from the STORED engine output
 * (never recomputed), so the panel and the card show the same numbers. Names come from `hr_people` read under the HR
 * lens (the routes are manager-only); `previous` is each person's total in the previous period's confirmed ledger
 * lines of its current confirmation (null when that month was never confirmed or did not pay them).
 */

const EMPTY_OUTPUT = (period: string): HrEngineOutput => ({
  period,
  lines: [],
  anomalies: [],
  dueSteps: [],
  withoutTerms: [],
  routes: [],
});

const iso = (v: string | null): string | null => (v === null ? null : new Date(v).toISOString());

const CONFIRMED = ["confirmed", "paying", "closed"] as const;

function outputOf(month: MonthRow): HrEngineOutput {
  return month.output === null ? EMPTY_OUTPUT(month.period) : HrEngineOutput.parse(month.output);
}

/**
 * 07.21 (D-25, PD-12): an imported month has no build: its lines are its `import` ledger lines (confirmation 1), shown
 * as they were written, never recomputed and never through the engine.
 */
async function importedOutputs(tx: Tx, months: readonly MonthRow[]): Promise<Map<string, HrEngineOutput>> {
  const out = new Map<string, HrEngineOutput>();
  const imported = months.filter((m) => m.importedAt !== null);
  if (imported.length === 0) return out;
  for (const m of imported) out.set(m.id, EMPTY_OUTPUT(m.period));
  const lines = await tx
    .select()
    .from(hrLedger)
    .where(
      and(
        inArray(
          hrLedger.monthId,
          imported.map((m) => m.id),
        ),
        eq(hrLedger.stage, "confirmed"),
        eq(hrLedger.confirmationSeq, 1),
      ),
    )
    .orderBy(asc(hrLedger.personId), asc(hrLedger.kind), asc(hrLedger.createdAt), asc(hrLedger.id));
  for (const l of lines) {
    if (l.monthId === null) continue;
    out.get(l.monthId)?.lines.push({
      personId: l.personId,
      routeId: l.routeId,
      kind: l.kind,
      amountMinor: l.amountMinor,
      currency: l.currency as HrCurrency,
      breakdown: l.breakdown,
      source: l.source,
    });
  }
  return out;
}

function totalsOf(lines: readonly Pick<HrLine, "currency" | "amountMinor">[]): Totals {
  let totals: Totals = {};
  for (const l of lines) totals = addToTotals(totals, l.currency, l.amountMinor);
  return totals;
}

/** `2027-01` → `2026-12`. */
export function previousPeriod(period: string): string {
  const [y, m] = period.split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** `GET /hr/months`: newest first, at most 120 (ten years), totals per currency over every person's lines. */
export async function listMonths(tx: Tx): Promise<HrMonthSummary[]> {
  const rows = await tx.select().from(hrMonths).orderBy(desc(hrMonths.period)).limit(120);
  const imported = await importedOutputs(tx, rows);
  return rows.map((m) => {
    const output = imported.get(m.id) ?? outputOf(m);
    return {
      id: m.id,
      period: m.period,
      status: m.status,
      buildSeq: m.buildSeq,
      confirmationSeq: m.confirmationSeq,
      builtAt: iso(m.builtAt),
      confirmedAt: iso(m.confirmedAt),
      headcount: headcountOf(output),
      totals: totalsOf(output.lines.filter((l) => l.personId !== null)),
      ...(m.importedAt !== null ? { imported: true } : {}),
    };
  });
}

/** Each person's totals in the previous period's current confirmation, when that month was confirmed. */
async function previousTotals(
  tx: Tx,
  period: string,
  personIds: readonly string[],
): Promise<Map<string, Totals>> {
  const out = new Map<string, Totals>();
  if (personIds.length === 0) return out;
  const [prev] = await tx
    .select({ id: hrMonths.id, confirmationSeq: hrMonths.confirmationSeq })
    .from(hrMonths)
    .where(and(eq(hrMonths.period, previousPeriod(period)), inArray(hrMonths.status, [...CONFIRMED])))
    .limit(1);
  if (!prev) return out;
  const lines = await tx
    .select({ personId: hrLedger.personId, currency: hrLedger.currency, amountMinor: hrLedger.amountMinor })
    .from(hrLedger)
    .where(
      and(
        eq(hrLedger.monthId, prev.id),
        eq(hrLedger.stage, "confirmed"),
        eq(hrLedger.confirmationSeq, prev.confirmationSeq),
        inArray(hrLedger.personId, [...personIds]),
      ),
    );
  for (const l of lines) {
    if (l.personId === null) continue;
    out.set(l.personId, addToTotals(out.get(l.personId) ?? {}, l.currency as HrCurrency, l.amountMinor));
  }
  return out;
}

/** `GET /hr/months/:period` (managers, under the HR lens): 404 `month_not_found` for a period never built. */
export async function monthView(tx: Tx, period: string): Promise<HrMonthView> {
  const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.period, period)).limit(1);
  if (!month) throw notFound("No pay run for that month", "month_not_found");
  const output = (await importedOutputs(tx, [month])).get(month.id) ?? outputOf(month);

  const personIds = [
    ...new Set([
      ...output.lines.map((l) => l.personId).filter((id): id is string => id !== null),
      ...output.withoutTerms,
    ]),
  ];
  const names = new Map(
    personIds.length
      ? (
          await tx
            .select({ id: hrPeople.id, displayName: hrPeople.displayName })
            .from(hrPeople)
            .where(inArray(hrPeople.id, personIds))
        ).map((p) => [p.id, p.displayName])
      : [],
  );
  const nameOf = (id: string) => (names.get(id) ?? "Unknown person").slice(0, 120);
  const previous = await previousTotals(tx, month.period, personIds);

  const routeIds = output.routes.map((r) => r.routeId);
  const routeRows = new Map(
    routeIds.length
      ? (
          await tx
            .select({ id: hrPayRoutes.id, name: hrPayRoutes.name, payByDay: hrPayRoutes.payByDay })
            .from(hrPayRoutes)
            .where(inArray(hrPayRoutes.id, routeIds))
        ).map((r) => [r.id, r])
      : [],
  );

  /** One row per person among `lines` (people in engine order), with the lines, their totals and last month's. */
  const peopleOf = (lines: readonly HrLine[]): HrMonthPersonRow[] => {
    const byPerson = new Map<string, HrLine[]>();
    for (const l of lines) {
      if (l.personId === null) continue;
      byPerson.set(l.personId, [...(byPerson.get(l.personId) ?? []), l]);
    }
    return [...byPerson.entries()].map(([personId, own]) => ({
      personId,
      displayName: nameOf(personId),
      lines: own,
      totals: totalsOf(own),
      previous: previous.get(personId) ?? null,
    }));
  };

  const routes: HrMonthRoute[] = output.routes.map((r) => {
    const row = routeRows.get(r.routeId);
    return {
      ...r,
      name: row?.name ?? "Route",
      payByDay: row?.payByDay ?? 28,
      people: peopleOf(output.lines.filter((l) => l.routeId === r.routeId)),
    };
  });

  let approval: HrMonthView["approval"] = null;
  if (month.approvalRequestId) {
    const [req] = await tx
      .select({
        id: approvalRequests.id,
        actionHash: approvalRequests.actionHash,
        status: approvalRequests.status,
        expired: sql<boolean>`${approvalRequests.expiresAt} <= now()`,
      })
      .from(approvalRequests)
      .where(eq(approvalRequests.id, month.approvalRequestId))
      .limit(1);
    if (req) {
      const status: ApprovalRequestStatus = req.status === "pending" && req.expired ? "expired" : req.status;
      approval = { id: req.id, actionHash: req.actionHash, status };
    }
  }

  return {
    id: month.id,
    period: month.period,
    status: month.status,
    buildSeq: month.buildSeq,
    confirmationSeq: month.confirmationSeq,
    builtAt: iso(month.builtAt),
    confirmedAt: iso(month.confirmedAt),
    closedAt: iso(month.closedAt),
    headcount: headcountOf(output),
    routes,
    unrouted: peopleOf(output.lines.filter((l) => l.routeId === null)),
    anomalies: output.anomalies,
    dueSteps: output.dueSteps,
    withoutTerms: output.withoutTerms.map((personId) => ({ personId, displayName: nameOf(personId) })),
    approval,
    snapshotHash: month.snapshotHash,
    ...(month.importedAt !== null ? { imported: true } : {}),
  };
}
