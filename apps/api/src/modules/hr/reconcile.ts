import {
  addDays,
  addMonthsClamped,
  computeMonth,
  deriveDay,
  type HrEngineCalendar,
  HrEngineInput,
  type HrEnginePerson,
  periodBounds,
} from "@ocw/contracts";
import { hrLedger, hrMonths, hrPeople, hrQuestions, type Tx, tenantOf } from "@ocw/db";
import { and, asc, between, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { ZodError } from "zod";
import type { Core } from "../../core";
import { currentPeriod } from "./build";
import { loadClockDays } from "./clock";
import { loadTimeSnapshot } from "./load";
import { readHrSettingsRow } from "./settings";
import { rebuildProposedMonths } from "./stale";
import { orgYesterday } from "./time-load";

/**
 * Phase 07.20 (D-40, PD-20, PD-23, spec principle 5, research Pattern 7; ADR-0055): `hr.time_changed`, the user-less
 * worker every later change to a person's time facts goes through (a correction applied, an absence decided or
 * cancelled, a holiday added or removed, a Confirm of a month that already has time rows). One tenant transaction per
 * job, under `pg_advisory_xact_lock('hr_reconcile:<personId>')`, so two changes of one person never write twice.
 *
 * 1. PD-23: the person's open `unclosed_day` questions on a day of the range are answered once that day derives closed
 *    (`hr_questions` is written only through the lens or user-less, so the correction itself cannot).
 * 2. Each period overlapping the range: no month or `draft` → nothing (it builds from the facts as they are);
 *    `proposed` → its rebuild is queued (one per minute slot, `stale.ts`); `confirmed`, `paying` or `closed` with a
 *    `timeCutoff` in its snapshot → the person is recomputed with the current time facts (cutoff = the later of the
 *    snapshot's and min(month end, the organization's yesterday)) against the confirmed snapshot's person, and the
 *    difference per (route, currency), minus earlier `source = 'time'` agreed rows citing the month, is written as one
 *    `agreed` row each in the first period from now (after the month) whose month is absent, draft or proposed. A month
 *    without a cutoff (built before 07.20) paid no time facts: skipped. A month built before anyone started counting
 *    carries a cutoff but no `timeRules`: only its absences and holidays are reconciled (review HI-03).
 *
 * Idempotent by construction (a re-run finds a zero difference); a month past `proposed` is never written. Audited
 * `hr.time_reconciled { monthId, personId, rows }` (ids and a count only).
 */

export interface TimeChanged {
  organizationId: string;
  personId: string;
  from: string;
  to: string;
}

type MonthRow = typeof hrMonths.$inferSelect;
type ReconcileCore = Pick<Core, "db" | "audit" | "jobs">;

const PAST_PROPOSED: ReadonlySet<string> = new Set(["confirmed", "paying", "closed"]);
/** How far ahead the first open period is looked for (a whole year of confirmed months is already exceptional). */
const OPEN_PERIOD_SEARCH = 24;

const nextPeriod = (period: string) => addMonthsClamped(`${period}-01`, 1).slice(0, 7);

export async function runTimeChanged(
  core: ReconcileCore,
  data: TimeChanged,
  now: Date = new Date(),
): Promise<void> {
  await core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`hr_reconcile:${data.personId}`}, 0))`,
    );
    const settings = await readHrSettingsRow(tx);
    if (!settings) return;
    await answerClosedDays(tx, data);
    for (let period = data.from.slice(0, 7); period <= data.to.slice(0, 7); period = nextPeriod(period)) {
      const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.period, period)).limit(1);
      if (!month || month.status === "draft") continue;
      if (month.status === "proposed") {
        await rebuildProposedMonths(core, tx, period);
        continue;
      }
      if (PAST_PROPOSED.has(month.status)) {
        await reconcileMonth(core, tx, month, data.personId, settings.timeZone, now);
      }
    }
  });
}

/** PD-23: the person's open `unclosed_day` questions in the range whose day now derives closed are answered. */
async function answerClosedDays(tx: Tx, data: TimeChanged): Promise<void> {
  const open = await tx
    .select({ id: hrQuestions.id, day: hrQuestions.day })
    .from(hrQuestions)
    .where(
      and(
        eq(hrQuestions.kind, "unclosed_day"),
        eq(hrQuestions.personId, data.personId),
        eq(hrQuestions.status, "open"),
        between(hrQuestions.day, data.from, data.to),
      ),
    );
  for (const q of open) {
    if (q.day === null) continue;
    const days = await loadClockDays(tx, data.personId, q.day, q.day);
    const derived = deriveDay(days.get(q.day) ?? []);
    if (!derived.closed || derived.invalid) continue;
    await tx
      .update(hrQuestions)
      .set({ status: "answered", closedAt: sql`now()` })
      .where(eq(hrQuestions.id, q.id));
  }
}

const keyOf = (routeId: string | null, currency: string) => `${routeId ?? ""}|${currency}`;

function add(sums: Map<string, number>, key: string, amount: number): void {
  const next = (sums.get(key) ?? 0) + amount;
  if (!Number.isSafeInteger(next)) throw new RangeError("amount_overflow");
  sums.set(key, next);
}

/** The person's line totals per (route, currency) of a one-person run (funding is a route's, never a person's). */
function personTotals(input: unknown, personId: string): Map<string, number> {
  const out = computeMonth(HrEngineInput.parse(input));
  const sums = new Map<string, number>();
  for (const l of out.lines)
    if (l.personId === personId) add(sums, keyOf(l.routeId, l.currency), l.amountMinor);
  return sums;
}

async function reconcileMonth(
  core: ReconcileCore,
  tx: Tx,
  month: MonthRow,
  personId: string,
  timeZone: string,
  now: Date,
): Promise<void> {
  const parsed = HrEngineInput.safeParse(month.snapshot);
  if (!parsed.success) return;
  const snapshot = parsed.data;
  // PD-02, PD-31: a month built without a cutoff paid no time facts; nothing of it depends on them.
  if (snapshot.timeCutoff === undefined) return;
  const person = snapshot.people.find((p) => p.personId === personId);
  if (!person) return;

  const { first, last } = periodBounds(month.period);
  const yesterday = orgYesterday(timeZone, now);
  const live = yesterday < last ? yesterday : last;
  const cutoff = live > snapshot.timeCutoff ? live : snapshot.timeCutoff;
  // Review HI-03: a snapshot counts the clock when it carries `timeRules`; one that did not (built before a manager
  // started counting) reconciles absences and holidays only, so a later `clock_from` never reopens it.
  const counting = snapshot.timeRules !== undefined;
  const loaded = await loadTimeSnapshot(tx, {
    personIds: [personId],
    period: month.period,
    cutoff,
    clockFrom: counting ? (snapshot.timeFrom ?? first) : null,
    terms: new Map([[personId, person.terms]]),
  });
  const { time: _time, absenceDays: _absences, calendarId: _calendar, ...facts0719 } = person;
  const fresh: HrEnginePerson = { ...facts0719, ...loaded.keys.get(personId) };
  const calendars: HrEngineCalendar[] = (snapshot.calendars ?? []).filter(
    (c) => c.calendarId !== fresh.calendarId,
  );
  const dates = fresh.calendarId ? (loaded.facts.holidays.get(fresh.calendarId) ?? []) : [];
  if (fresh.calendarId && dates.length > 0) calendars.push({ calendarId: fresh.calendarId, dates });
  calendars.sort((a, b) => (a.calendarId < b.calendarId ? -1 : a.calendarId > b.calendarId ? 1 : 0));

  let confirmed: Map<string, number>;
  let current: Map<string, number>;
  try {
    const shared = { ...snapshot, quotes: [], routeIssues: undefined };
    confirmed = personTotals({ ...shared, people: [person] }, personId);
    current = personTotals(
      { ...shared, people: [fresh], timeCutoff: cutoff, calendars: calendars.length ? calendars : undefined },
      personId,
    );
  } catch (err) {
    const code = err instanceof ZodError ? "invalid_facts" : err instanceof RangeError ? err.message : null;
    if (code === null) throw err;
    await core.audit.record(tx, {
      action: "hr.time_reconcile_failed",
      resourceType: "hr_month",
      resourceId: month.id,
      result: "error",
      metadata: { monthId: month.id, personId, code: code.slice(0, 64) },
    });
    return;
  }

  const earlier = await tx
    .select({ routeId: hrLedger.routeId, currency: hrLedger.currency, amountMinor: hrLedger.amountMinor })
    .from(hrLedger)
    .where(
      and(
        eq(hrLedger.correctsMonthId, month.id),
        eq(hrLedger.personId, personId),
        eq(hrLedger.source, "time"),
        eq(hrLedger.stage, "agreed"),
      ),
    );
  const deltas = new Map<string, number>();
  for (const [key, amount] of current) add(deltas, key, amount);
  for (const [key, amount] of confirmed) add(deltas, key, -amount);
  for (const r of earlier) add(deltas, keyOf(r.routeId, r.currency), -r.amountMinor);
  const writes = [...deltas].filter(([, amount]) => amount !== 0).sort(([a], [b]) => (a < b ? -1 : 1));
  if (writes.length === 0) return;

  const fromNow = currentPeriod(timeZone, now);
  const after = nextPeriod(month.period);
  const target = await firstOpenPeriod(tx, fromNow > after ? fromNow : after);
  const reason = `Time correction for ${month.period}`;
  await tx.insert(hrLedger).values(
    writes.map(([key, amount]) => {
      const [routeId, currency] = key.split("|") as [string, string];
      const kind = amount > 0 ? ("adjustment" as const) : ("deduction" as const);
      return {
        organizationId: tenantOf(tx).organizationId,
        monthId: null,
        period: target.period,
        personId,
        routeId: routeId === "" ? null : routeId,
        kind,
        stage: "agreed" as const,
        amountMinor: amount,
        currency,
        breakdown: `${kind === "adjustment" ? "Adjustment" : "Deduction"} for ${target.period}: ${reason}`,
        source: "time" as const,
        correctsMonthId: month.id,
        reason,
        createdBy: null,
        createdByAgentId: null,
      };
    }),
  );
  await core.audit.record(tx, {
    action: "hr.time_reconciled",
    resourceType: "hr_month",
    resourceId: month.id,
    metadata: { monthId: month.id, personId, rows: writes.length },
  });
  if (target.status === "proposed") await rebuildProposedMonths(core, tx, target.period);
}

/**
 * The first period from `start` whose month is absent, draft or proposed; its month row (when any) stays locked for
 * the rest of the transaction, so a Confirm running meanwhile either sees the new row or waits.
 */
async function firstOpenPeriod(tx: Tx, start: string): Promise<{ period: string; status: string | null }> {
  let period = start;
  for (let i = 0; i < OPEN_PERIOD_SEARCH; i += 1) {
    const [month] = await tx
      .select({ status: hrMonths.status })
      .from(hrMonths)
      .where(eq(hrMonths.period, period))
      .limit(1)
      .for("update");
    if (!month || !PAST_PROPOSED.has(month.status)) return { period, status: month?.status ?? null };
    period = nextPeriod(period);
  }
  throw new Error("hr reconcile: no open period within two years");
}

/** How many months one organization's sweep handles per tick (the rest wait for the next quarter hour). */
const TAIL_BATCH = 24;

/** The parts of a stored snapshot the sweep reads (the snapshot is never parsed whole here). */
interface TailSnapshot {
  timeCutoff?: unknown;
  timeRules?: unknown;
  people?: { personId?: unknown; time?: unknown }[];
}

/**
 * Review CR-01 (D-40, PD-18): the days after a confirmed month's time cutoff were counted as worked ("any difference
 * settles next month"); once the month is over (its last day is the organization's yesterday or earlier) they are
 * settled here, without waiting for a correction or an absence to touch the person. For every `confirmed`, `paying` or
 * `closed` month with a `timeCutoff` and no `tail_reconciled_at`: when the clock counted in it (`timeRules`) and the
 * cutoff is before its last day, ONE `hr.time_changed` per person who carried `time` or now has an account (they may
 * have been linked after the build, HI-01), over the days after the cutoff; then `tail_reconciled_at` is set in the same
 * transaction, so the month is swept once. Later changes reach it through their own `hr.time_changed`; the worker is
 * idempotent, so a person queued twice writes once. Called by the quarter-hour time tick, user-less, under the settings
 * row lock. Returns how many months were queued.
 */
export async function queueMonthTails(
  core: Pick<Core, "jobs">,
  tx: Tx,
  timeZone: string,
  now: Date,
): Promise<number> {
  const yesterday = orgYesterday(timeZone, now);
  const months = await tx
    .select({ id: hrMonths.id, period: hrMonths.period, snapshot: hrMonths.snapshot })
    .from(hrMonths)
    .where(
      and(
        inArray(hrMonths.status, ["confirmed", "paying", "closed"]),
        isNull(hrMonths.tailReconciledAt),
        sql`${hrMonths.snapshot} ->> 'timeCutoff' is not null`,
        lte(hrMonths.period, yesterday.slice(0, 7)),
      ),
    )
    .orderBy(asc(hrMonths.period))
    .limit(TAIL_BATCH)
    .for("update");
  const { organizationId } = tenantOf(tx);
  let queued = 0;
  for (const month of months) {
    const { last } = periodBounds(month.period);
    if (last > yesterday) continue;
    const snapshot = (month.snapshot ?? {}) as TailSnapshot;
    const cutoff = typeof snapshot.timeCutoff === "string" ? snapshot.timeCutoff : last;
    const people = Array.isArray(snapshot.people) ? snapshot.people : [];
    const ids = people.map((p) => p.personId).filter((id): id is string => typeof id === "string");
    if (snapshot.timeRules !== undefined && cutoff < last && ids.length > 0) {
      const onClock = new Set(
        people
          .filter((p) => p.time !== undefined)
          .map((p) => p.personId)
          .filter((id): id is string => typeof id === "string"),
      );
      const linked = await tx
        .select({ id: hrPeople.id })
        .from(hrPeople)
        .where(and(inArray(hrPeople.id, ids), isNotNull(hrPeople.userId)));
      for (const r of linked) onClock.add(r.id);
      const from = addDays(cutoff, 1);
      for (const personId of [...onClock].sort()) {
        await core.jobs.sendInTx(tx, "hr.time_changed", { organizationId, personId, from, to: last });
      }
      if (onClock.size > 0) queued++;
    }
    await tx.update(hrMonths).set({ tailReconciledAt: sql`now()` }).where(eq(hrMonths.id, month.id));
  }
  return queued;
}
