import {
  HR_ABSENCE_LIST_MAX,
  type HrAbsence,
  type HrAbsenceCalendar,
  type HrAbsenceCreate,
  type HrAbsenceListItem,
  type HrAbsenceListQuery,
  type HrAbsenceOverlap,
  type HrAbsencePreview,
  type HrAbsenceTeamOverlap,
  type HrAbsenceVia,
  type HrBalance,
  type HrMyAbsences,
} from "@ocw/contracts";
import {
  approvalRequests,
  hrAbsences,
  hrHolidays,
  hrPeople,
  hrPersonGroups,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError, notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { type Directory, ensureAgentDm, loadDirectory } from "../chat";
import { createPermissionService, type PermissionService } from "../organization";
import {
  type AbsenceRow,
  absenceTypes,
  balanceOf,
  balancesFor,
  balanceYearFor,
  type DayRange,
  halvesOf,
  hrToday,
  liveAbsenceType,
  liveHolidays,
  type PersonDays,
  personDaysOf,
} from "./absence-policies";
import { decideHr, liveHrAgentId, managerOnly, withHrLens } from "./access";
import { monthDays } from "./calendars";
import { assertOwnWritable, loadTimePerson, ownTimePerson, type TimePerson } from "./corrections";
import { readHrSettingsRow } from "./settings";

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
const ownAbsence = (message: string) => new HttpError(403, "own_absence", message);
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

/**
 * ADR-0198: whether `day` is a whole day off for the person of this account: approved time off, not the half day it
 * starts or ends on, or a holiday of their calendar. Read as that person. Somebody HR does not know is never away.
 */
export async function isAway(tx: Tx, userId: string, day: string): Promise<boolean> {
  const [person] = await tx
    .select({ id: hrPeople.id })
    .from(hrPeople)
    .where(eq(hrPeople.userId, userId))
    .limit(1);
  const days = person && (await personDaysOf(tx, person.id));
  if (!days) return false;
  const [off] = await tx
    .select({ id: hrAbsences.id })
    .from(hrAbsences)
    .where(
      and(
        eq(hrAbsences.personId, days.personId),
        eq(hrAbsences.status, "approved"),
        lte(hrAbsences.fromDate, day),
        gte(hrAbsences.toDate, day),
        sql`not (${hrAbsences.halfStart} and ${hrAbsences.fromDate} = ${day}::date)`,
        sql`not (${hrAbsences.halfEnd} and ${hrAbsences.toDate} = ${day}::date)`,
      ),
    )
    .limit(1);
  return !!off || (await liveHolidays(tx, days.calendarId, day, day)).has(day);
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
  assertOwnWritable(person, body.to);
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

const rangeOfBody = (body: DayRange): DayRange => ({
  from: body.from,
  to: body.to,
  halfStart: body.halfStart,
  halfEnd: body.halfEnd,
});

/**
 * `POST /hr/absences/preview` (D-29, PD-15): what a request would take: its working halves, the type's balance now and
 * with the request counted as requested (null when the type keeps no balance), and the person's own overlaps. Writes
 * nothing.
 */
export async function previewAbsence(
  tx: Tx,
  person: TimePerson,
  body: DayRange & { typeKey: string },
): Promise<HrAbsencePreview> {
  if (!(await liveAbsenceType(tx, body.typeKey))) throw unknownType();
  const range = rangeOfBody(body);
  const overlaps = await overlapsOf(tx, person.id, range);
  const days = await personDaysOf(tx, person.id);
  if (!days) return { workingHalves: 0, balance: null, after: null, overlaps };
  const year = await balanceYearFor(tx, person.id, body.typeKey, body.from);
  const asOf = await hrToday(tx);
  const balance = await balanceOf(tx, days, body.typeKey, year, asOf);
  const after = balance
    ? await balanceOf(tx, days, body.typeKey, year, asOf, { extra: { ...range, status: "requested" } })
    : null;
  return { workingHalves: await halvesOf(tx, days, range), balance, after, overlaps };
}

/** PD-24: an absence left (ids only). */
async function auditCancelled(core: Pick<Core, "audit">, tx: Tx, row: AbsenceRow): Promise<void> {
  await core.audit.record(tx, {
    action: "hr.absence_cancelled",
    resourceType: "hr_absence",
    resourceId: row.id,
    metadata: { absenceId: row.id, personId: row.personId },
  });
}

/** PD-11: the person withdraws their own proposed or requested absence (as themselves). */
async function cancelOwn(
  core: Pick<Core, "audit">,
  approvals: Pick<ApprovalService, "closeGone">,
  tx: Tx,
  userId: string,
  row: AbsenceRow,
): Promise<AbsenceRow> {
  await lockPersonAbsences(tx, row.personId);
  const [cancelled] = await tx
    .update(hrAbsences)
    .set({ status: "cancelled", decidedByUserId: userId, decidedAt: sql`now()` })
    .where(and(eq(hrAbsences.id, row.id), inArray(hrAbsences.status, ["proposed", "requested"])))
    .returning();
  if (!cancelled) throw absenceClosed();
  const open = await pendingAbsenceRequests(tx, row.id);
  if (open.length > 0) await approvals.closeGone(tx, { ids: open });
  await auditCancelled(core, tx, cancelled);
  return cancelled;
}

/**
 * PD-11, PD-20: a manager cancels an approved absence (the caller holds the HR lens): cancelled by them, the range
 * queued for the month and the person told (`absence_decided`). A pending one is rejected, not cancelled (409).
 */
async function cancelAsManager(
  core: Pick<Core, "audit" | "jobs">,
  approvals: Pick<ApprovalService, "closeGone">,
  tx: Tx,
  managerUserId: string,
  absenceId: string,
): Promise<AbsenceRow> {
  const first = await loadAbsence(tx, absenceId);
  if (!first) throw absenceNotFound();
  await lockPersonAbsences(tx, first.personId);
  const row = await loadAbsence(tx, absenceId);
  if (row?.status === "proposed" || row?.status === "requested") {
    throw conflict("Reject a pending request instead of cancelling it", "absence_pending");
  }
  const [cancelled] = await tx
    .update(hrAbsences)
    .set({ status: "cancelled", decidedByUserId: managerUserId, decidedAt: sql`now()` })
    .where(and(eq(hrAbsences.id, absenceId), eq(hrAbsences.status, "approved")))
    .returning();
  if (!cancelled) throw absenceClosed();
  const open = await pendingAbsenceRequests(tx, absenceId);
  if (open.length > 0) await approvals.closeGone(tx, { ids: open });
  await queueAbsenceChanged(core, tx, cancelled);
  await queueAbsenceNotify(core, tx, "absence_decided", absenceId);
  await auditCancelled(core, tx, cancelled);
  return cancelled;
}

/**
 * `POST /hr/absences/:id/cancel` (PD-11): the person cancels their own proposed or requested absence; an approved one
 * only a manager cancels (403 `manager_only` for the person). Someone else's absence is 404 unless the caller holds
 * `hr.manage`; a decided one is 409 `absence_closed`.
 */
export async function cancelAbsence(
  core: Pick<Core, "audit" | "jobs">,
  approvals: Pick<ApprovalService, "closeGone">,
  perms: PermissionService,
  tx: Tx,
  userId: string,
  absenceId: string,
): Promise<AbsenceRow> {
  const own = await ownTimePerson(tx, userId);
  const seen = await loadAbsence(tx, absenceId);
  const mine = seen !== null && own !== null && seen.personId === own.id ? seen : null;
  if (mine && (mine.status === "proposed" || mine.status === "requested")) {
    return cancelOwn(core, approvals, tx, userId, mine);
  }
  const manager = await decideHr(tx, perms, userId, "hr.manage");
  if (mine?.status === "approved") {
    // Cancelling approved time off changes pay (an unpaid absence stops being deducted): never one's own, managers
    // included (security review), only another HR manager.
    if (manager) throw ownAbsence("Another HR manager cancels your own time off");
    throw managerOnly();
  }
  if (!manager) {
    if (mine) throw absenceClosed();
    throw absenceNotFound();
  }
  return withHrLens(tx, perms, userId, () => cancelAsManager(core, approvals, tx, userId, absenceId));
}

/**
 * D-28, PD-11: a manager records an absence for someone (the caller holds the HR lens): approved at once, via manager,
 * requested and decided by them; the range queued for the month and the person told (`absence_decided`).
 */
export async function recordAbsence(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  managerUserId: string,
  person: TimePerson,
  body: NewAbsence,
): Promise<AbsenceRow> {
  // Recording is approving: a manager never records their own time off (security review), another one does.
  if (person.userId !== null && person.userId === managerUserId) {
    throw ownAbsence("Another HR manager records your own time off");
  }
  await lockPersonAbsences(tx, person.id);
  await checkNew(tx, person, body);
  const row = await insertAbsence(tx, person, body, {
    status: "approved",
    via: "manager",
    tainted: false,
    requestedByUserId: managerUserId,
    requestedByAgentId: null,
    decidedByUserId: managerUserId,
  });
  await auditRequested(core, tx, row);
  await core.audit.record(tx, {
    action: "hr.absence_decided",
    resourceType: "hr_absence",
    resourceId: row.id,
    metadata: { absenceId: row.id, outcome: "approved" },
  });
  await queueAbsenceChanged(core, tx, row);
  if (person.userId && person.userId !== managerUserId) {
    await queueAbsenceNotify(core, tx, "absence_decided", row.id);
  }
  return row;
}

/** Where a card goes: the turn's own conversation, else the decider's 1:1 DM with the HR agent; null = no card. */
type CardTarget = { conversationId?: string; inReplyToMessageId?: string } | null;

async function cardFor(
  core: Core,
  tx: Tx,
  agentId: string | null,
  deciderUserId: string,
  target: CardTarget,
): Promise<
  | { agentId: string; conversationId: string; threadRootMessageId: null; inReplyToMessageId?: string }
  | undefined
> {
  if (target === null || !agentId) return undefined;
  const conversationId =
    target.conversationId ??
    (
      await ensureAgentDm(
        tx,
        { audit: core.audit, realtime: core.realtime, perms: createPermissionService(core) },
        { agentId, userId: deciderUserId },
      )
    ).conversationId;
  return {
    agentId,
    conversationId,
    threadRootMessageId: null,
    ...(target.inReplyToMessageId ? { inReplyToMessageId: target.inReplyToMessageId } : {}),
  };
}

/** What the HR agent (14) proposes for a person. */
export interface AbsenceProposalInput {
  personId: string;
  body: NewAbsence;
  requestedByAgentId: string | null;
  /** The person (their own proposal). */
  requestedByUserId: string | null;
  tainted: boolean;
  /** The agent turn's event, when an agent asked. */
  eventId?: string | null;
  card: CardTarget;
}

/**
 * D-07, PD-11, CR-04: the HR agent's request for a person: checked like a panel request (type, working days, overlap,
 * under the person's lock), stored `proposed` (via agent, tainted when the turn read outside content) and put in front
 * of the person as an `hr.absence_request` card (`requestedForUserId` = their account). Their Confirm makes it
 * `requested` and sends it to the managers; "Not now" cancels it. 409 `no_account` without a workspace account.
 */
export async function proposeAbsence(
  core: Core,
  approvals: Pick<ApprovalService, "request">,
  tx: Tx,
  input: AbsenceProposalInput,
): Promise<{ absenceId: string; approvalId: string; cardMessageId: string | null }> {
  const person = await loadTimePerson(tx, input.personId);
  if (!person) throw notFound("Person not found", "person_not_found");
  if (!person.userId) {
    throw new HttpError(409, "no_account", "Only a person with a workspace account confirms this");
  }
  assertOwnWritable(person, input.body.to);
  await lockPersonAbsences(tx, person.id);
  await checkNew(tx, person, input.body);
  const row = await insertAbsence(tx, person, input.body, {
    status: "proposed",
    via: "agent",
    tainted: input.tainted,
    requestedByUserId: input.requestedByUserId,
    requestedByAgentId: input.requestedByAgentId,
  });
  await core.audit.record(tx, {
    action: "hr.absence_proposed",
    resourceType: "hr_absence",
    resourceId: row.id,
    ...(input.requestedByAgentId ? { agentId: input.requestedByAgentId } : {}),
    metadata: { absenceId: row.id, personId: row.personId, typeKey: row.typeKey },
  });
  const settings = await readHrSettingsRow(tx);
  const agentId = input.requestedByAgentId ?? (await liveHrAgentId(tx, settings?.agentId ?? null));
  const card = await cardFor(core, tx, agentId, person.userId, input.card);
  const req = await approvals.request(tx, {
    kind: HR_ABSENCE_REQUEST_KIND,
    resourceId: row.id,
    requestedByAgentId: input.requestedByAgentId,
    requestedForUserId: person.userId,
    eventId: input.eventId ?? null,
    ...(card ? { card } : {}),
  });
  await tx.update(hrAbsences).set({ approvalRequestId: req.id }).where(eq(hrAbsences.id, row.id));
  return { absenceId: row.id, approvalId: req.id, cardMessageId: req.cardMessageId };
}

/**
 * The person's Confirm on an `hr.absence_request` card (as themselves): under their lock, still proposed (409
 * `absence_closed`) and still free of overlaps (409 `absence_overlap`), it becomes `requested`, is audited
 * `hr.absence_requested` and `absence_review` is queued.
 */
export async function confirmProposal(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  absenceId: string,
): Promise<void> {
  const first = await loadAbsence(tx, absenceId);
  if (!first) throw absenceNotFound();
  await lockPersonAbsences(tx, first.personId);
  if (
    (await overlapsOf(tx, first.personId, { from: first.fromDate, to: first.toDate }, first.id)).length > 0
  ) {
    throw overlap();
  }
  const [requested] = await tx
    .update(hrAbsences)
    .set({ status: "requested" })
    .where(and(eq(hrAbsences.id, absenceId), eq(hrAbsences.status, "proposed")))
    .returning();
  if (!requested) throw absenceClosed();
  await auditRequested(core, tx, requested);
  await queueAbsenceNotify(core, tx, "absence_review", absenceId);
}

/** The person's "Not now" on a proposal (as themselves): cancelled, decided by them. */
export async function declineProposal(
  core: Pick<Core, "audit">,
  tx: Tx,
  absenceId: string,
  userId: string,
): Promise<void> {
  const first = await loadAbsence(tx, absenceId);
  if (first?.status !== "proposed") return;
  await lockPersonAbsences(tx, first.personId);
  const [cancelled] = await tx
    .update(hrAbsences)
    .set({ status: "cancelled", decidedByUserId: userId, decidedAt: sql`now()` })
    .where(and(eq(hrAbsences.id, absenceId), eq(hrAbsences.status, "proposed")))
    .returning();
  if (cancelled) await auditCancelled(core, tx, cancelled);
}

/**
 * D-28, PD-11: the HR agent's `absence.decide` for a manager (14): a second `hr.absence_decide` request made for that
 * manager, its card in their DM with the HR agent (or the turn's conversation). Deciding either request closes the
 * other. 409 `not_pending` unless the absence is requested; 403 `manager_only` unless the manager holds `hr.manage`;
 * 403 `own_absence` for the manager's own time off.
 */
export async function openAbsenceDecision(
  core: Core,
  approvals: Pick<ApprovalService, "request">,
  tx: Tx,
  input: {
    absenceId: string;
    managerUserId: string;
    requestedByAgentId: string | null;
    eventId?: string | null;
    card: CardTarget;
  },
): Promise<{ approvalId: string; cardMessageId: string | null }> {
  const row = await loadAbsence(tx, input.absenceId);
  if (!row) throw absenceNotFound();
  if (row.status !== "requested")
    throw conflict("This time-off request is not waiting for a decision", "not_pending");
  const person = await loadTimePerson(tx, row.personId);
  if (!person) throw notFound("Person not found", "person_not_found");
  if (person.userId === input.managerUserId) {
    throw new HttpError(403, "own_absence", "Another HR manager decides your own time off");
  }
  if (!(await decideHr(tx, createPermissionService(core), input.managerUserId, "hr.manage")))
    throw managerOnly();
  const settings = await readHrSettingsRow(tx);
  const agentId = input.requestedByAgentId ?? (await liveHrAgentId(tx, settings?.agentId ?? null));
  const card = await cardFor(core, tx, agentId, input.managerUserId, input.card);
  const req = await approvals.request(tx, {
    kind: HR_ABSENCE_DECIDE_KIND,
    resourceId: row.id,
    requestedByAgentId: input.requestedByAgentId,
    requestedForUserId: input.managerUserId,
    eventId: input.eventId ?? null,
    ...(card ? { card } : {}),
  });
  return { approvalId: req.id, cardMessageId: req.cardMessageId };
}

/**
 * `GET /hr/absences` (managers; the caller holds the HR lens): requests by status, person and the days they touch,
 * oldest first (at most 200), each with whose it is, the balance it leaves once approved and who else is away then.
 */
export async function listAbsences(tx: Tx, q: HrAbsenceListQuery): Promise<HrAbsenceListItem[]> {
  const rows = await tx
    .select({ row: hrAbsences, displayName: hrPeople.displayName })
    .from(hrAbsences)
    .innerJoin(
      hrPeople,
      and(eq(hrPeople.organizationId, hrAbsences.organizationId), eq(hrPeople.id, hrAbsences.personId)),
    )
    .where(
      and(
        q.status ? eq(hrAbsences.status, q.status) : undefined,
        q.personId ? eq(hrAbsences.personId, q.personId) : undefined,
        q.to ? lte(hrAbsences.fromDate, q.to) : undefined,
        q.from ? gte(hrAbsences.toDate, q.from) : undefined,
      ),
    )
    .orderBy(asc(hrAbsences.fromDate), asc(hrAbsences.createdAt), asc(hrAbsences.id))
    .limit(HR_ABSENCE_LIST_MAX);
  const directory = await loadDirectory(tx);
  const daysOf = new Map<string, PersonDays | null>();
  const asOf = await hrToday(tx);
  const out: HrAbsenceListItem[] = [];
  for (const { row, displayName } of rows) {
    if (!daysOf.has(row.personId)) daysOf.set(row.personId, await personDaysOf(tx, row.personId));
    const days = daysOf.get(row.personId) ?? null;
    const live = row.status === "proposed" || row.status === "requested" || row.status === "approved";
    let balanceAfter: HrBalance | null = null;
    if (live && days) {
      const year = await balanceYearFor(tx, row.personId, row.typeKey, row.fromDate);
      balanceAfter = await balanceOf(tx, days, row.typeKey, year, asOf, {
        exclude: row.id,
        extra: { ...rangeOf(row), status: "approved" },
      });
    }
    out.push({
      ...(await toAbsence(tx, row, { directory, days })),
      displayName: displayName.slice(0, 120),
      balanceAfter,
      teamOverlap: live ? await teamOverlapOf(tx, row.personId, { from: row.fromDate, to: row.toDate }) : [],
    });
  }
  return out;
}

/**
 * `GET /hr/absences/calendar?month&groupId` (D-30, D-33; managers, the caller holds the HR lens): the month's days,
 * the active people (of the group, or all; by name, at most 500) with their calendar and their requested or approved
 * absences touching the month, and the month's live holidays of those calendars.
 */
export async function absenceCalendar(tx: Tx, month: string, groupId?: string): Promise<HrAbsenceCalendar> {
  const days = monthDays(month);
  const first = days[0] ?? `${month}-01`;
  const last = days.at(-1) ?? first;
  const members = groupId
    ? (
        await tx
          .select({ id: hrPersonGroups.personId })
          .from(hrPersonGroups)
          .where(eq(hrPersonGroups.groupId, groupId))
      ).map((m) => m.id)
    : null;
  if (members !== null && members.length === 0) return { month, days, people: [], holidays: [] };
  const people = await tx
    .select({ id: hrPeople.id, displayName: hrPeople.displayName })
    .from(hrPeople)
    .where(and(ne(hrPeople.status, "left"), members ? inArray(hrPeople.id, members) : undefined))
    .orderBy(asc(hrPeople.displayName), asc(hrPeople.id))
    .limit(500);
  const ids = people.map((p) => p.id);
  const absences =
    ids.length === 0
      ? []
      : await tx
          .select()
          .from(hrAbsences)
          .where(
            and(
              inArray(hrAbsences.personId, ids),
              inArray(hrAbsences.status, ["requested", "approved"]),
              lte(hrAbsences.fromDate, last),
              gte(hrAbsences.toDate, first),
            ),
          )
          .orderBy(asc(hrAbsences.fromDate), asc(hrAbsences.id));
  const calendars = new Set<string>();
  const rows: HrAbsenceCalendar["people"] = [];
  for (const p of people) {
    const calendarId = (await personDaysOf(tx, p.id))?.calendarId ?? null;
    if (calendarId) calendars.add(calendarId);
    rows.push({
      personId: p.id,
      displayName: p.displayName.slice(0, 120),
      calendarId,
      entries: absences
        .filter((a) => a.personId === p.id)
        .slice(0, 31)
        .map((a) => ({
          absenceId: a.id,
          typeKey: a.typeKey,
          from: a.fromDate,
          to: a.toDate,
          halfStart: a.halfStart,
          halfEnd: a.halfEnd,
          status: a.status,
        })),
    });
  }
  const holidays =
    calendars.size === 0
      ? []
      : await tx
          .select({ calendarId: hrHolidays.calendarId, date: hrHolidays.date, name: hrHolidays.name })
          .from(hrHolidays)
          .where(
            and(
              inArray(hrHolidays.calendarId, [...calendars]),
              isNull(hrHolidays.removedAt),
              gte(hrHolidays.date, first),
              lte(hrHolidays.date, last),
            ),
          )
          .orderBy(asc(hrHolidays.date), asc(hrHolidays.calendarId))
          .limit(200);
  return { month, days, people: rows, holidays };
}
