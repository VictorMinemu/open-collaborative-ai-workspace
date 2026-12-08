import {
  absenceWorkingDays,
  addDays,
  deriveDay,
  HR_BUILTIN_ABSENCE_TYPES,
  HR_DEFAULT_SCHEDULE,
  type HrEngineAbsenceDay,
  type HrEnginePerson,
  type HrSchedule,
  type HrTerms,
  type HrTimeDay,
  type HrTimeEventFact,
  type HrTimeRules,
  periodBounds,
  toTimeDay,
} from "@ocw/contracts";
import {
  hrAbsencePolicies,
  hrAbsences,
  hrAbsenceTypes,
  hrGroups,
  hrHolidays,
  hrPeople,
  hrPersonGroups,
  hrSettings,
  hrTimeEvents,
  type Tx,
} from "@ocw/db";
import { and, asc, between, eq, gte, inArray, isNull, lte, min } from "drizzle-orm";
import { termsInForce } from "./me";
import { localDateOf } from "./time-zone";

/**
 * Phase 07.20 (D-25, D-28, D-30, D-31, D-40, D-44, PD-12, PD-13, PD-15 … PD-19; ADR-0055): the time facts of a set of
 * people over a date range, in the engine's shape. Read in the caller's transaction (the build job user-less, Confirm
 * under the HR lens, the agent as the asker, the reconciliation worker user-less), so RLS decides what is seen.
 *
 * - Schedule (PD-16): the person's first group (by id), else Mon–Fri 8 h. Calendar (PD-17): the first group (by id)
 *   with a calendar, else the organization's, else none. Zone (D-22): the person's, else the organization's.
 * - Clock days: only for people who use the clock (an account or any event ever), from `clockFrom` (PD-31) to the
 *   cutoff (PD-18), derived per stored local day; only days with activity (a day whose taps were all voided is none).
 * - Absence days (PD-12, PD-13, PD-15): approved absences expanded to the person's working days inside the range (the
 *   schedule minus the calendar's live holidays, half flags on their boundary days); `paid` = vacation by the terms in
 *   force that day (`paidVacations`), sick and personal paid, unpaid never, a custom type by its flag; `reducesMonthly`
 *   (D-44) from the person's policy for that type (first group by id, else the organization's, default true), and only
 *   on an unpaid day.
 * - Holidays: live ones (`removed_at` null) of the calendars named, inside the range.
 */

/** The organization's time thresholds in the engine's shape (D-24, D-25). */
export function timeRulesOf(s: {
  minWorkedMinutes: number;
  weeklyDeviationPercent: number;
  longDayMinutes: number;
  longBreakMinutes: number;
}): HrTimeRules {
  return {
    minWorkedMinutes: s.minWorkedMinutes,
    weeklyDeviationPercent: s.weeklyDeviationPercent,
    longDayMinutes: s.longDayMinutes,
    longBreakMinutes: s.longBreakMinutes,
  };
}

/** The organization-local yesterday at `now`. */
export function orgYesterday(timeZone: string, now: Date): string {
  return addDays(localDateOf(now, timeZone), -1);
}

/**
 * PD-18: the snapshot cutoff of `period` at `now` = min(the period's last day, the organization-local yesterday). A
 * period that has not started yet gets a cutoff before its first day, so every scheduled day counts as worked.
 */
export function timeCutoffFor(period: string, timeZone: string, now: Date): string {
  const { last } = periodBounds(period);
  const yesterday = orgYesterday(timeZone, now);
  return yesterday < last ? yesterday : last;
}

/** Live holidays of `calendarIds` between `from` and `to`, dates ascending per calendar. */
export async function holidaysFor(
  tx: Tx,
  calendarIds: readonly string[],
  from: string,
  to: string,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (calendarIds.length === 0) return out;
  const rows = await tx
    .select({ calendarId: hrHolidays.calendarId, date: hrHolidays.date })
    .from(hrHolidays)
    .where(
      and(
        inArray(hrHolidays.calendarId, [...calendarIds]),
        isNull(hrHolidays.removedAt),
        between(hrHolidays.date, from, to),
      ),
    )
    .orderBy(asc(hrHolidays.calendarId), asc(hrHolidays.date));
  for (const r of rows) {
    const list = out.get(r.calendarId) ?? [];
    list.push(r.date);
    out.set(r.calendarId, list);
  }
  return out;
}

export interface PersonTime {
  schedule: HrSchedule;
  calendarId: string | null;
  timeZone: string;
  /** PD-02: an account or any event: the person carries `time` (even with no day yet). */
  usesClock: boolean;
  /**
   * Review HI-01: the first day the person could clock, the earlier of the day their account was first linked
   * (`hr_people.clock_start`) and their first tap ever; null when neither exists.
   */
  clockStart: string | null;
  days: HrTimeDay[];
  absenceDays: HrEngineAbsenceDay[];
}

export interface TimeFacts {
  rules: HrTimeRules;
  people: Map<string, PersonTime>;
  /** Live holidays inside the range, per calendar the people name. */
  holidays: Map<string, string[]>;
}

export type PersonTimeKeys = Pick<HrEnginePerson, "time" | "absenceDays" | "calendarId">;

/**
 * PD-02: a person's time keys in the snapshot, only those that carry information: `time` for someone who uses the
 * clock (even with no day yet) while the clock counts, `absenceDays` when any, and `calendarId` when the person has a
 * calendar and it matters (they carry `time` or absences, or it has holidays inside the period). Null for everyone
 * else, who then snapshots exactly as in 07.19.
 *
 * - Review HI-03: `floor` null = the organization's clock does not count for the period: no `time`, but approved
 *   absences and holidays still reach pay (only clock-derived effects wait for `clock_from`).
 * - Review HI-01: `time.from` is the person's own clock start when it falls after `floor` (the later of the period's
 *   first day and the organization's `clock_from`).
 */
export function personTimeKeys(
  pt: PersonTime | undefined,
  opts: { floor: string | null; holidays: ReadonlyMap<string, readonly string[]> },
): PersonTimeKeys | null {
  if (!pt) return null;
  const { floor } = opts;
  const absent = pt.absenceDays.length === 0;
  const clock = floor !== null && pt.usesClock;
  const from =
    floor !== null && pt.clockStart !== null && pt.clockStart > floor ? { from: pt.clockStart } : {};
  const calendar =
    pt.calendarId !== null && (clock || !absent || (opts.holidays.get(pt.calendarId)?.length ?? 0) > 0);
  if (!clock && absent && !calendar) return null;
  return {
    ...(clock ? { time: { days: pt.days, ...from } } : {}),
    ...(absent ? {} : { absenceDays: pt.absenceDays }),
    ...(calendar ? { calendarId: pt.calendarId } : {}),
  };
}

const BUILTIN_PAID = new Map(HR_BUILTIN_ABSENCE_TYPES.map((t) => [t.key, t.paid]));

/** The earlier of two optional ISO dates. */
function earliest(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

export async function loadTimeFacts(
  tx: Tx,
  p: {
    personIds: readonly string[];
    from: string;
    to: string;
    cutoff: string;
    /** PD-31: the first day clock data counts; null = from `from`. */
    clockFrom?: string | null;
    /** Each person's terms timeline (the snapshot's), for `paidVacations` on the day. */
    terms: ReadonlyMap<string, readonly HrTerms[]>;
  },
): Promise<TimeFacts> {
  const [settings] = await tx
    .select({
      timeZone: hrSettings.timeZone,
      calendarId: hrSettings.calendarId,
      minWorkedMinutes: hrSettings.minWorkedMinutes,
      weeklyDeviationPercent: hrSettings.weeklyDeviationPercent,
      longDayMinutes: hrSettings.longDayMinutes,
      longBreakMinutes: hrSettings.longBreakMinutes,
    })
    .from(hrSettings)
    .limit(1);
  const rules = timeRulesOf(
    settings ?? {
      minWorkedMinutes: 240,
      weeklyDeviationPercent: 15,
      longDayMinutes: 720,
      longBreakMinutes: 120,
    },
  );
  const people = new Map<string, PersonTime>();
  const ids = [...new Set(p.personIds)].sort();
  if (ids.length === 0) return { rules, people, holidays: new Map() };

  const personRows = await tx
    .select({
      id: hrPeople.id,
      userId: hrPeople.userId,
      timeZone: hrPeople.timeZone,
      clockStart: hrPeople.clockStart,
    })
    .from(hrPeople)
    .where(inArray(hrPeople.id, ids));
  const memberships = await tx
    .select({ personId: hrPersonGroups.personId, groupId: hrPersonGroups.groupId })
    .from(hrPersonGroups)
    .where(inArray(hrPersonGroups.personId, ids));
  const groupIds = [...new Set(memberships.map((m) => m.groupId))].sort();
  const groupRows = groupIds.length
    ? await tx
        .select({
          id: hrGroups.id,
          workDays: hrGroups.workDays,
          dailyMinutes: hrGroups.dailyMinutes,
          calendarId: hrGroups.calendarId,
        })
        .from(hrGroups)
        .where(inArray(hrGroups.id, groupIds))
    : [];
  const groupById = new Map(groupRows.map((g) => [g.id, g]));
  const groupsOf = new Map<string, string[]>();
  for (const m of memberships) groupsOf.set(m.personId, [...(groupsOf.get(m.personId) ?? []), m.groupId]);

  // Each person's first tap ever (any event): they use the clock, and it bounds their clock start (HI-01).
  const firstTap = new Map(
    (
      await tx
        .select({ personId: hrTimeEvents.personId, first: min(hrTimeEvents.localDate) })
        .from(hrTimeEvents)
        .where(inArray(hrTimeEvents.personId, ids))
        .groupBy(hrTimeEvents.personId)
    ).map((r) => [r.personId, r.first]),
  );

  for (const row of personRows) {
    const own = (groupsOf.get(row.id) ?? []).sort();
    const first = own.map((id) => groupById.get(id)).find((g) => g !== undefined);
    const schedule: HrSchedule = first
      ? { workDays: [...first.workDays].sort((a, b) => a - b), dailyMinutes: first.dailyMinutes }
      : { workDays: [...HR_DEFAULT_SCHEDULE.workDays], dailyMinutes: HR_DEFAULT_SCHEDULE.dailyMinutes };
    const calendarId =
      own.map((id) => groupById.get(id)?.calendarId ?? null).find((c) => c !== null) ??
      settings?.calendarId ??
      null;
    people.set(row.id, {
      schedule,
      calendarId,
      timeZone: row.timeZone ?? settings?.timeZone ?? "UTC",
      usesClock: row.userId !== null || firstTap.has(row.id),
      clockStart: earliest(row.clockStart, firstTap.get(row.id) ?? null),
      days: [],
      absenceDays: [],
    });
  }

  // Clock days: [max(from, clockFrom), min(to, cutoff)], per stored local day.
  const clockStart = p.clockFrom && p.clockFrom > p.from ? p.clockFrom : p.from;
  const clockEnd = p.cutoff < p.to ? p.cutoff : p.to;
  const clockIds = [...people].filter(([, v]) => v.usesClock).map(([id]) => id);
  if (clockIds.length > 0 && clockStart <= clockEnd) {
    const events = await tx
      .select({
        personId: hrTimeEvents.personId,
        id: hrTimeEvents.id,
        kind: hrTimeEvents.kind,
        at: hrTimeEvents.at,
        localDate: hrTimeEvents.localDate,
        breakType: hrTimeEvents.breakType,
        voids: hrTimeEvents.voids,
      })
      .from(hrTimeEvents)
      .where(
        and(
          inArray(hrTimeEvents.personId, clockIds),
          gte(hrTimeEvents.localDate, clockStart),
          lte(hrTimeEvents.localDate, clockEnd),
        ),
      )
      .orderBy(
        asc(hrTimeEvents.personId),
        asc(hrTimeEvents.localDate),
        asc(hrTimeEvents.at),
        asc(hrTimeEvents.id),
      );
    const byDay = new Map<string, Map<string, HrTimeEventFact[]>>();
    for (const e of events) {
      const days = byDay.get(e.personId) ?? new Map<string, HrTimeEventFact[]>();
      const list = days.get(e.localDate) ?? [];
      list.push({
        id: e.id,
        kind: e.kind,
        at: new Date(e.at).toISOString(),
        breakType: e.breakType,
        voids: e.voids,
      });
      days.set(e.localDate, list);
      byDay.set(e.personId, days);
    }
    for (const [personId, days] of byDay) {
      const person = people.get(personId);
      if (!person) continue;
      for (const [date, list] of [...days].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const derived = deriveDay(list);
        if (derived.sessions === 0 && !derived.invalid) continue;
        person.days.push(toTimeDay(date, derived));
      }
    }
  }

  const calendarIds = [...new Set([...people.values()].map((v) => v.calendarId))]
    .filter((c): c is string => c !== null)
    .sort();
  const holidays = await holidaysFor(tx, calendarIds, p.from, p.to);

  // Approved absences touching the range, expanded to working days inside it.
  const absences = await tx
    .select()
    .from(hrAbsences)
    .where(
      and(
        inArray(hrAbsences.personId, ids),
        eq(hrAbsences.status, "approved"),
        lte(hrAbsences.fromDate, p.to),
        gte(hrAbsences.toDate, p.from),
      ),
    )
    .orderBy(asc(hrAbsences.personId), asc(hrAbsences.fromDate), asc(hrAbsences.id));
  if (absences.length > 0) {
    const keys = [...new Set(absences.map((a) => a.typeKey))].sort();
    const custom = new Map(
      (
        await tx
          .select({ key: hrAbsenceTypes.key, paid: hrAbsenceTypes.paid })
          .from(hrAbsenceTypes)
          .where(inArray(hrAbsenceTypes.key, keys))
      ).map((t) => [t.key, t.paid]),
    );
    const policies = await tx
      .select({
        typeKey: hrAbsencePolicies.typeKey,
        groupId: hrAbsencePolicies.groupId,
        reducesMonthly: hrAbsencePolicies.reducesMonthly,
      })
      .from(hrAbsencePolicies)
      .where(inArray(hrAbsencePolicies.typeKey, keys));
    const reducesFor = (personId: string, typeKey: string): boolean => {
      const own = (groupsOf.get(personId) ?? []).sort();
      for (const groupId of own) {
        const row = policies.find((r) => r.typeKey === typeKey && r.groupId === groupId);
        if (row) return row.reducesMonthly;
      }
      return policies.find((r) => r.typeKey === typeKey && r.groupId === null)?.reducesMonthly ?? true;
    };
    for (const a of absences) {
      const person = people.get(a.personId);
      if (!person) continue;
      const holidaySet = new Set(person.calendarId ? (holidays.get(person.calendarId) ?? []) : []);
      const taken = new Set(person.absenceDays.map((d) => d.date));
      const builtin = BUILTIN_PAID.get(a.typeKey);
      for (const day of absenceWorkingDays({
        from: a.fromDate,
        to: a.toDate,
        halfStart: a.halfStart,
        halfEnd: a.halfEnd,
        schedule: person.schedule,
        holidays: holidaySet,
      })) {
        if (day.date < p.from || day.date > p.to || taken.has(day.date)) continue;
        taken.add(day.date);
        const paid =
          builtin === "terms"
            ? (termsInForce(p.terms.get(a.personId) ?? [], day.date)?.paidVacations ?? false)
            : (builtin ?? custom.get(a.typeKey) ?? false);
        person.absenceDays.push({
          date: day.date,
          typeKey: a.typeKey,
          paid,
          half: day.halves === 1,
          reducesMonthly: paid ? false : reducesFor(a.personId, a.typeKey),
        });
      }
    }
    for (const person of people.values()) {
      person.absenceDays.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
    }
  }
  return { rules, people, holidays };
}
