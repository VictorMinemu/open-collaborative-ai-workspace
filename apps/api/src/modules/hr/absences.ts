import type {
  HrAbsence,
  HrAbsenceCreate,
  HrAbsenceOverlap,
  HrAbsenceTeamOverlap,
  HrAbsenceVia,
  HrMyAbsences,
} from "@ocw/contracts";
import { approvalRequests, hrAbsences, hrPeople, hrPersonGroups, type Tx, tenantOf } from "@ocw/db";
import { and, asc, desc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { type Directory, loadDirectory } from "../chat";
import {
  type AbsenceRow,
  absenceTypes,
  balancesFor,
  balanceYearFor,
  type DayRange,
  halvesOf,
  hrToday,
  liveAbsenceType,
  type PersonDays,
  personDaysOf,
} from "./absence-policies";
import type { TimePerson } from "./corrections";

export type { AbsenceRow } from "./absence-policies";

/**
 * Phase 07.20 (D-07, D-28, D-29, PD-05, PD-11, PD-15, PD-20, PD-24; ADR-0055): absences. One `hr_absences` row per
 * request, kept forever; only the status and the decision move (`app.hr_absence_guard`).
 *
 * - `proposed` (the HR agent's request, waiting for the person's card) → `requested` → `approved | rejected`; the person
 *   cancels their own proposed or requested one, only a manager an approved one (PD-11).
 * - Every write for a person runs under `pg_advisory_xact_lock('hr_absence:<personId>')` (PD-05), so two requests of
 *   one person never overlap: an overlap with their own requested or approved absences is 409 `absence_overlap`.
 * - A request's working days are counted now, from the person's schedule and calendar (PD-15), never stored.
 * - A request goes to the managers through `hr.time_notify absence_review` (one `hr.absence_decide` request); a decision
 *   queues `absence_decided` (the person told) and, when approved or an approved one is cancelled, `hr.time_changed`
 *   for the range (PD-20). Audit carries ids, kinds and codes only (PD-24): never a date, a note or a name.
 */

export const HR_ABSENCE_DECIDE_KIND = "hr.absence_decide";
export const HR_ABSENCE_REQUEST_KIND = "hr.absence_request";

const noWorkingDays = () => new HttpError(400, "no_working_days", "Those dates have no working day");
const unknownType = () =>
  new HttpError(400, "unknown_absence_type", "Choose one of your organization's absence types");
const overlap = () => conflict("You already have time off on some of those days", "absence_overlap");
export const absenceClosed = () => conflict("This time-off request was already decided", "absence_closed");
export const absenceNotFound = () => notFound("Time-off request not found", "absence_not_found");

/** PD-05: the per-person lock every absence write takes. */
export async function lockPersonAbsences(tx: Tx, personId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`hr_absence:${personId}`}, 0))`);
}

/** One absence as this transaction may read it (RLS: the person their own; the lens and user-less all). */
export async function loadAbsence(tx: Tx, id: string): Promise<AbsenceRow | null> {
  const [row] = await tx.select().from(hrAbsences).where(eq(hrAbsences.id, id)).limit(1);
  return row ?? null;
}

export const rangeOf = (row: AbsenceRow): DayRange => ({
  from: row.fromDate,
  to: row.toDate,
  halfStart: row.halfStart,
  halfEnd: row.halfEnd,
});

/** The person's own requested or approved absences that share a day with `range` (at most 10). */
export async function overlapsOf(
  tx: Tx,
  personId: string,
  range: { from: string; to: string },
  exclude?: string,
): Promise<HrAbsenceOverlap[]> {
  const list = await tx
    .select()
    .from(hrAbsences)
    .where(
      and(
        eq(hrAbsences.personId, personId),
        inArray(hrAbsences.status, ["requested", "approved"]),
        lte(hrAbsences.fromDate, range.to),
        gte(hrAbsences.toDate, range.from),
        exclude ? ne(hrAbsences.id, exclude) : undefined,
      ),
    )
    .orderBy(asc(hrAbsences.fromDate), asc(hrAbsences.id))
    .limit(10);
  return list.map((r) => ({
    absenceId: r.id,
    typeKey: r.typeKey,
    from: r.fromDate,
    to: r.toDate,
    status: r.status,
  }));
}

/**
 * Teammates away on some of the same days (people who share a group with the person; requested or approved; at most
 * 10). Managers only (PD-27): callers hold the lens or run user-less.
 */
export async function teamOverlapOf(
  tx: Tx,
  personId: string,
  range: { from: string; to: string },
): Promise<HrAbsenceTeamOverlap[]> {
  const groups = (
    await tx
      .select({ id: hrPersonGroups.groupId })
      .from(hrPersonGroups)
      .where(eq(hrPersonGroups.personId, personId))
  ).map((g) => g.id);
  if (groups.length === 0) return [];
  const mates = (
    await tx
      .selectDistinct({ id: hrPersonGroups.personId })
      .from(hrPersonGroups)
      .where(and(inArray(hrPersonGroups.groupId, groups), ne(hrPersonGroups.personId, personId)))
  ).map((m) => m.id);
  if (mates.length === 0) return [];
  const list = await tx
    .select({
      personId: hrAbsences.personId,
      displayName: hrPeople.displayName,
      from: hrAbsences.fromDate,
      to: hrAbsences.toDate,
      status: hrAbsences.status,
    })
    .from(hrAbsences)
    .innerJoin(
      hrPeople,
      and(eq(hrPeople.organizationId, hrAbsences.organizationId), eq(hrPeople.id, hrAbsences.personId)),
    )
    .where(
      and(
        inArray(hrAbsences.personId, mates),
        inArray(hrAbsences.status, ["requested", "approved"]),
        lte(hrAbsences.fromDate, range.to),
        gte(hrAbsences.toDate, range.from),
      ),
    )
    .orderBy(asc(hrAbsences.fromDate), asc(hrPeople.displayName), asc(hrAbsences.id))
    .limit(10);
  return list.map((r) => ({ ...r, displayName: r.displayName.slice(0, 120) }));
}

/** The API view of an absence (labels by stable id; working days counted now). */
export async function toAbsence(
  tx: Tx,
  row: AbsenceRow,
  opts: { directory?: Directory; days?: PersonDays | null } = {},
): Promise<HrAbsence> {
  const dir = opts.directory ?? (await loadDirectory(tx));
  const days = opts.days === undefined ? await personDaysOf(tx, row.personId) : opts.days;
  const userLabel = (id: string | null) => (id ? dir.users.get(id)?.displayName : undefined);
  const requester =
    userLabel(row.requestedByUserId) ??
    (row.requestedByAgentId ? dir.agents.get(row.requestedByAgentId)?.displayName : undefined) ??
    "HR";
  return {
    id: row.id,
    personId: row.personId,
    typeKey: row.typeKey,
    from: row.fromDate,
    to: row.toDate,
    halfStart: row.halfStart,
    halfEnd: row.halfEnd,
    note: row.note ?? "",
    status: row.status,
    via: row.via,
    tainted: row.tainted,
    requestedBy: {
      userId: row.requestedByUserId,
      agentId: row.requestedByAgentId,
      label: requester.slice(0, 120),
    },
    decidedBy: row.decidedByUserId
      ? { userId: row.decidedByUserId, label: (userLabel(row.decidedByUserId) ?? "HR").slice(0, 120) }
      : null,
    decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : null,
    workingHalves: days ? await halvesOf(tx, days, rangeOf(row)) : 0,
    approvalId: row.approvalRequestId,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

/** PD-21: one proactive time post about an absence (the worker re-reads everything inside the tenant). */
export async function queueAbsenceNotify(
  core: Pick<Core, "jobs">,
  tx: Tx,
  step: "absence_review" | "absence_decided",
  absenceId: string,
): Promise<void> {
  await core.jobs.sendInTx(tx, "hr.time_notify", {
    organizationId: tenantOf(tx).organizationId,
    step,
    questionId: null,
    correctionId: null,
    absenceId,
  });
}

/** PD-20: the month reconciles the absence's range for the person. */
export async function queueAbsenceChanged(core: Pick<Core, "jobs">, tx: Tx, row: AbsenceRow): Promise<void> {
  await core.jobs.sendInTx(tx, "hr.time_changed", {
    organizationId: tenantOf(tx).organizationId,
    personId: row.personId,
    from: row.fromDate,
    to: row.toDate,
  });
}

/**
 * The checks every new absence passes, under the person's lock (PD-11, PD-15): the type is a built-in or a live custom
 * type (400 `unknown_absence_type`), the range covers at least one working half (400 `no_working_days`) and shares no
 * day with the person's own requested or approved absences (409 `absence_overlap`).
 */
async function checkNew(tx: Tx, person: TimePerson, body: DayRange & { typeKey: string }): Promise<void> {
  if (!(await liveAbsenceType(tx, body.typeKey))) throw unknownType();
  const days = await personDaysOf(tx, person.id);
  if (!days || (await halvesOf(tx, days, body)) <= 0) throw noWorkingDays();
  if ((await overlapsOf(tx, person.id, body)).length > 0) throw overlap();
}

type NewAbsence = Pick<HrAbsenceCreate, "typeKey" | "from" | "to" | "halfStart" | "halfEnd" | "note">;

async function insertAbsence(
  tx: Tx,
  person: TimePerson,
  body: NewAbsence,
  v: {
    status: "proposed" | "requested" | "approved";
    via: HrAbsenceVia;
    tainted: boolean;
    requestedByUserId: string | null;
    requestedByAgentId: string | null;
    decidedByUserId?: string;
  },
): Promise<AbsenceRow> {
  const [row] = await tx
    .insert(hrAbsences)
    .values({
      organizationId: tenantOf(tx).organizationId,
      personId: person.id,
      typeKey: body.typeKey,
      fromDate: body.from,
      toDate: body.to,
      halfStart: body.halfStart,
      halfEnd: body.halfEnd,
      note: body.note.length > 0 ? body.note : null,
      status: v.status,
      via: v.via,
      tainted: v.tainted,
      requestedByUserId: v.requestedByUserId,
      requestedByAgentId: v.requestedByAgentId,
      ...(v.decidedByUserId ? { decidedByUserId: v.decidedByUserId, decidedAt: sql`now()` } : {}),
    })
    .returning();
  if (!row) throw new Error("hr absence insert returned no row");
  return row;
}

/** PD-24: a request reached the managers (ids and the type only). */
async function auditRequested(core: Pick<Core, "audit">, tx: Tx, row: AbsenceRow): Promise<void> {
  await core.audit.record(tx, {
    action: "hr.absence_requested",
    resourceType: "hr_absence",
    resourceId: row.id,
    ...(row.requestedByAgentId ? { agentId: row.requestedByAgentId } : {}),
    metadata: { absenceId: row.id, personId: row.personId, typeKey: row.typeKey },
  });
}

/**
 * `POST /hr/absences` for the caller's own time off (D-28, PD-11): checked under the person's lock, inserted
 * `requested` as the person (their row policies), audited `hr.absence_requested` and `absence_review` queued so ONE
 * `hr.absence_decide` request reaches the managers.
 */
export async function requestAbsence(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  actorUserId: string,
  person: TimePerson,
  body: NewAbsence,
  via: "panel" | "agent" = "panel",
): Promise<AbsenceRow> {
  await lockPersonAbsences(tx, person.id);
  await checkNew(tx, person, body);
  const row = await insertAbsence(tx, person, body, {
    status: "requested",
    via,
    tainted: false,
    requestedByUserId: actorUserId,
    requestedByAgentId: null,
  });
  await auditRequested(core, tx, row);
  await queueAbsenceNotify(core, tx, "absence_review", row.id);
  return row;
}

/** The pending requests of an absence (both kinds, or one), optionally leaving one out. */
export async function pendingAbsenceRequests(
  tx: Tx,
  absenceId: string,
  opts: { kind?: string; except?: string } = {},
): Promise<string[]> {
  const reqs = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        inArray(
          approvalRequests.kind,
          opts.kind ? [opts.kind] : [HR_ABSENCE_DECIDE_KIND, HR_ABSENCE_REQUEST_KIND],
        ),
        eq(approvalRequests.resourceId, absenceId),
        eq(approvalRequests.status, "pending"),
        opts.except ? ne(approvalRequests.id, opts.except) : undefined,
      ),
    );
  return reqs.map((r) => r.id);
}

/**
 * D-28, PD-11, PD-20: a manager's decision on a requested absence (the caller holds the HR lens or runs user-less).
 * Under the person's lock: 409 `absence_closed` unless it is still requested; then approved or rejected by the decider,
 * the other pending requests of the absence closed as gone, `absence_decided` queued (the person told), the range
 * queued for the month when approved, audited `hr.absence_decided { absenceId, outcome }`.
 */
export async function applyAbsenceDecision(
  core: Pick<Core, "audit" | "jobs">,
  approvals: Pick<ApprovalService, "closeGone">,
  tx: Tx,
  absenceId: string,
  outcome: "approved" | "rejected",
  decider: { userId: string; requestId?: string },
): Promise<AbsenceRow> {
  const first = await loadAbsence(tx, absenceId);
  if (!first) throw absenceNotFound();
  await lockPersonAbsences(tx, first.personId);
  const [decided] = await tx
    .update(hrAbsences)
    .set({ status: outcome, decidedByUserId: decider.userId, decidedAt: sql`now()` })
    .where(and(eq(hrAbsences.id, absenceId), eq(hrAbsences.status, "requested")))
    .returning();
  if (!decided) throw absenceClosed();
  const others = await pendingAbsenceRequests(
    tx,
    absenceId,
    decider.requestId ? { except: decider.requestId } : {},
  );
  if (others.length > 0) await approvals.closeGone(tx, { ids: others });
  await queueAbsenceNotify(core, tx, "absence_decided", absenceId);
  if (outcome === "approved") await queueAbsenceChanged(core, tx, decided);
  await core.audit.record(tx, {
    action: "hr.absence_decided",
    resourceType: "hr_absence",
    resourceId: absenceId,
    metadata: { absenceId, outcome },
  });
  return decided;
}

/**
 * `GET /hr/absences/mine?year` (D-29, D-33): the caller's balances of a balance year (vacation always, other types when
 * their policy sets days; "Not set" when the allowance is null), the types they may request and their absences that
 * touch the year (newest first, at most 100). Everything is counted here; the browser adds nothing.
 */
export async function myAbsences(
  tx: Tx,
  person: TimePerson,
  year: number | undefined,
): Promise<HrMyAbsences> {
  const days = await personDaysOf(tx, person.id);
  const today = await hrToday(tx);
  const y = year ?? (await balanceYearFor(tx, person.id, "vacation", today));
  const first = `${String(y).padStart(4, "0")}-01-01`;
  const last = `${String(y + 1).padStart(4, "0")}-12-31`;
  const rows = await tx
    .select()
    .from(hrAbsences)
    .where(
      and(eq(hrAbsences.personId, person.id), lte(hrAbsences.fromDate, last), gte(hrAbsences.toDate, first)),
    )
    .orderBy(desc(hrAbsences.fromDate), desc(hrAbsences.createdAt), desc(hrAbsences.id))
    .limit(100);
  const directory = await loadDirectory(tx);
  const absences: HrAbsence[] = [];
  for (const row of rows) {
    const vYear = await balanceYearFor(tx, person.id, row.typeKey, row.fromDate);
    const tYear = await balanceYearFor(tx, person.id, row.typeKey, row.toDate);
    if (vYear <= y && tYear >= y) absences.push(await toAbsence(tx, row, { directory, days }));
  }
  return {
    year: y,
    types: (await absenceTypes(tx)).slice(0, 50),
    balances: days ? await balancesFor(tx, days, y, today) : [],
    absences,
  };
}
