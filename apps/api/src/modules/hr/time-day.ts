import type { HrTimeCorrection, HrTimeDayView, HrTimeEvent } from "@ocw/contracts";
import { hrTimeCorrections, hrTimeEvents, type Tx } from "@ocw/db";
import { and, desc, eq } from "drizzle-orm";
import { loadDirectory } from "../chat";
import { databaseNow } from "./clock";
import { type CorrectionRow, daySummary, hrNeedsManager, type TimePerson, toCorrection } from "./corrections";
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
    timeZone: person.zone,
    punches: rows
      .filter((r) => r.kind !== "void")
      .slice(0, 60)
      .map((r) => toTimeEvent(r, voided)),
    summary: daySummary(facts, date, person.zone, date === today ? now.toISOString() : undefined),
    corrections: await correctionsOf(tx, corrections, person.zone),
    canCorrect: opts.canCorrect,
    needsManager: await hrNeedsManager(tx, person.id, date),
  };
}
