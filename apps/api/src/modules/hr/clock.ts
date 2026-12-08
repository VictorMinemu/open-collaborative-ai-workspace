import {
  addDays,
  deriveDay,
  EventTypes,
  HR_OPEN_SESSION_MAX_HOURS,
  HR_TIME_DEFAULTS,
  type HrClockRequest,
  type HrClockUnavailableReason,
  type HrClockUpdatedEvent,
  type HrClockView,
  type HrDayDerived,
  type HrTimeEventFact,
  nextClockStatus,
} from "@ocw/contracts";
import { hrPeople, hrSettings, hrTimeEvents, type Tx, tenantOf } from "@ocw/db";
import { and, between, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { localDateOf, personZone } from "./time-zone";

/**
 * Phase 07.20 (D-01, D-20, D-22, D-34; PD-03 … PD-07; ADR-0055): the clock. A person taps; the server records ONE
 * append-only event at its own instant (`at = now()` of the database; the client's time is metadata only), serialized
 * per person, idempotent by the tap's client key, and derives the state and the day's totals from the events. The
 * person is always the caller's own record (resolved from the session's user, never from the body), read as the caller
 * so RLS shows nothing else. Each tap is announced on the person's own `user:` stream with ids only, so their other
 * devices refetch; the audit row carries the person id and the kind only (PD-24).
 */

/** How many local days back the clock reads: an open session is never older than this and still worth flagging. */
const LOOKBACK_DAYS = 8;
const OPEN_MAX_MS = HR_OPEN_SESSION_MAX_HOURS * 3_600_000;

/** The caller's own clock: their person, the zone in force and the organization's break types. */
export interface ClockOwner {
  ok: true;
  personId: string;
  userId: string;
  zone: string;
  breakTypes: string[];
}

export type OwnClock = ClockOwner | { ok: false; reason: HrClockUnavailableReason };

function breakTypesOf(value: unknown): string[] {
  if (Array.isArray(value)) {
    const labels = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 6);
    if (labels.length > 0) return labels;
  }
  return [...HR_TIME_DEFAULTS.breakTypes];
}

/**
 * D-01: the clock of `userId` (the transaction's own user). HR not set up (no settings row, or no HR agent) is
 * `not_set_up`; no HR record linked to the account is `no_record`; a person who is not active, or whose end date has
 * passed in their zone, is `inactive`.
 */
export async function ownClockPerson(tx: Tx, userId: string, now: Date): Promise<OwnClock> {
  const [settings] = await tx
    .select({ agentId: hrSettings.agentId, timeZone: hrSettings.timeZone, breakTypes: hrSettings.breakTypes })
    .from(hrSettings)
    .limit(1);
  if (!settings || settings.agentId === null) return { ok: false, reason: "not_set_up" };
  const [person] = await tx
    .select({
      id: hrPeople.id,
      status: hrPeople.status,
      endDate: hrPeople.endDate,
      timeZone: hrPeople.timeZone,
    })
    .from(hrPeople)
    .where(eq(hrPeople.userId, userId))
    .limit(1);
  if (!person) return { ok: false, reason: "no_record" };
  const zone = personZone(person, settings);
  if (person.status !== "active" || (person.endDate !== null && person.endDate < localDateOf(now, zone))) {
    return { ok: false, reason: "inactive" };
  }
  return { ok: true, personId: person.id, userId, zone, breakTypes: breakTypesOf(settings.breakTypes) };
}

/** A person's events of the local days `from … to`, grouped by local day (dates ascending). */
export async function loadClockDays(
  tx: Tx,
  personId: string,
  from: string,
  to: string,
): Promise<Map<string, HrTimeEventFact[]>> {
  const rows = await tx
    .select({
      id: hrTimeEvents.id,
      kind: hrTimeEvents.kind,
      at: hrTimeEvents.at,
      localDate: hrTimeEvents.localDate,
      breakType: hrTimeEvents.breakType,
      voids: hrTimeEvents.voids,
    })
    .from(hrTimeEvents)
    .where(and(eq(hrTimeEvents.personId, personId), between(hrTimeEvents.localDate, from, to)))
    .orderBy(hrTimeEvents.localDate, hrTimeEvents.at, hrTimeEvents.id);
  const days = new Map<string, HrTimeEventFact[]>();
  for (const r of rows) {
    const list = days.get(r.localDate) ?? [];
    list.push({
      id: r.id,
      kind: r.kind,
      at: new Date(r.at).toISOString(),
      breakType: r.breakType,
      voids: r.voids,
    });
    days.set(r.localDate, list);
  }
  return days;
}

interface ClockState {
  view: Extract<HrClockView, { available: true }>;
  /** The local day a tap other than clock_in belongs to: the open session's (PD-03). */
  sessionDate: string | null;
}

/**
 * PD-04: the derived clock at `now`. Every day of the last `LOOKBACK_DAYS` is derived; the current session is the open
 * one of today, or of an earlier day when it is under 16 h old and not before the person's yesterday (a 22:00 → 06:00
 * shift stays working). Any other open day is unclosed: the clock reads `off` with the newest such day in `unclosed`,
 * so the person clocks in today and fixes that day apart. Today's own open session is never forced off (a second
 * clock_in on the same day would be ignored by `deriveDay`); the person clocks out and corrects the time instead.
 */
async function clockState(tx: Tx, owner: ClockOwner, now: Date): Promise<ClockState> {
  const today = localDateOf(now, owner.zone);
  const yesterday = addDays(today, -1);
  const nowIso = now.toISOString();
  const events = await loadClockDays(tx, owner.personId, addDays(today, -LOOKBACK_DAYS), addDays(today, 1));
  const derived = new Map<string, HrDayDerived>();
  for (const [date, list] of events) derived.set(date, deriveDay(list, { now: nowIso }));

  let current: { date: string; day: HrDayDerived } | null = null;
  let unclosed: string | null = null;
  for (const date of [...derived.keys()].sort().reverse()) {
    const day = derived.get(date);
    if (!day || day.status === "off") continue;
    const age = day.openSince === null ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(day.openSince);
    const live = date >= today || (date >= yesterday && age <= OPEN_MAX_MS);
    if (live && current === null) current = { date, day };
    else unclosed ??= date;
  }

  const shown = current ?? { date: today, day: derived.get(today) ?? deriveDay([], { now: nowIso }) };
  const status = current ? current.day.status : "off";
  return {
    sessionDate: current?.date ?? null,
    view: {
      available: true,
      reason: null,
      status,
      since: shown.day.since,
      day: {
        date: shown.date,
        workedSeconds: shown.day.workedSeconds,
        breakSeconds: shown.day.breakSeconds,
        firstIn: shown.day.firstIn,
        lastOut: shown.day.lastOut,
      },
      serverNow: nowIso,
      breakTypes: owner.breakTypes,
      unclosed: unclosed === null ? null : { date: unclosed },
    },
  };
}

/** `GET /hr/clock`: the caller's derived clock at `now`. */
export async function clockView(tx: Tx, owner: ClockOwner, now: Date): Promise<HrClockView> {
  return (await clockState(tx, owner, now)).view;
}

/**
 * The database's clock (PD-03): the one time every tap and view uses. `clock_timestamp()`, not the transaction's
 * `now()`: a tap reads it after waiting for the person's lock, so a tap that waited is never stamped before the one
 * it waited for.
 */
export async function databaseNow(tx: Tx): Promise<Date> {
  const res = await tx.execute(sql`select clock_timestamp() as now`);
  const row = res.rows[0] as { now: string | Date } | undefined;
  if (!row) throw new Error("now() returned no row");
  return new Date(row.now);
}

/**
 * `POST /hr/clock` (D-34, PD-05, PD-06): one tap by the caller. Under the per-person advisory lock: a client key already
 * recorded answers the current state (a retry never writes twice); a tap the derived state no longer allows answers 409
 * `clock_state_changed` (the client refetches); a break type that is not one of the organization's is 400. The event's
 * instant is the database's clock read after the lock (`databaseNow`) and its local day the session's (a clock-in:
 * today in the person's zone).
 */
export async function recordClock(
  core: Pick<Core, "audit" | "realtime">,
  tx: Tx,
  owner: ClockOwner,
  body: HrClockRequest,
): Promise<HrClockView> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`hr_clock:${owner.personId}`}, 0))`);
  const now = await databaseNow(tx);
  const [seen] = await tx
    .select({ id: hrTimeEvents.id })
    .from(hrTimeEvents)
    .where(and(eq(hrTimeEvents.personId, owner.personId), eq(hrTimeEvents.clientKey, body.clientKey)))
    .limit(1);
  if (seen) return clockView(tx, owner, now);

  const before = await clockState(tx, owner, now);
  if (nextClockStatus(before.view.status, body.action) === null) {
    throw new HttpError(
      409,
      "clock_state_changed",
      "Your clock changed on another device; it now shows the latest",
    );
  }
  let breakType: string | null = null;
  if (body.action === "break_start") {
    breakType = body.breakType ?? owner.breakTypes[0] ?? null;
    if (breakType === null || !owner.breakTypes.includes(breakType)) {
      throw new HttpError(400, "unknown_break_type", "Choose one of your organization's break types");
    }
  }
  const localDate =
    body.action === "clock_in"
      ? localDateOf(now, owner.zone)
      : (before.sessionDate ?? localDateOf(now, owner.zone));
  const { organizationId } = tenantOf(tx);
  await tx.insert(hrTimeEvents).values({
    organizationId,
    personId: owner.personId,
    kind: body.action,
    at: now.toISOString(),
    localDate,
    breakType,
    source: body.source ?? "sidebar",
    clientAt: body.clientAt ?? null,
    clientKey: body.clientKey,
    // ME-07: the zone this tap's local day was read in.
    timeZone: owner.zone,
    createdBy: owner.userId,
  });
  const event: HrClockUpdatedEvent = { personId: owner.personId };
  await core.realtime.appendEvent(tx, `user:${owner.userId}`, EventTypes.hrClockUpdated, event);
  await core.audit.record(tx, {
    action: "hr.clock_recorded",
    resourceType: "hr_person",
    resourceId: owner.personId,
    metadata: { personId: owner.personId, kind: body.action },
  });
  return clockView(tx, owner, now);
}
