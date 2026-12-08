import {
  absenceBalance,
  absenceWorkingDays,
  balanceYearBounds,
  balanceYearOf,
  HR_BUILTIN_ABSENCE_TYPES,
  HR_DEFAULT_SCHEDULE,
  type HrAbsencePolicy,
  type HrAbsenceType,
  type HrBalance,
  type HrEmployment,
  isBuiltinAbsenceType,
} from "@ocw/contracts";
import {
  hrAbsencePolicies,
  hrAbsences,
  hrAbsenceTypes,
  hrGroups,
  hrHolidays,
  hrPeople,
  hrPersonGroups,
  type Tx,
} from "@ocw/db";
import { and, asc, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import { databaseNow } from "./clock";
import { readHrSettingsRow } from "./settings";
import { localNow } from "./time-zone";

/**
 * Phase 07.20 (D-28, D-29, D-30, D-41, PD-12 … PD-17; ADR-0055): absence types, policies and balances, read the way
 * the transaction may read them (types, policies, calendars and holidays are every member's; a person's absences their
 * own, or everyone's under the HR lens / user-less).
 *
 * - A type is a built-in (contracts constants) or an organization row (`hr_absence_types`), archived, never deleted.
 * - A person's policy for a type is their first group's (by id) that has one, else the organization's row (PD-13).
 *   `daysPerYearHalves = null` is "Not set": the balance says so (`set: false`) and nothing is invented (D-41).
 * - Vacation always has a balance; another type only when its policy sets days (PD-13).
 * - Working days are the person's schedule (first group's `work_days`, else Mon–Fri, PD-16) minus the live holidays of
 *   their calendar (first group's with a calendar, else the organization's default, PD-17), counted by the contracts'
 *   `absenceWorkingDays` and attributed per day to its balance year (PD-14, PD-15).
 */

export type PolicyRow = typeof hrAbsencePolicies.$inferSelect;
export type AbsenceRow = typeof hrAbsences.$inferSelect;

/** What counting a person's days needs: their schedule, calendar and employment. */
export interface PersonDays {
  personId: string;
  workDays: number[];
  calendarId: string | null;
  employment: HrEmployment;
}

/** A range to count (an absence row or a request not stored yet). */
export interface DayRange {
  from: string;
  to: string;
  halfStart: boolean;
  halfEnd: boolean;
}

/** PD-16, PD-17: the person's schedule, calendar and employment dates (null when the transaction cannot read them). */
export async function personDaysOf(tx: Tx, personId: string): Promise<PersonDays | null> {
  const [person] = await tx
    .select({ id: hrPeople.id, startDate: hrPeople.startDate, endDate: hrPeople.endDate })
    .from(hrPeople)
    .where(eq(hrPeople.id, personId))
    .limit(1);
  if (!person) return null;
  const groups = await tx
    .select({ workDays: hrGroups.workDays, calendarId: hrGroups.calendarId })
    .from(hrPersonGroups)
    .innerJoin(
      hrGroups,
      and(
        eq(hrGroups.organizationId, hrPersonGroups.organizationId),
        eq(hrGroups.id, hrPersonGroups.groupId),
      ),
    )
    .where(eq(hrPersonGroups.personId, personId))
    .orderBy(asc(hrGroups.id));
  const first = groups[0];
  const withCalendar = groups.find((g) => g.calendarId !== null);
  const calendarId = withCalendar?.calendarId ?? (await readHrSettingsRow(tx))?.calendarId ?? null;
  return {
    personId,
    workDays: first?.workDays.length ? [...first.workDays] : [...HR_DEFAULT_SCHEDULE.workDays],
    calendarId,
    employment: { startDate: person.startDate, endDate: person.endDate },
  };
}

/** The live (not removed) holidays of a calendar between two days, both included. */
export async function liveHolidays(
  tx: Tx,
  calendarId: string | null,
  from: string,
  to: string,
): Promise<Set<string>> {
  if (!calendarId) return new Set();
  const list = await tx
    .select({ date: hrHolidays.date })
    .from(hrHolidays)
    .where(
      and(
        eq(hrHolidays.calendarId, calendarId),
        isNull(hrHolidays.removedAt),
        gte(hrHolidays.date, from),
        lte(hrHolidays.date, to),
      ),
    );
  return new Set(list.map((h) => h.date));
}

/** PD-15: the working days a range covers for the person, with the halves taken on each. */
export function workingDaysOf(days: PersonDays, holidays: ReadonlySet<string>, range: DayRange) {
  return absenceWorkingDays({ ...range, schedule: { workDays: days.workDays }, holidays });
}

/** PD-15: the half days a range takes for the person now (their schedule and calendar as they are). */
export async function halvesOf(tx: Tx, days: PersonDays, range: DayRange): Promise<number> {
  const holidays = await liveHolidays(tx, days.calendarId, range.from, range.to);
  return workingDaysOf(days, holidays, range).reduce((sum, d) => sum + d.halves, 0);
}

/** The organization-local today (the balance's `asOf`). */
export async function hrToday(tx: Tx): Promise<string> {
  const settings = await readHrSettingsRow(tx);
  return localNow(settings?.timeZone ?? "UTC", await databaseNow(tx)).date;
}

// ── Types (PD-12) ──────────────────────────────────────────────────────────────────────────────────────────────────

type TypeRow = typeof hrAbsenceTypes.$inferSelect;

export function toAbsenceType(row: TypeRow): HrAbsenceType {
  return {
    key: row.key,
    label: row.label,
    paid: row.paid,
    builtIn: false,
    archivedAt: row.archivedAt ? new Date(row.archivedAt).toISOString() : null,
  };
}

const BUILTIN_TYPES: HrAbsenceType[] = HR_BUILTIN_ABSENCE_TYPES.map((t) => ({
  key: t.key,
  label: t.label,
  paid: t.paid,
  builtIn: true,
  archivedAt: null,
}));

/** The four built-ins, then the organization's types by key (archived ones only when asked). */
export async function absenceTypes(tx: Tx, opts: { archived?: boolean } = {}): Promise<HrAbsenceType[]> {
  const custom = await tx
    .select()
    .from(hrAbsenceTypes)
    .where(opts.archived ? undefined : isNull(hrAbsenceTypes.archivedAt))
    .orderBy(asc(hrAbsenceTypes.key));
  return [...BUILTIN_TYPES, ...custom.map(toAbsenceType)];
}

/** A type a new absence may use: a built-in or a live organization type (null otherwise). */
export async function liveAbsenceType(tx: Tx, key: string): Promise<HrAbsenceType | null> {
  if (isBuiltinAbsenceType(key)) return BUILTIN_TYPES.find((t) => t.key === key) ?? null;
  const [row] = await tx
    .select()
    .from(hrAbsenceTypes)
    .where(and(eq(hrAbsenceTypes.key, key), isNull(hrAbsenceTypes.archivedAt)))
    .limit(1);
  return row ? toAbsenceType(row) : null;
}

/** A type's label for words (archived types keep theirs; an unknown key reads as itself). */
export async function absenceTypeLabel(tx: Tx, key: string): Promise<string> {
  const builtIn = BUILTIN_TYPES.find((t) => t.key === key);
  if (builtIn) return builtIn.label;
  const [row] = await tx
    .select({ label: hrAbsenceTypes.label })
    .from(hrAbsenceTypes)
    .where(eq(hrAbsenceTypes.key, key))
    .limit(1);
  return row?.label ?? key;
}

// ── Policies (PD-13) ───────────────────────────────────────────────────────────────────────────────────────────────

export function toPolicy(row: PolicyRow): HrAbsencePolicy {
  return {
    id: row.id,
    typeKey: row.typeKey,
    groupId: row.groupId,
    daysPerYearHalves: row.daysPerYearHalves,
    accrual: row.accrual,
    carryOverCapHalves: row.carryOverCapHalves,
    yearStartMonth: row.yearStartMonth,
    reducesMonthly: row.reducesMonthly,
  };
}

/** PD-13: the person's policy for a type: their first group (by id) that has one, else the organization's, else null. */
export async function policyFor(tx: Tx, personId: string, typeKey: string): Promise<HrAbsencePolicy | null> {
  const groupIds = (
    await tx
      .select({ id: hrPersonGroups.groupId })
      .from(hrPersonGroups)
      .where(eq(hrPersonGroups.personId, personId))
      .orderBy(asc(hrPersonGroups.groupId))
  ).map((g) => g.id);
  const rows = await tx
    .select()
    .from(hrAbsencePolicies)
    .where(
      and(
        eq(hrAbsencePolicies.typeKey, typeKey),
        groupIds.length > 0
          ? or(isNull(hrAbsencePolicies.groupId), inArray(hrAbsencePolicies.groupId, groupIds))
          : isNull(hrAbsencePolicies.groupId),
      ),
    );
  for (const groupId of groupIds) {
    const row = rows.find((r) => r.groupId === groupId);
    if (row) return toPolicy(row);
  }
  const org = rows.find((r) => r.groupId === null);
  return org ? toPolicy(org) : null;
}

/** The "Not set" policy vacation falls back to when no row exists at all (PD-13: vacation always has a balance). */
const UNSET_POLICY = {
  daysPerYearHalves: null,
  accrual: "upfront",
  carryOverCapHalves: null,
  yearStartMonth: 1,
} as const;

// ── Balances (PD-14) ───────────────────────────────────────────────────────────────────────────────────────────────

/** A request counted into a balance as if it were stored (a preview, or a request the card shows as approved). */
export interface ExtraRange extends DayRange {
  status: "approved" | "requested";
}

export interface BalanceOptions {
  /** An absence left out of the count (the one a card shows before → after). */
  exclude?: string;
  /** A range counted in addition. */
  extra?: ExtraRange;
}

/**
 * D-29, PD-14: a type's balance for the person in balance year `year` as of `asOf`; null when the type has no balance
 * for them (not vacation and no days set). Approved and requested halves are those of the person's own absences of the
 * type falling on working days of `year` (and approved of `year − 1` for the carry).
 */
export async function balanceOf(
  tx: Tx,
  days: PersonDays,
  typeKey: string,
  year: number,
  asOf: string,
  opts: BalanceOptions = {},
): Promise<HrBalance | null> {
  const found = await policyFor(tx, days.personId, typeKey);
  if (typeKey !== "vacation" && (found === null || found.daysPerYearHalves === null)) return null;
  const policy = found ?? UNSET_POLICY;
  const previous = balanceYearBounds(year - 1, policy.yearStartMonth);
  const current = balanceYearBounds(year, policy.yearStartMonth);
  const stored = await tx
    .select()
    .from(hrAbsences)
    .where(
      and(
        eq(hrAbsences.personId, days.personId),
        eq(hrAbsences.typeKey, typeKey),
        inArray(hrAbsences.status, ["requested", "approved"]),
        lte(hrAbsences.fromDate, current.last),
        gte(hrAbsences.toDate, previous.first),
      ),
    );
  const ranges: ExtraRange[] = stored
    .filter((r) => r.id !== opts.exclude)
    .map((r) => ({
      from: r.fromDate,
      to: r.toDate,
      halfStart: r.halfStart,
      halfEnd: r.halfEnd,
      status: r.status === "approved" ? "approved" : "requested",
    }));
  if (opts.extra) ranges.push(opts.extra);
  const lo = ranges.reduce((m, r) => (r.from < m ? r.from : m), previous.first);
  const hi = ranges.reduce((m, r) => (r.to > m ? r.to : m), current.last);
  const holidays = await liveHolidays(tx, days.calendarId, lo, hi);
  let approved = 0;
  let requested = 0;
  let previousApproved = 0;
  for (const r of ranges) {
    for (const d of workingDaysOf(days, holidays, r)) {
      const y = balanceYearOf(d.date, policy.yearStartMonth);
      if (y === year) {
        if (r.status === "approved") approved += d.halves;
        else requested += d.halves;
      } else if (y === year - 1 && r.status === "approved") {
        previousApproved += d.halves;
      }
    }
  }
  return absenceBalance({
    typeKey,
    year,
    asOf,
    policy,
    employment: days.employment,
    approvedHalves: approved,
    requestedHalves: requested,
    previousApprovedHalves: previousApproved,
  });
}

/** The balance year of a day for a type's policy (January when the type has no policy). */
export async function balanceYearFor(
  tx: Tx,
  personId: string,
  typeKey: string,
  date: string,
): Promise<number> {
  const policy = await policyFor(tx, personId, typeKey);
  return balanceYearOf(date, policy?.yearStartMonth ?? 1);
}

/** D-29, PD-13: every balance the person has in `year`: vacation always, other live types when their policy sets days. */
export async function balancesFor(
  tx: Tx,
  days: PersonDays,
  year: number,
  asOf: string,
): Promise<HrBalance[]> {
  const out: HrBalance[] = [];
  for (const type of await absenceTypes(tx)) {
    const balance = await balanceOf(tx, days, type.key, year, asOf);
    if (balance) out.push(balance);
    if (out.length >= 12) break;
  }
  return out;
}
