import {
  addDays,
  deriveDay,
  expectedDailyMinutes,
  HR_DEFAULT_SCHEDULE,
  HR_OPEN_SESSION_MAX_HOURS,
  type HrMyTime,
  type HrTimeCorrection,
  type HrTimeDayView,
  type HrTimeEvent,
  isScheduledDay,
  weekDays,
  weekStart,
} from "@ocw/contracts";
import { hrGroups, hrPersonGroups, hrTerms, hrTimeCorrections, hrTimeEvents, type Tx } from "@ocw/db";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { loadDirectory } from "../chat";
import { databaseNow, loadClockDays } from "./clock";
import {
  type CorrectionRow,
  daySummary,
  dayZone,
  hrNeedsManager,
  type TimePerson,
  toCorrection,
} from "./corrections";
import { termsInForce } from "./me";
import { toTerms } from "./terms";
import { localDateOf } from "./time-zone";

/**
 * Phase 07.20 (D-21, D-33, PD-08, PD-27; ADR-0055): the reads the panel and the HR agent build on. Everything is derived
 * on the server from the stored events and corrections, read as the caller's transaction (the person their own rows,
 * a manager under the HR lens); the browser adds nothing up.
 */

type EventRow = Pick<
  typeof hrTimeEvents.$inferSelect,
  "id" | "kind" | "at" | "localDate" | "breakType" | "source" | "voids" | "correctionId"
>;

const eventColumns = {
  id: hrTimeEvents.id,
  kind: hrTimeEvents.kind,
  at: hrTimeEvents.at,
  localDate: hrTimeEvents.localDate,
  breakType: hrTimeEvents.breakType,
  source: hrTimeEvents.source,
  voids: hrTimeEvents.voids,
  correctionId: hrTimeEvents.correctionId,
};

/** A stored event as the person and managers see it (`voided` when a void marker names it). */
export function toTimeEvent(r: EventRow, voided: ReadonlySet<string>): HrTimeEvent {
  return {
    id: r.id,
    kind: r.kind,
    at: new Date(r.at).toISOString(),
    localDate: r.localDate,
    breakType: r.breakType,
    source: r.source,
    voids: r.voids,
    voided: voided.has(r.id),
    correctionId: r.correctionId,
  };
}

/** Correction rows as views, with one directory read. */
export async function correctionsOf(
  tx: Tx,
  rows: readonly CorrectionRow[],
  zone: string,
): Promise<HrTimeCorrection[]> {
  if (rows.length === 0) return [];
  const dir = await loadDirectory(tx);
  const out: HrTimeCorrection[] = [];
  for (const row of rows) out.push(await toCorrection(tx, row, zone, dir));
  return out;
}

/**
 * `GET /hr/time/day` (D-21, D-33): one person-local day: its punches in order (a voided one marked, never removed; the
 * void markers themselves are History, not punches), the derived summary (today's open session counted to now), the
 * History newest first, and whether a self-correction of it needs a manager (D-42).
 */
export async function dayView(
  tx: Tx,
  person: TimePerson,
  date: string,
  opts: { canCorrect: boolean },
): Promise<HrTimeDayView> {
  const rows = await tx
    .select(eventColumns)
    .from(hrTimeEvents)
    .where(and(eq(hrTimeEvents.personId, person.id), eq(hrTimeEvents.localDate, date)))
    .orderBy(hrTimeEvents.at, hrTimeEvents.id);
  const voided = new Set(rows.filter((r) => r.kind === "void" && r.voids).map((r) => r.voids as string));
  const now = await databaseNow(tx);
  const today = localDateOf(now, person.zone);
  // ME-07: the day reads in the zone it was recorded in, not the person's zone now.
  const zone = await dayZone(tx, person, date);
  const facts = rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    at: new Date(r.at).toISOString(),
    breakType: r.breakType,
    voids: r.voids,
  }));
  const corrections = await tx
    .select()
    .from(hrTimeCorrections)
    .where(and(eq(hrTimeCorrections.personId, person.id), eq(hrTimeCorrections.localDate, date)))
    .orderBy(desc(hrTimeCorrections.createdAt), desc(hrTimeCorrections.id))
    .limit(50);
  return {
    personId: person.id,
    displayName: person.displayName,
    date,
    timeZone: zone,
    punches: rows
      .filter((r) => r.kind !== "void")
      .slice(0, 60)
      .map((r) => toTimeEvent(r, voided)),
    summary: daySummary(facts, date, zone, date === today ? now.toISOString() : undefined),
    corrections: await correctionsOf(tx, corrections, zone),
    canCorrect: opts.canCorrect,
    needsManager: await hrNeedsManager(tx, person.id, date),
  };
}

const MY_TIME_LOOKBACK_DAYS = 7;
const RECENT_MAX = 20;
const PENDING_MAX = 10;
const OPEN_MAX_MS = HR_OPEN_SESSION_MAX_HOURS * 3_600_000;

/**
 * PD-16: a person's schedule: their first group's (by id) work days and daily minutes, else Mon–Fri 480; and the
 * weekly minutes the terms in force on each day set (null = the schedule's daily minutes).
 */
async function scheduleOf(
  tx: Tx,
  personId: string,
): Promise<{ workDays: number[]; dailyMinutes: number; weeklyOn: (date: string) => number | null }> {
  const [group] = await tx
    .select({ workDays: hrGroups.workDays, dailyMinutes: hrGroups.dailyMinutes })
    .from(hrPersonGroups)
    .innerJoin(
      hrGroups,
      and(
        eq(hrGroups.organizationId, hrPersonGroups.organizationId),
        eq(hrGroups.id, hrPersonGroups.groupId),
      ),
    )
    .where(eq(hrPersonGroups.personId, personId))
    .orderBy(asc(hrGroups.id))
    .limit(1);
  // Review ME-04: the engine's terms in force (`termsInForce`: corrected rows drop out), never a row it ignores.
  const terms = (await tx.select().from(hrTerms).where(eq(hrTerms.personId, personId))).map(toTerms);
  return {
    workDays: group?.workDays.length ? [...group.workDays] : [...HR_DEFAULT_SCHEDULE.workDays],
    dailyMinutes: group?.dailyMinutes ?? HR_DEFAULT_SCHEDULE.dailyMinutes,
    weeklyOn: (date) => termsInForce(terms, date)?.weeklyMinutes ?? null,
  };
}

/**
 * `GET /hr/time/mine` (D-23, D-33, PD-16): the caller's today (open session counted to now), the week of `weekOf`
 * (Monday first) by day with the minutes the schedule expects (0 on a day off), the week's totals, the open past days
 * of the last week (a session still live under PD-04 is not one), the newest entries (voided ones marked) and the
 * pending corrections. All derived here; nothing comes from the client but the week asked for.
 */
export async function myTime(tx: Tx, person: TimePerson, weekOf: string | undefined): Promise<HrMyTime> {
  const now = await databaseNow(tx);
  const nowIso = now.toISOString();
  const today = localDateOf(now, person.zone);
  const start = weekStart(weekOf ?? today);
  const days = weekDays(start);
  const end = days[days.length - 1] ?? start;
  // Two bounded reads (the week asked for, and the last week for today and the unclosed days), never the span between.
  const facts = await loadClockDays(tx, person.id, start, end);
  for (const [date, list] of await loadClockDays(
    tx,
    person.id,
    addDays(today, -MY_TIME_LOOKBACK_DAYS),
    today,
  )) {
    facts.set(date, list);
  }
  const derive = (date: string) => deriveDay(facts.get(date) ?? [], date === today ? { now: nowIso } : {});

  const schedule = await scheduleOf(tx, person.id);
  const week = days.map((date) => {
    const d = derive(date);
    const scheduled = isScheduledDay(schedule, date);
    return {
      date,
      workedMinutes: Math.min(2880, Math.floor(d.workedSeconds / 60)),
      closed: d.closed,
      open: d.status !== "off",
      scheduled,
      expectedMinutes: scheduled ? expectedDailyMinutes(schedule, schedule.weeklyOn(date)) : 0,
    };
  });

  const yesterday = addDays(today, -1);
  const unclosed: string[] = [];
  for (let i = 1; i <= MY_TIME_LOOKBACK_DAYS; i++) {
    const date = addDays(today, -i);
    const d = derive(date);
    if (d.status === "off") continue;
    const age = d.openSince === null ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(d.openSince);
    if (date >= yesterday && age <= OPEN_MAX_MS) continue;
    unclosed.push(date);
  }

  const recentRows = await tx
    .select(eventColumns)
    .from(hrTimeEvents)
    .where(and(eq(hrTimeEvents.personId, person.id), ne(hrTimeEvents.kind, "void")))
    .orderBy(desc(hrTimeEvents.at), desc(hrTimeEvents.id))
    .limit(RECENT_MAX);
  const voidRows =
    recentRows.length === 0
      ? []
      : await tx
          .select({ voids: hrTimeEvents.voids })
          .from(hrTimeEvents)
          .where(
            and(
              eq(hrTimeEvents.personId, person.id),
              eq(hrTimeEvents.kind, "void"),
              inArray(
                hrTimeEvents.voids,
                recentRows.map((r) => r.id),
              ),
            ),
          );
  const voided = new Set(voidRows.map((r) => r.voids).filter((v): v is string => v !== null));
  const pendingRows = await tx
    .select()
    .from(hrTimeCorrections)
    .where(and(eq(hrTimeCorrections.personId, person.id), eq(hrTimeCorrections.status, "pending")))
    .orderBy(desc(hrTimeCorrections.createdAt), desc(hrTimeCorrections.id))
    .limit(PENDING_MAX);

  return {
    personId: person.id,
    timeZone: person.zone,
    today: { ...daySummary(facts.get(today) ?? [], today, person.zone, nowIso), date: today },
    week: {
      start,
      days: week,
      workedMinutes: week.reduce((sum, d) => sum + d.workedMinutes, 0),
      expectedMinutes: week.reduce((sum, d) => sum + d.expectedMinutes, 0),
    },
    unclosed,
    recent: recentRows.map((r) => toTimeEvent(r, voided)),
    pending: await correctionsOf(tx, pendingRows, person.zone),
  };
}
