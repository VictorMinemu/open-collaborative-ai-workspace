import { addDays, computeMonth, daysInMonth, type HrDueStep, HrEngineInput, periodOf } from "@ocw/contracts";
import {
  hrAgendaRuns,
  hrFundings,
  hrMonths,
  hrPayouts,
  hrPayRoutes,
  hrPeople,
  hrRaiseRules,
  type hrSettings,
  type Tx,
  tenantOf,
  withSavepoint,
} from "@ocw/db";
import { and, asc, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import type { Core } from "../../core";
import { loadDirectory } from "../chat";
import type { ChaseRow } from "./agenda-text";
import { loadEngineInput } from "./load";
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
 * - The receipt reminders (D-44): on the same route chase date, each paid payout of the chased pay run or the one
 *   before whose person has an account and has not answered (`receipt_status` null) gets ONE `receipt_reminder` run
 *   (ref per payout) and ONE post in that recipient's own DM: a sentence only (07.21-09 owns the receipt request).
 * - The raise pass (HRO-05, D-23): from `calcDay − raiseLeadDays` of the current period until its month is confirmed,
 *   each due raise step that requires approval and is not applied (`dueRaiseSteps`, the engine's) gets ONE `raise_due`
 *   run (ref per person, rule and date, forever: a denied step is never asked again) and the job opens ONE turn-less
 *   `raise_step.approve` proposal (`createScheduledProposal`), its card where only managers read.
 * - No live HR agent (PD-11): nothing is queued; ONE `no_agent` run per period guards ONE `hr.agenda_unposted` audit.
 *
 * Every run is inserted `ON CONFLICT DO NOTHING RETURNING` on its unique `ref`, so a later tick, another replica or a
 * re-sent job never asks twice (Pitfall 8). Runs are append-only (post-migrate.sql).
 */

type AgendaCore = Pick<Core, "jobs" | "audit" | "log">;
type SettingsRow = typeof hrSettings.$inferSelect;

export interface AgendaResult {
  /** Chase runs created (one per period, route and responsible person). */
  chases: number;
  /** Receipt reminders created (one per paid, unanswered payout of a recipient with an account). */
  reminders: number;
  /** Raise-step proposals queued (one per person, rule and date, ever). */
  raises: number;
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

/**
 * The live routes whose chase date of `period` the organization-local `local` has reached. An archived route is never
 * chased (review IN-04); its live rows stay in the operator's My payouts.
 */
async function dueRoutes(
  tx: Tx,
  p: { settings: SettingsRow; local: { date: string; time: string }; period: string },
): Promise<string[]> {
  const routes = await tx
    .select({ id: hrPayRoutes.id, chaseDay: hrPayRoutes.chaseDay })
    .from(hrPayRoutes)
    .where(isNull(hrPayRoutes.archivedAt));
  return routes
    .filter((r) =>
      reached(p.local, effectiveChaseDate(p.period, r.chaseDay ?? p.settings.chaseDay), p.settings.chaseTime),
    )
    .map((r) => r.id)
    .sort();
}

/** The chase groups of `due` routes: one per (route, responsible person) with a live unmarked row. */
async function chaseGroups(
  tx: Tx,
  p: { period: string; due: readonly string[] },
): Promise<Array<{ routeId: string; userId: string }>> {
  const items = await unmarkedRows(tx, { upTo: p.period, routeIds: p.due });
  const groups = new Map<string, { routeId: string; userId: string }>();
  for (const i of items) groups.set(`${i.routeId}:${i.userId}`, { routeId: i.routeId, userId: i.userId });
  return [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, g]) => g);
}

/** A paid payout whose recipient (with an account) has not answered yet (D-44). */
export interface ReceiptDue {
  payoutId: string;
  personId: string;
  userId: string;
  routeId: string;
  period: string;
  amountMinor: number;
  currency: string;
}

/**
 * D-44: paid payouts on `due` routes of the chased pay run and the one before (a run is often paid after its chase
 * day), whose person has an account and has not answered (`receipt_status` null: `received` and `problem` are
 * answers). Older runs are never reminded: the receipt card and My HR still ask.
 */
export async function receiptsDue(
  tx: Tx,
  p: { period: string; due?: readonly string[]; payoutId?: string },
): Promise<ReceiptDue[]> {
  if (p.due && p.due.length === 0) return [];
  const previous = periodOf(addDays(`${p.period}-01`, -1));
  const found = await tx
    .select({
      payoutId: hrPayouts.id,
      personId: hrPayouts.personId,
      userId: hrPeople.userId,
      routeId: hrPayouts.routeId,
      period: hrMonths.period,
      amountMinor: hrPayouts.amountMinor,
      currency: hrPayouts.currency,
    })
    .from(hrPayouts)
    .innerJoin(hrMonths, eq(hrMonths.id, hrPayouts.monthId))
    .innerJoin(hrPeople, eq(hrPeople.id, hrPayouts.personId))
    .where(
      and(
        eq(hrPayouts.status, "paid"),
        isNull(hrPayouts.receiptStatus),
        isNotNull(hrPeople.userId),
        inArray(hrMonths.period, [previous, p.period]),
        p.due ? inArray(hrPayouts.routeId, [...p.due]) : undefined,
        p.payoutId ? eq(hrPayouts.id, p.payoutId) : undefined,
      ),
    )
    .orderBy(asc(hrPayouts.id));
  return found.flatMap((r) => (r.userId ? [{ ...r, userId: r.userId }] : []));
}

/** Queues one `hr.time_notify` agenda step for a new run. */
async function queueStep(
  core: AgendaCore,
  tx: Tx,
  step: "chase" | "receipt_reminder" | "raise_due",
  runId: string,
) {
  await core.jobs.sendInTx(tx, "hr.time_notify", {
    organizationId: tenantOf(tx).organizationId,
    step,
    questionId: null,
    correctionId: null,
    absenceId: null,
    runId,
  });
}

/**
 * PD-11: without a live HR agent nothing is posted; ONE `no_agent` run per period guards ONE
 * `hr.agenda_unposted { step: "chase", period, code: "no_agent" }` audit, however many ticks find work to do.
 */
async function noAgent(core: AgendaCore, tx: Tx, period: string): Promise<number> {
  const runId = await newRun(tx, { kind: "no_agent", ref: `no_agent:${period}`, period });
  if (!runId) return 0;
  await core.audit.record(tx, {
    action: "hr.agenda_unposted",
    resourceType: "hr_agenda_run",
    resourceId: runId,
    result: "error",
    metadata: { step: "chase", period, code: "no_agent" },
  });
  return 1;
}

/**
 * The agenda of one organization's quarter hour (see the file comment). `agentId` is the live HR agent (null when
 * there is none: the work is found, nothing is queued, and the period's `no_agent` run says so once).
 */
export async function agendaPass(
  core: AgendaCore,
  tx: Tx,
  p: { settings: SettingsRow; agentId: string | null; now: Date },
): Promise<AgendaResult> {
  const local = localNow(p.settings.timeZone, p.now);
  const period = periodOf(local.date);
  const due = await dueRoutes(tx, { settings: p.settings, local, period });
  const groups = due.length ? await chaseGroups(tx, { period, due }) : [];
  const receipts = due.length ? await receiptsDue(tx, { period, due }) : [];
  const steps = await raiseStepsSafely(core, tx, { settings: p.settings, local, period });
  if (!p.agentId) {
    const work = groups.length + receipts.length + steps.length;
    return { chases: 0, reminders: 0, raises: 0, runs: work > 0 ? await noAgent(core, tx, period) : 0 };
  }

  let chases = 0;
  for (const g of groups) {
    const runId = await newRun(tx, {
      kind: "chase",
      ref: `chase:${period}:${g.routeId}:${g.userId}`,
      period,
      userId: g.userId,
      routeId: g.routeId,
    });
    if (!runId) continue;
    await queueStep(core, tx, "chase", runId);
    chases++;
  }
  // D-44: the recipients' reminders, once per payout (a payout belongs to one pay run).
  let reminders = 0;
  for (const r of receipts) {
    const runId = await newRun(tx, {
      kind: "receipt_reminder",
      ref: `receipt_reminder:${r.payoutId}`,
      period: r.period,
      userId: r.userId,
      personId: r.personId,
      routeId: r.routeId,
      payoutId: r.payoutId,
    });
    if (!runId) continue;
    await queueStep(core, tx, "receipt_reminder", runId);
    reminders++;
  }
  // HRO-05, Pitfall 8: one run per (person, rule, date), forever: a denied step is never asked again.
  let raises = 0;
  for (const s of steps) {
    const runId = await newRun(tx, {
      kind: "raise_due",
      ref: `raise:${s.personId}:${s.ruleId}:${s.effectiveOn}`,
      period,
      personId: s.personId,
      ruleId: s.ruleId,
      effectiveOn: s.effectiveOn,
    });
    if (!runId) continue;
    await queueStep(core, tx, "raise_due", runId);
    raises++;
  }
  return { chases, reminders, raises, runs: chases + reminders + raises };
}

/**
 * HRO-05 (D-23, PD-11): the due raise steps that need a manager's decision, from `max(1, calcDay − raiseLeadDays)` of
 * the current period while its month is absent, a draft or proposed: the engine's own `dueSteps` for that period
 * (`loadEngineInput` + `computeMonth`, never a model's figure), those with `requiresApproval && !applied`. Nothing is
 * computed while no live rule is gated.
 */
export async function dueRaiseSteps(
  tx: Tx,
  p: { settings: SettingsRow; local: { date: string; time: string }; period: string },
): Promise<HrDueStep[]> {
  const from = Math.max(1, p.settings.calcDay - p.settings.raiseLeadDays);
  if (p.local.date < `${p.period}-${String(from).padStart(2, "0")}`) return [];
  const [month] = await tx
    .select({ status: hrMonths.status })
    .from(hrMonths)
    .where(eq(hrMonths.period, p.period))
    .limit(1);
  if (month && month.status !== "draft" && month.status !== "proposed") return [];
  const [gated] = await tx
    .select({ id: hrRaiseRules.id })
    .from(hrRaiseRules)
    .where(and(eq(hrRaiseRules.requiresApproval, true), eq(hrRaiseRules.disabled, false)))
    .limit(1);
  if (!gated) return [];
  const input = await loadEngineInput(tx, { period: p.period });
  if (input.people.length === 0) return [];
  const out = computeMonth(HrEngineInput.parse({ ...input, quotes: [], routeIssues: undefined }));
  return out.dueSteps
    .filter((s) => s.requiresApproval && !s.applied)
    .sort((a, b) =>
      `${a.personId}:${a.ruleId}:${a.effectiveOn}` < `${b.personId}:${b.ruleId}:${b.effectiveOn}` ? -1 : 1,
    );
}

/** The raise steps in a savepoint: a failure costs only this pass (logged by name), never the 07.20 passes. */
async function raiseStepsSafely(
  core: AgendaCore,
  tx: Tx,
  p: { settings: SettingsRow; local: { date: string; time: string }; period: string },
): Promise<HrDueStep[]> {
  try {
    return await withSavepoint(
      tx,
      (sp) => dueRaiseSteps(sp, p),
      () => true,
    );
  } catch (err) {
    core.log.warn({ err: { name: (err as Error)?.name } }, "hr agenda raise pass failed");
    return [];
  }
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
