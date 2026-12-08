import { createHash, randomUUID } from "node:crypto";
import {
  addDays,
  deriveDay,
  EventTypes,
  HR_DAY_MINUTES_MAX,
  HR_TIME_DEFAULTS,
  type HrClockAction,
  type HrClockStatus,
  type HrClockUpdatedEvent,
  HrCorrectionEventInput,
  type HrCorrectionStep,
  type HrCorrectionVia,
  HrDaySummary,
  type HrTimeCorrection,
  type HrTimeEventFact,
  mayWithdrawCorrection,
  nextClockStatus,
} from "@ocw/contracts";
import { approvalRequests, hrPeople, hrTimeCorrections, hrTimeEvents, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { type Directory, ensureAgentDm, loadDirectory } from "../chat";
import { createPermissionService } from "../organization";
import { liveHrAgentId } from "./access";
import { databaseNow, loadClockDays } from "./clock";
import { readHrSettingsRow } from "./settings";
import { localDateOf, localTimeOf, localTimeToInstant, personZone } from "./time-zone";

/**
 * Phase 07.20 (D-04, D-21, D-42; PD-05, PD-08 … PD-10, PD-20, PD-24; ADR-0055): time corrections. Every change to a
 * clock day is one append-only `hr_time_corrections` row (what the day looked like, the events to add as local wall
 * times, the events to void by id, the required reason, who asked and how) and, once applied, `source = 'correction'`
 * events plus one `void` marker per voided event; nothing is ever updated or deleted. Applying runs under the same
 * per-person advisory lock as a tap (`hr_clock:<personId>`), at the database's clock, and every applied correction
 * queues `hr.time_changed` for its day (the month reconciles it, PD-20), tells the person's devices
 * (`hr.clock_updated`) and audits ids only (PD-24).
 *
 * Who decides (PD-09) is the caller's: the person's panel submit is their confirmation; on a pay-relevant day
 * (`app.hr_needs_manager`: deduct policy or hourly terms) a manager approves as well; a manager's correction applies at
 * once. Each write runs as the caller's transaction: the person through their own row policies and the database guards,
 * a manager under the HR lens, a job user-less.
 */

export type CorrectionRow = typeof hrTimeCorrections.$inferSelect;

/** A person's identity for their clock: id, linked account, name, the zone in force and whether they are still here. */
export interface TimePerson {
  id: string;
  userId: string | null;
  displayName: string;
  zone: string;
  status: "onboarding" | "active" | "left";
  endDate: string | null;
}

/**
 * LO-08: a person who has left, or a day after their end date, gets no correction or time off of their own (409
 * `inactive`); their reads stay, and a manager still corrects or records for them. `lastDate`: the corrected day or
 * the last day asked for.
 */
export function assertOwnWritable(person: Pick<TimePerson, "status" | "endDate">, lastDate: string): void {
  if (person.status === "left" || (person.endDate !== null && lastDate > person.endDate)) {
    throw new HttpError(409, "inactive", "You are no longer active in HR in this workspace");
  }
}

const AddList = z.array(HrCorrectionEventInput).max(8);

/** The person as this transaction may read them (null when RLS hides them or they do not exist). */
export async function loadTimePerson(tx: Tx, personId: string): Promise<TimePerson | null> {
  const [row] = await tx
    .select({
      id: hrPeople.id,
      userId: hrPeople.userId,
      displayName: hrPeople.displayName,
      timeZone: hrPeople.timeZone,
      status: hrPeople.status,
      endDate: hrPeople.endDate,
    })
    .from(hrPeople)
    .where(eq(hrPeople.id, personId))
    .limit(1);
  if (!row) return null;
  const settings = await readHrSettingsRow(tx);
  return {
    id: row.id,
    userId: row.userId,
    displayName: row.displayName,
    zone: personZone(row, { timeZone: settings?.timeZone ?? "UTC" }),
    status: row.status,
    endDate: row.endDate,
  };
}

/** The caller's own HR person (RLS shows a member only theirs), or null. */
export async function ownTimePerson(tx: Tx, userId: string): Promise<TimePerson | null> {
  const [row] = await tx
    .select({ id: hrPeople.id })
    .from(hrPeople)
    .where(eq(hrPeople.userId, userId))
    .limit(1);
  return row ? loadTimePerson(tx, row.id) : null;
}

/** PD-05: the per-person lock taps and corrections share. */
export async function lockPersonClock(tx: Tx, personId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`hr_clock:${personId}`}, 0))`);
}

/** D-42, PD-09: whether a self-correction of this day needs a manager (the database's rule, the API's authority). */
export async function hrNeedsManager(tx: Tx, personId: string, date: string): Promise<boolean> {
  const res = await tx.execute(sql`select app.hr_needs_manager(${personId}::uuid, ${date}::date) as needs`);
  return (res.rows[0] as { needs: boolean } | undefined)?.needs === true;
}

/**
 * ME-07: the zone a person-local day was recorded in (its earliest event's `time_zone`), so a later change of the
 * person's or the organization's zone never reinterprets it; a day with nothing recorded is the person's zone now.
 */
export async function dayZone(
  tx: Tx,
  person: Pick<TimePerson, "id" | "zone">,
  date: string,
): Promise<string> {
  const [row] = await tx
    .select({ timeZone: hrTimeEvents.timeZone })
    .from(hrTimeEvents)
    .where(
      and(
        eq(hrTimeEvents.personId, person.id),
        eq(hrTimeEvents.localDate, date),
        isNotNull(hrTimeEvents.timeZone),
      ),
    )
    .orderBy(hrTimeEvents.at, hrTimeEvents.id)
    .limit(1);
  return row?.timeZone ?? person.zone;
}

/** The raw facts of one person-local day (every event of that `local_date`, void markers included). */
export async function loadDayFacts(tx: Tx, personId: string, date: string): Promise<HrTimeEventFact[]> {
  return (await loadClockDays(tx, personId, date, date)).get(date) ?? [];
}

const DAY_MINUTES_MAX = 2880;

/**
 * A day as the card, the History row and the day sheet show it: the live taps (never a void marker or a voided
 * event) at local wall times, the state and the derived totals. `now` counts an open session to now (today's view);
 * without it an open day counts to its last event.
 */
export function daySummary(
  facts: readonly HrTimeEventFact[],
  date: string,
  zone: string,
  now?: string,
): HrDaySummary {
  const voided = new Set<string>();
  for (const f of facts) if (f.kind === "void" && f.voids) voided.add(f.voids);
  const live = facts
    .filter((f) => f.kind !== "void" && !voided.has(f.id))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const d = deriveDay(facts, now === undefined ? {} : { now });
  const state = live.length === 0 ? "empty" : d.invalid ? "invalid" : d.status !== "off" ? "open" : "closed";
  return {
    state,
    firstIn: d.firstIn ? localTimeOf(d.firstIn, zone) : null,
    lastOut: d.lastOut ? localTimeOf(d.lastOut, zone) : null,
    workedMinutes: Math.min(DAY_MINUTES_MAX, Math.floor(d.workedSeconds / 60)),
    breakMinutes: Math.min(DAY_MINUTES_MAX, Math.floor(d.breakSeconds / 60)),
    events: live.slice(0, 40).map((f) => ({
      id: f.id,
      kind: f.kind as HrClockAction,
      time: localTimeOf(f.at, zone),
      nextDay: localDateOf(f.at, zone) > date,
      ...(f.kind === "break_start" && f.breakType ? { breakType: f.breakType } : {}),
    })),
  };
}

/** A stable uuid from a seed (the History's added events need an id; it never names a stored row). */
function derivedId(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  const variant = ((Number.parseInt(h[16] ?? "0", 16) & 3) | 8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** PD-10: the instant of a typed local time on the corrected day (`nextDay` = the day after). */
function instantOf(date: string, e: { time: string; nextDay: boolean }, zone: string): string {
  return localTimeToInstant(e.nextDay ? addDays(date, 1) : date, e.time, zone);
}

/**
 * The day after a correction, from its stored `before` (local times) and its change. Used for the History row and the
 * card; minute resolution, like the times a person types.
 */
export function afterOf(
  before: HrDaySummary,
  change: { add: readonly HrCorrectionEventInput[]; voidIds: readonly string[] },
  date: string,
  zone: string,
  seed: string,
): HrDaySummary {
  const facts: HrTimeEventFact[] = [];
  for (const e of before.events) {
    if (change.voidIds.includes(e.id)) continue;
    facts.push({
      id: e.id,
      kind: e.kind,
      at: instantOf(date, e, zone),
      breakType: e.breakType ?? null,
      voids: null,
    });
  }
  change.add.forEach((a, i) => {
    facts.push({
      id: derivedId(`${seed}:${i}`),
      kind: a.kind,
      at: instantOf(date, { time: a.time, nextDay: a.nextDay ?? false }, zone),
      breakType: a.breakType ?? null,
      voids: null,
    });
  });
  return daySummary(facts, date, zone);
}

/** A correction's change checked against the day as it is now (see `buildChange`). */
export interface BuiltChange {
  before: HrDaySummary;
  /** The normalized inputs to store (`nextDay` explicit, a break start's type filled in). */
  add: HrCorrectionEventInput[];
  voidIds: string[];
  /** The events to append, at their instants. */
  adds: Array<{ kind: HrClockAction; at: string; breakType: string | null }>;
  /** ME-07: the zone the day was recorded in, the typed times were read in and the new facts keep. */
  zone: string;
}

/**
 * PD-10: converts each added local time in the zone the day was recorded in (`dayZone`, ME-07; a day with nothing
 * recorded: the person's zone) (`localTimeToInstant`: a DST gap moves one hour later,
 * an overlap takes the first) and refuses a future instant (`future_time`); refuses a void of an event that is not a
 * live tap of that day (`not_on_day`); derives the day after the change and refuses one out of order
 * (`correction_invalid`). `breakTypes` (null at apply: the stored type stands) checks a break start's type.
 */
export async function buildChange(
  tx: Tx,
  person: TimePerson,
  body: { date: string; add: readonly HrCorrectionEventInput[]; voidIds: readonly string[] },
  now: Date,
  breakTypes: readonly string[] | null,
): Promise<BuiltChange> {
  const facts = await loadDayFacts(tx, person.id, body.date);
  const zone = await dayZone(tx, person, body.date);
  const add: HrCorrectionEventInput[] = [];
  const adds: BuiltChange["adds"] = [];
  for (const raw of body.add) {
    const nextDay = raw.nextDay ?? false;
    let breakType: string | null = null;
    if (raw.kind === "break_start") {
      breakType = raw.breakType ?? breakTypes?.[0] ?? null;
      if (breakType === null || (breakTypes !== null && !breakTypes.includes(breakType))) {
        throw new HttpError(400, "unknown_break_type", "Choose one of your organization's break types");
      }
    }
    const at = instantOf(body.date, { time: raw.time, nextDay }, zone);
    if (Date.parse(at) > now.getTime()) {
      throw new HttpError(400, "future_time", "A correction cannot add a time that has not happened yet");
    }
    add.push({ kind: raw.kind, time: raw.time, nextDay, ...(breakType ? { breakType } : {}) });
    adds.push({ kind: raw.kind, at, breakType });
  }
  const voided = new Set<string>();
  for (const f of facts) if (f.kind === "void" && f.voids) voided.add(f.voids);
  const liveIds = new Set(facts.filter((f) => f.kind !== "void" && !voided.has(f.id)).map((f) => f.id));
  const voidIds = body.voidIds.map((id) => id.toLowerCase());
  if (voidIds.some((id) => !liveIds.has(id))) {
    throw new HttpError(400, "not_on_day", "Only an event of that day can be replaced or removed");
  }
  const after: HrTimeEventFact[] = [
    ...facts,
    ...adds.map((a) => ({ id: randomUUID(), kind: a.kind, at: a.at, breakType: a.breakType, voids: null })),
    ...voidIds.map((id) => ({
      id: randomUUID(),
      kind: "void" as const,
      at: now.toISOString(),
      breakType: null,
      voids: id,
    })),
  ];
  const derivedAfter = deriveDay(after);
  if (derivedAfter.invalid) {
    throw new HttpError(400, "correction_invalid", "That change would leave the day out of order");
  }
  // LO-01: a day holds at most 48 h of work or breaks (two calendar days; more only across a DST fall-back), the most
  // a month's facts accept. Refused here, where it is typed, never failing everyone's month build later.
  const cap = HR_DAY_MINUTES_MAX * 60;
  if (derivedAfter.workedSeconds > cap || derivedAfter.breakSeconds > cap) {
    throw new HttpError(400, "correction_too_long", "A day cannot hold more than 48 hours");
  }
  // ME-03: a day's sessions never overlap the day before's or the day after's (the same hour counted twice).
  const neighbours = await loadClockDays(tx, person.id, addDays(body.date, -1), addDays(body.date, 1));
  const theirs = [addDays(body.date, -1), addDays(body.date, 1)].flatMap((d) =>
    sessionSpans(neighbours.get(d) ?? []),
  );
  if (sessionSpans(after).some(([s1, e1]) => theirs.some(([s2, e2]) => s1 < e2 && s2 < e1))) {
    throw new HttpError(
      400,
      "correction_overlap",
      "That change would overlap the time of the day before or after",
    );
  }
  return { before: daySummary(facts, body.date, zone), add, voidIds, adds, zone };
}

/**
 * ME-03: each session of a day as `[start, end]` epoch milliseconds, walked like `deriveDay` (voided events dropped,
 * events the state does not allow ignored): a clock-in to its clock-out, a session still open to its last event.
 */
export function sessionSpans(facts: readonly HrTimeEventFact[]): Array<[number, number]> {
  const voided = new Set<string>();
  for (const f of facts) if (f.kind === "void" && f.voids) voided.add(f.voids);
  const live = facts
    .filter((f) => f.kind !== "void" && !voided.has(f.id))
    .map((f) => ({ kind: f.kind as HrClockAction, t: Date.parse(f.at), id: f.id }))
    .filter((f) => !Number.isNaN(f.t))
    .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const spans: Array<[number, number]> = [];
  let status: HrClockStatus = "off";
  let start = 0;
  let last = 0;
  for (const e of live) {
    const next = nextClockStatus(status, e.kind);
    if (next === null) continue;
    if (e.kind === "clock_in") start = e.t;
    if (next === "off") spans.push([start, e.t]);
    status = next;
    last = e.t;
  }
  if (status !== "off") spans.push([start, last]);
  return spans;
}

/**
 * Inserts a pending correction (D-21) with the day as it was and the change, at `step`, and audits
 * `hr.correction_requested` with ids and the way it came only.
 */
export async function createCorrection(
  core: Pick<Core, "audit">,
  tx: Tx,
  p: {
    person: TimePerson;
    date: string;
    built: BuiltChange;
    reason: string;
    via: HrCorrectionVia;
    step: HrCorrectionStep;
    tainted: boolean;
    requestedByUserId: string | null;
    requestedByAgentId: string | null;
  },
): Promise<CorrectionRow> {
  const [row] = await tx
    .insert(hrTimeCorrections)
    .values({
      organizationId: tenantOf(tx).organizationId,
      personId: p.person.id,
      localDate: p.date,
      before: p.built.before,
      add: p.built.add,
      voidIds: p.built.voidIds,
      reason: p.reason,
      requestedByUserId: p.requestedByUserId,
      requestedByAgentId: p.requestedByAgentId,
      via: p.via,
      tainted: p.tainted,
      status: "pending",
      step: p.step,
    })
    .returning();
  if (!row) throw new Error("hr correction insert returned no row");
  await core.audit.record(tx, {
    action: "hr.correction_requested",
    resourceType: "hr_time_correction",
    resourceId: row.id,
    ...(p.requestedByAgentId ? { agentId: p.requestedByAgentId } : {}),
    metadata: { correctionId: row.id, personId: p.person.id, via: p.via },
  });
  return row;
}

/** One correction as this transaction may read it (RLS: the person their own, the lens and user-less all). */
export async function loadCorrection(tx: Tx, id: string): Promise<CorrectionRow | null> {
  const [row] = await tx.select().from(hrTimeCorrections).where(eq(hrTimeCorrections.id, id)).limit(1);
  return row ?? null;
}

/** The stored change of a correction. */
export function changeOf(row: CorrectionRow): { add: HrCorrectionEventInput[]; voidIds: string[] } {
  return { add: AddList.parse(row.add), voidIds: [...row.voidIds] };
}

/** The stored day before the change (PD-08: frozen with the row). */
export function beforeOf(row: CorrectionRow): HrDaySummary {
  return HrDaySummary.parse(row.before);
}

/**
 * PD-08: applies a pending correction under the per-person lock, re-checked against the day as it is now: appends the
 * added events (`source = 'correction'`, the correction's day) and one `void` marker per voided event at the database's
 * clock, marks the correction applied by `decider`, queues `hr.time_changed` for that day (PD-20), appends
 * `hr.clock_updated` on the person's `user:` stream and audits `hr.time_corrected { correctionId, personId, via }`.
 * 409 `correction_closed` when it is no longer pending; a refusal of `buildChange` when the day moved under it.
 */
export async function applyCorrection(
  core: Pick<Core, "audit" | "jobs" | "realtime">,
  tx: Tx,
  correctionId: string,
  decider: { userId: string | null },
): Promise<CorrectionRow> {
  const first = await loadCorrection(tx, correctionId);
  if (!first) throw notFound("Correction not found", "correction_not_found");
  await lockPersonClock(tx, first.personId);
  const c = await loadCorrection(tx, correctionId);
  if (c?.status !== "pending") throw conflict("This correction was already decided", "correction_closed");
  const person = await loadTimePerson(tx, c.personId);
  if (!person) throw notFound("Person not found", "person_not_found");
  const now = await databaseNow(tx);
  const built = await buildChange(tx, person, { date: c.localDate, ...changeOf(c) }, now, null);
  const { organizationId } = tenantOf(tx);
  const base = {
    organizationId,
    personId: c.personId,
    localDate: c.localDate,
    source: "correction" as const,
    correctionId: c.id,
    timeZone: built.zone,
    createdBy: decider.userId,
  };
  const facts = [
    ...built.adds.map((a) => ({ ...base, kind: a.kind, at: a.at, breakType: a.breakType })),
    ...built.voidIds.map((id) => ({ ...base, kind: "void" as const, at: now.toISOString(), voids: id })),
  ];
  if (facts.length > 0) await tx.insert(hrTimeEvents).values(facts);
  const own = decider.userId !== null && decider.userId === person.userId;
  const [applied] = await tx
    .update(hrTimeCorrections)
    .set({
      status: "applied",
      step: null,
      decidedByUserId: decider.userId,
      decidedAt: sql`now()`,
      ...(own && c.personConfirmedAt === null ? { personConfirmedAt: sql`now()` } : {}),
    })
    .where(eq(hrTimeCorrections.id, c.id))
    .returning();
  if (!applied) throw new Error("hr correction update returned no row");
  await core.jobs.sendInTx(tx, "hr.time_changed", {
    organizationId,
    personId: c.personId,
    from: c.localDate,
    to: c.localDate,
  });
  if (person.userId) {
    const event: HrClockUpdatedEvent = { personId: c.personId };
    await core.realtime.appendEvent(tx, `user:${person.userId}`, EventTypes.hrClockUpdated, event);
  }
  await core.audit.record(tx, {
    action: "hr.time_corrected",
    resourceType: "hr_time_correction",
    resourceId: c.id,
    metadata: { correctionId: c.id, personId: c.personId, via: c.via },
  });
  return applied;
}

/** The API view of a correction row (labels from the directory by stable id; the after-day derived). */
export async function toCorrection(
  tx: Tx,
  row: CorrectionRow,
  zone: string,
  directory?: Directory,
): Promise<HrTimeCorrection> {
  const dir = directory ?? (await loadDirectory(tx));
  const before = HrDaySummary.parse(row.before);
  const change = changeOf(row);
  const userLabel = (id: string | null) => (id ? dir.users.get(id)?.displayName : undefined);
  const requester =
    userLabel(row.requestedByUserId) ??
    (row.requestedByAgentId ? dir.agents.get(row.requestedByAgentId)?.displayName : undefined) ??
    "HR";
  return {
    id: row.id,
    personId: row.personId,
    date: row.localDate,
    before,
    after: afterOf(before, change, row.localDate, zone, row.id),
    change,
    reason: row.reason,
    via: row.via,
    tainted: row.tainted,
    status: row.status,
    step: row.step,
    requestedBy: {
      userId: row.requestedByUserId,
      agentId: row.requestedByAgentId,
      label: requester.slice(0, 120),
    },
    decidedBy: row.decidedByUserId
      ? { userId: row.decidedByUserId, label: (userLabel(row.decidedByUserId) ?? "HR").slice(0, 120) }
      : null,
    decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : null,
    approvalId: row.approvalRequestId,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

/** The approval kind of a correction someone confirms on a card (PD-09); registered in `correction-kind.ts`. */
export const HR_TIME_CORRECT_KIND = "hr.time_correct";

/** PD-21: one proactive time post for a correction (the worker re-reads everything inside the tenant). */
export async function queueTimeNotify(
  core: Pick<Core, "jobs">,
  tx: Tx,
  step: "correction_review" | "time_corrected",
  correctionId: string,
): Promise<void> {
  await core.jobs.sendInTx(tx, "hr.time_notify", {
    organizationId: tenantOf(tx).organizationId,
    step,
    questionId: null,
    correctionId,
    absenceId: null,
  });
}

/** PD-24: the person confirmed their correction (ids and the way it came only). */
export async function recordConfirmed(core: Pick<Core, "audit">, tx: Tx, row: CorrectionRow): Promise<void> {
  await core.audit.record(tx, {
    action: "hr.correction_confirmed",
    resourceType: "hr_time_correction",
    resourceId: row.id,
    metadata: { correctionId: row.id, personId: row.personId, via: row.via },
  });
}

/**
 * `POST /hr/time/corrections` for the caller's own day (D-21, PD-09): the submit is the person's confirmation. Under
 * the per-person lock the change is checked, the row inserted at the person's step and, on a day that needs no manager,
 * applied by the person in the same transaction. On a pay-relevant day it moves to the manager's step and waits.
 */
export async function correctOwnDay(
  core: Pick<Core, "audit" | "jobs" | "realtime">,
  tx: Tx,
  person: TimePerson,
  userId: string,
  body: { date: string; add: readonly HrCorrectionEventInput[]; voidIds: readonly string[]; reason: string },
): Promise<CorrectionRow> {
  assertOwnWritable(person, body.date);
  await lockPersonClock(tx, person.id);
  const settings = await readHrSettingsRow(tx);
  const built = await buildChange(
    tx,
    person,
    body,
    await databaseNow(tx),
    breakTypesOf(settings?.breakTypes),
  );
  const row = await createCorrection(core, tx, {
    person,
    date: body.date,
    built,
    reason: body.reason,
    via: "panel",
    step: "person",
    tainted: false,
    requestedByUserId: userId,
    requestedByAgentId: null,
  });
  if (await hrNeedsManager(tx, person.id, body.date)) return confirmForManager(core, tx, row);
  return applyCorrection(core, tx, row.id, { userId });
}

/**
 * PD-09: the person confirmed a correction of a pay-relevant day: it moves to the manager's step with
 * `person_confirmed_at` (the database allows it only on such a day), is audited `hr.correction_confirmed` and
 * `hr.time_notify correction_review` is queued to put it in front of the managers. `audited`: the caller already
 * recorded the confirmation.
 */
export async function confirmForManager(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  row: CorrectionRow,
  opts: { audited?: boolean } = {},
): Promise<CorrectionRow> {
  const [moved] = await tx
    .update(hrTimeCorrections)
    .set({ step: "manager", personConfirmedAt: sql`now()` })
    .where(eq(hrTimeCorrections.id, row.id))
    .returning();
  if (!moved) throw new Error("hr correction update returned no row");
  if (!opts.audited) await recordConfirmed(core, tx, row);
  await queueTimeNotify(core, tx, "correction_review", row.id);
  return moved;
}

/**
 * D-21, PD-09: a manager's correction of anyone's day (the caller holds the HR lens): inserted at the manager's step
 * and applied at once, decided by the manager; the person (when they have an account, and it is not the manager) is
 * told in their DM with the HR agent (`time_corrected`).
 */
export async function correctAsManager(
  core: Pick<Core, "audit" | "jobs" | "realtime">,
  tx: Tx,
  managerUserId: string,
  personId: string,
  body: { date: string; add: readonly HrCorrectionEventInput[]; voidIds: readonly string[]; reason: string },
): Promise<{ row: CorrectionRow; person: TimePerson }> {
  const person = await loadTimePerson(tx, personId);
  if (!person) throw notFound("Person not found", "person_not_found");
  // A manager's own day goes through My time like anyone's (D-42: pay-relevant days need another manager), whatever
  // form the id arrived in.
  if (person.userId !== null && person.userId === managerUserId) {
    throw new HttpError(403, "own_correction", "Correct your own day from My time");
  }
  await lockPersonClock(tx, person.id);
  const settings = await readHrSettingsRow(tx);
  const built = await buildChange(
    tx,
    person,
    body,
    await databaseNow(tx),
    breakTypesOf(settings?.breakTypes),
  );
  const created = await createCorrection(core, tx, {
    person,
    date: body.date,
    built,
    reason: body.reason,
    via: "panel",
    step: "manager",
    tainted: false,
    requestedByUserId: managerUserId,
    requestedByAgentId: null,
  });
  const row = await applyCorrection(core, tx, created.id, { userId: managerUserId });
  if (person.userId && person.userId !== managerUserId) {
    await queueTimeNotify(core, tx, "time_corrected", row.id);
  }
  return { row, person };
}

/** The pending `hr.time_correct` requests of a correction (any step). */
async function pendingRequestsOf(tx: Tx, correctionId: string): Promise<string[]> {
  const reqs = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, HR_TIME_CORRECT_KIND),
        eq(approvalRequests.resourceId, correctionId),
        eq(approvalRequests.status, "pending"),
      ),
    );
  return reqs.map((r) => r.id);
}

/**
 * `POST /hr/time/corrections/:id/cancel` (PD-08): the person withdraws their own pending correction (at either step).
 * 404 unless it is of their day (RLS and the person check), 403 `not_your_request` when someone else asked for it (a
 * manager's correction of their day, `mayWithdrawCorrection`), 409 `correction_closed` once decided. Audited
 * `hr.correction_cancelled`; every pending request of it closes as gone (`correction_closed`).
 */
export async function cancelCorrection(
  core: Pick<Core, "audit">,
  approvals: Pick<ApprovalService, "closeGone">,
  tx: Tx,
  userId: string,
  correctionId: string,
): Promise<{ row: CorrectionRow; person: TimePerson }> {
  const person = await ownTimePerson(tx, userId);
  const first = await loadCorrection(tx, correctionId);
  if (!person || first?.personId !== person.id)
    throw notFound("Correction not found", "correction_not_found");
  await lockPersonClock(tx, person.id);
  const c = await loadCorrection(tx, correctionId);
  if (c?.status !== "pending") throw conflict("This correction was already decided", "correction_closed");
  // ME-01: a manager's correction of this day is the manager's to withdraw, never the person's.
  if (!mayWithdrawCorrection(c.requestedByUserId, userId)) {
    throw new HttpError(403, "not_your_request", "Only the person who asked can withdraw this");
  }
  const [cancelled] = await tx
    .update(hrTimeCorrections)
    .set({ status: "cancelled", step: null, decidedByUserId: userId, decidedAt: sql`now()` })
    .where(and(eq(hrTimeCorrections.id, c.id), eq(hrTimeCorrections.status, "pending")))
    .returning();
  if (!cancelled) throw conflict("This correction was already decided", "correction_closed");
  await core.audit.record(tx, {
    action: "hr.correction_cancelled",
    resourceType: "hr_time_correction",
    resourceId: c.id,
    metadata: { correctionId: c.id, personId: c.personId },
  });
  const open = await pendingRequestsOf(tx, c.id);
  if (open.length > 0) await approvals.closeGone(tx, { ids: open });
  return { row: cancelled, person };
}

/** What the HR agent (14) or the unclosed-day job (12) proposes. */
export interface CorrectionRequestInput {
  personId: string;
  date: string;
  change: { add: readonly HrCorrectionEventInput[]; voidIds: readonly string[] };
  reason: string;
  via: "agent" | "job";
  /** `person`: the person confirms on the card; `manager`: the asking manager confirms (their correction of someone). */
  step: HrCorrectionStep;
  requestedByAgentId: string | null;
  /** The person (their own proposal) or the manager who asked; null for the job. */
  requestedByUserId: string | null;
  tainted: boolean;
  /** The agent turn's event, when an agent asked. */
  eventId?: string | null;
  /**
   * Where the card goes: the decider's 1:1 DM with the HR agent unless `conversationId` names the turn's own
   * conversation; null = the request without a card (decided in the inbox or the panel).
   */
  card: { conversationId?: string; inReplyToMessageId?: string } | null;
}

/**
 * D-21, D-26, PD-09, CR-04: the entry point of a correction someone else proposes. The change is checked like a panel
 * correction (PD-10), the row inserted pending at `step`, and an `hr.time_correct` request opened for its decider: the
 * person (`requestedForUserId` = their account) or the asking manager. The card shows Person · Day · before → after
 * per event · Reason · Requested by, with the taint warning when the proposal followed outside content. The person's
 * Confirm applies it, or moves it to a manager on a pay-relevant day (`correction-kind.ts`).
 */
export async function openCorrectionRequest(
  core: Core,
  approvals: Pick<ApprovalService, "request">,
  tx: Tx,
  input: CorrectionRequestInput,
): Promise<{ correctionId: string; approvalId: string; cardMessageId: string | null }> {
  const person = await loadTimePerson(tx, input.personId);
  if (!person) throw notFound("Person not found", "person_not_found");
  // A manager-step correction of the manager's own day would be self-approval (D-42, security review): their own day
  // only takes the person step, whatever form the id arrived in.
  if (input.step === "manager" && person.userId !== null && person.userId === input.requestedByUserId) {
    throw new HttpError(403, "own_correction", "Correct your own day from My time");
  }
  // LO-08: the person's own step (the agent's or the daily check's proposal) only while they are still here.
  if (input.step === "person") assertOwnWritable(person, input.date);
  const decider = input.step === "person" ? person.userId : input.requestedByUserId;
  if (!decider)
    throw new HttpError(409, "no_account", "Only a person with a workspace account confirms this");
  await lockPersonClock(tx, person.id);
  const settings = await readHrSettingsRow(tx);
  const built = await buildChange(
    tx,
    person,
    { date: input.date, add: input.change.add, voidIds: input.change.voidIds },
    await databaseNow(tx),
    breakTypesOf(settings?.breakTypes),
  );
  const row = await createCorrection(core, tx, {
    person,
    date: input.date,
    built,
    reason: input.reason,
    via: input.via,
    step: input.step,
    tainted: input.tainted,
    requestedByUserId: input.requestedByUserId,
    requestedByAgentId: input.requestedByAgentId,
  });
  const agentId = input.requestedByAgentId ?? (await liveHrAgentId(tx, settings?.agentId ?? null));
  let card:
    | { agentId: string; conversationId: string; threadRootMessageId: null; inReplyToMessageId?: string }
    | undefined;
  if (input.card !== null && agentId) {
    const conversationId =
      input.card.conversationId ??
      (
        await ensureAgentDm(
          tx,
          { audit: core.audit, realtime: core.realtime, perms: createPermissionService(core) },
          { agentId, userId: decider },
        )
      ).conversationId;
    card = {
      agentId,
      conversationId,
      threadRootMessageId: null,
      ...(input.card.inReplyToMessageId ? { inReplyToMessageId: input.card.inReplyToMessageId } : {}),
    };
  }
  const req = await approvals.request(tx, {
    kind: HR_TIME_CORRECT_KIND,
    resourceId: row.id,
    requestedByAgentId: input.requestedByAgentId,
    requestedForUserId: decider,
    eventId: input.eventId ?? null,
    ...(card ? { card } : {}),
  });
  await tx
    .update(hrTimeCorrections)
    .set({ approvalRequestId: req.id })
    .where(eq(hrTimeCorrections.id, row.id));
  return { correctionId: row.id, approvalId: req.id, cardMessageId: req.cardMessageId };
}

/** The organization's break types (PD-30), or the defaults. */
export function breakTypesOf(value: unknown): string[] {
  if (Array.isArray(value)) {
    const labels = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 6);
    if (labels.length > 0) return labels;
  }
  return [...HR_TIME_DEFAULTS.breakTypes];
}

/**
 * Whether a caller-supplied person id names the caller's own record. Ids arrive as strings from routes and the agent;
 * a uuid in another case is the same record, so the comparison never depends on its form (security review).
 */
export function isOwnPersonId(personId: string, own: { id: string } | null): boolean {
  return own !== null && personId.toLowerCase() === own.id.toLowerCase();
}
