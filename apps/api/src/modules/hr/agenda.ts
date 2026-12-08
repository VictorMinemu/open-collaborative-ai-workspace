import { daysInMonth, periodOf } from "@ocw/contracts";
import {
  hrAgendaRuns,
  hrFundings,
  hrMonths,
  hrPayouts,
  hrPayRoutes,
  type hrSettings,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, isNotNull, lte } from "drizzle-orm";
import type { Core } from "../../core";
import { loadDirectory } from "../chat";
import type { ChaseRow } from "./agenda-text";
import { localNow } from "./time-zone";

/**
 * Phase 07.21 (D-03, D-23, D-40, D-41, D-44, HRO-02, HRO-05, PD-09, PD-11; ADR-0056): the month's agenda, one more
 * pass of each organization's quarter-hour `hr.time_tick` (`time-tick.ts`), in the same user-less transaction and
 * under the same settings row lock. Dates and times are the organization's own (`localNow` of its zone), never cron, so
 * short months and DST are plain date arithmetic.
 *
 * - The chase (D-03, D-41): on a route's chase date (its own `chase_day`, else the organization's, clamped to the
 *   month's last day: `effectiveChaseDate`) at or after the organization's `chase_time`, each person responsible for a
 *   live unmarked row of a `confirmed`/`paying` month up to the current period (a funding pending or waiting for its
 *   rate → its payer; a funding sent → its intermediary; a pending payout → its operator, once there is something to
 *   pay with) gets ONE `hr_agenda_runs` row per (period, route, person) and ONE `hr.time_notify { step: "chase", runId }`
 *   job. The job re-reads that person's rows when it posts and writes only to their own 1:1 DM with the HR agent:
 *   never the team, a channel, a group or anyone else (D-03 "never the team"). A row marked `problem` counts as marked.
 *
 * Every run is inserted `ON CONFLICT DO NOTHING RETURNING` on its unique `ref`, so a later tick, another replica or a
 * re-sent job never asks twice (Pitfall 8). Runs are append-only (post-migrate.sql).
 */

type AgendaCore = Pick<Core, "jobs" | "audit">;
type SettingsRow = typeof hrSettings.$inferSelect;

export interface AgendaResult {
  /** Chase runs created (one per period, route and responsible person). */
  chases: number;
  /** Every run created by this pass. */
  runs: number;
}

/** Pitfall 2: the chase date of `period`: `chaseDay`, clamped to the month's last day (31 → 28 Feb, 30 Apr). */
export function effectiveChaseDate(period: string, chaseDay: number): string {
  const day = Math.min(Math.max(1, chaseDay), daysInMonth(period));
  return `${period}-${String(day).padStart(2, "0")}`;
}

/** Whether the organization-local `now` has reached `date` at `time` (later days of the month count too). */
function reached(local: { date: string; time: string }, date: string, time: string): boolean {
  return local.date > date || (local.date === date && local.time >= time);
}

/** One unmarked row with who must mark it, on which route, in which pay run. */
export interface UnmarkedItem {
  routeId: string;
  userId: string;
  period: string;
  row: ChaseRow;
}

const ORDER: Record<ChaseRow["kind"], number> = { funding_send: 0, funding_receive: 1, payout: 2 };
const label = (r: ChaseRow) => (r.kind === "payout" ? r.payee : r.counterpart);

/**
 * D-03: the live unmarked rows of `confirmed`/`paying` months up to `upTo`, each with the person who must mark it now
 * (see the file comment), optionally only on `routeIds` and for `userId`. A pending payout of a via-intermediary route
 * waits until its funding is received (the intermediary has nothing to pay with before). Read user-less (the job's tx).
 */
export async function unmarkedRows(
  tx: Tx,
  p: { upTo: string; routeIds?: readonly string[]; userId?: string },
): Promise<UnmarkedItem[]> {
  if (p.routeIds && p.routeIds.length === 0) return [];
  const months = await tx
    .select({ id: hrMonths.id, period: hrMonths.period })
    .from(hrMonths)
    .where(and(inArray(hrMonths.status, ["confirmed", "paying"]), lte(hrMonths.period, p.upTo)));
  if (months.length === 0) return [];
  const periodOfMonth = new Map(months.map((m) => [m.id, m.period]));
  const monthIds = [...periodOfMonth.keys()];
  const routeFilter = <T extends typeof hrFundings.routeId | typeof hrPayouts.routeId>(col: T) =>
    p.routeIds ? inArray(col, [...p.routeIds]) : undefined;

  const routes = new Map(
    (
      await tx
        .select({ id: hrPayRoutes.id, name: hrPayRoutes.name, kind: hrPayRoutes.kind })
        .from(hrPayRoutes)
    ).map((r) => [r.id, r]),
  );
  const fundings = await tx
    .select()
    .from(hrFundings)
    .where(and(inArray(hrFundings.monthId, monthIds), routeFilter(hrFundings.routeId)));
  const live = fundings.filter((f) => f.status !== "void");
  const fundingOf = new Map(live.map((f) => [`${f.monthId}:${f.routeId}`, f]));
  const payouts = await tx
    .select()
    .from(hrPayouts)
    .where(
      and(
        inArray(hrPayouts.monthId, monthIds),
        eq(hrPayouts.status, "pending"),
        isNotNull(hrPayouts.operatorUserId),
        routeFilter(hrPayouts.routeId),
      ),
    );
  const dir = await loadDirectory(tx);
  const nameOf = (userId: string | null) => (userId ? (dir.users.get(userId)?.displayName ?? "") : "");

  const out: UnmarkedItem[] = [];
  for (const f of live) {
    const route = routes.get(f.routeId);
    const period = periodOfMonth.get(f.monthId);
    if (!route || !period) continue;
    const send = f.status === "pending" || f.status === "awaiting_rate";
    if (!send && f.status !== "sent") continue;
    const userId = send ? f.payerUserId : f.intermediaryUserId;
    const counterpart = nameOf(send ? f.intermediaryUserId : f.payerUserId);
    if (!userId || !counterpart) continue;
    out.push({
      routeId: f.routeId,
      userId,
      period,
      row: {
        kind: send ? "funding_send" : "funding_receive",
        counterpart,
        amountMinor: f.status === "awaiting_rate" ? null : f.totalMinor,
        currency: f.currency,
        route: route.name,
        period,
      },
    });
  }
  for (const po of payouts) {
    const route = routes.get(po.routeId);
    const period = periodOfMonth.get(po.monthId);
    if (!route || !period || !po.operatorUserId) continue;
    if (route.kind === "via_intermediary") {
      const f = fundingOf.get(`${po.monthId}:${po.routeId}`);
      if (f && f.status !== "received") continue;
    }
    out.push({
      routeId: po.routeId,
      userId: po.operatorUserId,
      period,
      row: {
        kind: "payout",
        payee: po.payeeLabel,
        amountMinor: po.amountMinor,
        currency: po.currency,
        route: route.name,
        period,
      },
    });
  }
  const mine = p.userId
    ? out.filter((i) => i.userId.toLowerCase() === (p.userId as string).toLowerCase())
    : out;
  return mine.sort(
    (a, b) =>
      (a.period < b.period ? -1 : a.period > b.period ? 1 : 0) ||
      ORDER[a.row.kind] - ORDER[b.row.kind] ||
      (label(a.row) < label(b.row) ? -1 : label(a.row) > label(b.row) ? 1 : 0),
  );
}

/** Inserts one run on its unique ref; returns its id only when this call created it. */
async function newRun(
  tx: Tx,
  run: Omit<typeof hrAgendaRuns.$inferInsert, "organizationId" | "id" | "createdAt">,
): Promise<string | null> {
  const [row] = await tx
    .insert(hrAgendaRuns)
    .values({ ...run, organizationId: tenantOf(tx).organizationId })
    .onConflictDoNothing()
    .returning({ id: hrAgendaRuns.id });
  return row?.id ?? null;
}

/** The chase pass (see the file comment); returns how many runs it created. */
async function chasePass(
  core: AgendaCore,
  tx: Tx,
  p: { settings: SettingsRow; local: { date: string; time: string }; period: string },
): Promise<number> {
  const routes = await tx.select({ id: hrPayRoutes.id, chaseDay: hrPayRoutes.chaseDay }).from(hrPayRoutes);
  const due = routes
    .filter((r) =>
      reached(p.local, effectiveChaseDate(p.period, r.chaseDay ?? p.settings.chaseDay), p.settings.chaseTime),
    )
    .map((r) => r.id);
  if (due.length === 0) return 0;
  const items = await unmarkedRows(tx, { upTo: p.period, routeIds: due });
  const groups = new Map<string, { routeId: string; userId: string }>();
  for (const i of items) groups.set(`${i.routeId}:${i.userId}`, { routeId: i.routeId, userId: i.userId });
  const { organizationId } = tenantOf(tx);
  let created = 0;
  for (const g of [...groups.values()].sort((a, b) =>
    `${a.routeId}:${a.userId}` < `${b.routeId}:${b.userId}` ? -1 : 1,
  )) {
    const runId = await newRun(tx, {
      kind: "chase",
      ref: `chase:${p.period}:${g.routeId}:${g.userId}`,
      period: p.period,
      userId: g.userId,
      routeId: g.routeId,
    });
    if (!runId) continue;
    await core.jobs.sendInTx(tx, "hr.time_notify", {
      organizationId,
      step: "chase",
      questionId: null,
      correctionId: null,
      absenceId: null,
      runId,
    });
    created++;
  }
  return created;
}

/**
 * The agenda of one organization's quarter hour (see the file comment). `agentId` is the live HR agent (null when
 * there is none).
 */
export async function agendaPass(
  core: AgendaCore,
  tx: Tx,
  p: { settings: SettingsRow; agentId: string | null; now: Date },
): Promise<AgendaResult> {
  const local = localNow(p.settings.timeZone, p.now);
  const period = periodOf(local.date);
  if (!p.agentId) return { chases: 0, runs: 0 };
  const chases = await chasePass(core, tx, { settings: p.settings, local, period });
  return { chases, runs: chases };
}

/** An agenda run by id and kind (null when gone or of another kind). */
export async function loadRun(
  tx: Tx,
  id: string | undefined,
  kind: (typeof hrAgendaRuns.$inferSelect)["kind"],
): Promise<typeof hrAgendaRuns.$inferSelect | null> {
  if (!id) return null;
  const [row] = await tx
    .select()
    .from(hrAgendaRuns)
    .where(and(eq(hrAgendaRuns.id, id), eq(hrAgendaRuns.kind, kind)))
    .limit(1);
  return row ?? null;
}
