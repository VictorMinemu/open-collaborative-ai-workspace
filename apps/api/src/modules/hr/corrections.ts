import { createHash, randomUUID } from "node:crypto";
import {
  addDays,
  deriveDay,
  EventTypes,
  HR_TIME_DEFAULTS,
  type HrClockAction,
  type HrClockUpdatedEvent,
  HrCorrectionEventInput,
  type HrCorrectionStep,
  type HrCorrectionVia,
  HrDaySummary,
  type HrTimeCorrection,
  type HrTimeEventFact,
} from "@ocw/contracts";
import { hrPeople, hrTimeCorrections, hrTimeEvents, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { type Directory, loadDirectory } from "../chat";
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

/** A person's identity for their clock: id, linked account, name and the zone in force. */
export interface TimePerson {
  id: string;
  userId: string | null;
  displayName: string;
  zone: string;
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
    facts.push({ id: e.id, kind: e.kind, at: instantOf(date, e, zone), breakType: null, voids: null });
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
}

/**
 * PD-10: converts each added local time in the person's zone (`localTimeToInstant`: a DST gap moves one hour later,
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
    const at = instantOf(body.date, { time: raw.time, nextDay }, person.zone);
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
  if (deriveDay(after).invalid) {
    throw new HttpError(400, "correction_invalid", "That change would leave the day out of order");
  }
  return { before: daySummary(facts, body.date, person.zone), add, voidIds, adds };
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

/**
 * `POST /hr/time/corrections` for the caller's own day (D-21, PD-09): the submit is the person's confirmation. Under
 * the per-person lock the change is checked, the row inserted at the person's step and, on a day that needs no manager,
 * applied by the person in the same transaction. On a pay-relevant day it moves to the manager's step
 * (`person_confirmed_at`, audited `hr.correction_confirmed`) and waits.
 */
export async function correctOwnDay(
  core: Pick<Core, "audit" | "jobs" | "realtime">,
  tx: Tx,
  person: TimePerson,
  userId: string,
  body: { date: string; add: readonly HrCorrectionEventInput[]; voidIds: readonly string[]; reason: string },
): Promise<CorrectionRow> {
  await lockPersonClock(tx, person.id);
  const settings = await readHrSettingsRow(tx);
  const breakTypes = breakTypesOf(settings?.breakTypes);
  const built = await buildChange(tx, person, body, await databaseNow(tx), breakTypes);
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
 * `person_confirmed_at`, audited `hr.correction_confirmed`.
 */
export async function confirmForManager(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  row: CorrectionRow,
): Promise<CorrectionRow> {
  const [moved] = await tx
    .update(hrTimeCorrections)
    .set({ step: "manager", personConfirmedAt: sql`now()` })
    .where(eq(hrTimeCorrections.id, row.id))
    .returning();
  if (!moved) throw new Error("hr correction update returned no row");
  await core.audit.record(tx, {
    action: "hr.correction_confirmed",
    resourceType: "hr_time_correction",
    resourceId: row.id,
    metadata: { correctionId: row.id, personId: row.personId, via: row.via },
  });
  return moved;
}

/** The organization's break types (PD-30), or the defaults. */
export function breakTypesOf(value: unknown): string[] {
  if (Array.isArray(value)) {
    const labels = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 6);
    if (labels.length > 0) return labels;
  }
  return [...HR_TIME_DEFAULTS.breakTypes];
}
