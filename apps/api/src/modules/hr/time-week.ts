import {
  absenceWorkingDays,
  addDays,
  dayAnomalies,
  deriveDay,
  expectedDailyMinutes,
  HR_BUILTIN_ABSENCE_TYPES,
  HR_OPEN_SESSION_MAX_HOURS,
  HR_TIME_WEEK_MAX_ROWS,
  type HrTimeAnomalyCode,
  type HrTimeCell,
  type HrTimeDay,
  type HrTimeEventFact,
  type HrTimeWeek,
  type HrTimeWeekQuery,
  type HrTimeWeekRow,
  isScheduledDay,
  weekDays,
  weekDeviation,
  weekStart,
} from "@ocw/contracts";
import {
  hrAbsences,
  hrAbsenceTypes,
  hrHolidays,
  hrPeople,
  hrPersonGroups,
  hrSettings,
  hrTerms,
  hrTimeCorrections,
  hrTimeEvents,
  type Tx,
} from "@ocw/db";
import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { loadTimeFacts, type PersonTime } from "./time-load";
import { localDateOf } from "./time-zone";

/**
 * Phase 07.20 (D-20, D-21, D-24, D-33, PD-25, PD-31; ADR-0055): the managers' team week. Read under the HR lens (the
 * route's), so RLS decides what is seen. Every cell and total is derived here, never in the browser:
 *
 * - People: those employed during the week (of the group, or one person), by name then id, at most 2000.
 * - Days: `loadTimeFacts` for the seven days (the same facts the month uses: schedule, calendar, zone, clock days).
 *   The days not closed are re-derived from their events (one query) to tell a live session from a day left open:
 *   the open session of the person's today, or of their yesterday under PD-04's 16 h, is `working_now` /
 *   `on_break_now` counted to now; any other open day is `missing_out`, counted to its last tap.
 * - Tags: requested and approved time off (approved reduces the expected minutes), the calendars' live holidays by
 *   name, applied corrections (`corrected`) and corrections waiting for a manager (`review`).
 * - PD-31: while `clock_from` is null, or before it, or for someone who does not use the clock, no day reads
 *   `no_entry` and no week deviates, so an organization upgrading from 07.19 sees no wall of red.
 *
 * Set-based: one query per table for all people, whatever the team's size (T-07.20-16-03).
 */

const OPEN_MAX_MS = HR_OPEN_SESSION_MAX_HOURS * 3_600_000;
const BUILTIN_LABEL = new Map(HR_BUILTIN_ABSENCE_TYPES.map((t) => [t.key, t.label]));

type Leave = NonNullable<HrTimeCell["leave"]>;

interface PersonRow {
  id: string;
  displayName: string;
  startDate: string;
  endDate: string | null;
}

/** The week's people: employed at some point of `start … end`, of the group or the one person asked for. */
async function weekPeople(tx: Tx, q: HrTimeWeekQuery, start: string, end: string): Promise<PersonRow[]> {
  return tx
    .select({
      id: hrPeople.id,
      displayName: hrPeople.displayName,
      startDate: hrPeople.startDate,
      endDate: hrPeople.endDate,
    })
    .from(hrPeople)
    .where(
      and(
        lte(hrPeople.startDate, end),
        or(isNull(hrPeople.endDate), gte(hrPeople.endDate, start)),
        or(ne(hrPeople.status, "left"), gte(hrPeople.endDate, start)),
        q.personId ? eq(hrPeople.id, q.personId) : undefined,
        q.groupId
          ? inArray(
              hrPeople.id,
              tx
                .select({ id: hrPersonGroups.personId })
                .from(hrPersonGroups)
                .where(eq(hrPersonGroups.groupId, q.groupId)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(hrPeople.displayName), asc(hrPeople.id))
    .limit(HR_TIME_WEEK_MAX_ROWS);
}

/** Each person's terms (newest first) for the weekly minutes in force on a day (PD-16). */
async function weeklyMinutesOf(
  tx: Tx,
  ids: readonly string[],
): Promise<(personId: string, date: string) => number | null> {
  const rows = await tx
    .select({
      personId: hrTerms.personId,
      effectiveFrom: hrTerms.effectiveFrom,
      weeklyMinutes: hrTerms.weeklyMinutes,
    })
    .from(hrTerms)
    .where(inArray(hrTerms.personId, [...ids]))
    .orderBy(desc(hrTerms.effectiveFrom), desc(hrTerms.createdAt), desc(hrTerms.id));
  const byPerson = new Map<string, typeof rows>();
  for (const r of rows) byPerson.set(r.personId, [...(byPerson.get(r.personId) ?? []), r]);
  return (personId, date) =>
    byPerson.get(personId)?.find((t) => t.effectiveFrom <= date)?.weeklyMinutes ?? null;
}

/** Holiday names per calendar and day. */
async function holidayNames(
  tx: Tx,
  calendarIds: readonly string[],
  start: string,
  end: string,
): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (calendarIds.length === 0) return out;
  const rows = await tx
    .select({ calendarId: hrHolidays.calendarId, date: hrHolidays.date, name: hrHolidays.name })
    .from(hrHolidays)
    .where(
      and(
        inArray(hrHolidays.calendarId, [...calendarIds]),
        isNull(hrHolidays.removedAt),
        gte(hrHolidays.date, start),
        lte(hrHolidays.date, end),
      ),
    )
    .orderBy(asc(hrHolidays.date), asc(hrHolidays.id));
  for (const r of rows) {
    const days = out.get(r.calendarId) ?? new Map<string, string>();
    if (!days.has(r.date)) days.set(r.date, r.name.slice(0, 80));
    out.set(r.calendarId, days);
  }
  return out;
}

/** Requested and approved time off per person and working day of the week (approved first when two touch a day). */
async function leaveDays(
  tx: Tx,
  ids: readonly string[],
  people: ReadonlyMap<string, PersonTime>,
  holidays: ReadonlyMap<string, ReadonlyMap<string, string>>,
  start: string,
  end: string,
): Promise<Map<string, Map<string, Leave>>> {
  const out = new Map<string, Map<string, Leave>>();
  const rows = await tx
    .select()
    .from(hrAbsences)
    .where(
      and(
        inArray(hrAbsences.personId, [...ids]),
        inArray(hrAbsences.status, ["requested", "approved"]),
        lte(hrAbsences.fromDate, end),
        gte(hrAbsences.toDate, start),
      ),
    )
    .orderBy(asc(hrAbsences.fromDate), asc(hrAbsences.id));
  if (rows.length === 0) return out;
  const keys = [...new Set(rows.map((r) => r.typeKey))].sort();
  const custom = new Map(
    (
      await tx
        .select({ key: hrAbsenceTypes.key, label: hrAbsenceTypes.label })
        .from(hrAbsenceTypes)
        .where(inArray(hrAbsenceTypes.key, keys))
    ).map((t) => [t.key, t.label]),
  );
  const ordered = [...rows].sort((a, b) => (a.status === b.status ? 0 : a.status === "approved" ? -1 : 1));
  for (const a of ordered) {
    const person = people.get(a.personId);
    if (!person) continue;
    const from = a.fromDate < start ? start : a.fromDate;
    const to = a.toDate > end ? end : a.toDate;
    const holidaySet = new Set(person.calendarId ? (holidays.get(person.calendarId)?.keys() ?? []) : []);
    const label = (custom.get(a.typeKey) ?? BUILTIN_LABEL.get(a.typeKey) ?? a.typeKey).slice(0, 40);
    const days = out.get(a.personId) ?? new Map<string, Leave>();
    for (const day of absenceWorkingDays({
      from,
      to,
      halfStart: a.halfStart && from === a.fromDate,
      halfEnd: a.halfEnd && to === a.toDate,
      schedule: person.schedule,
      holidays: holidaySet,
    })) {
      if (days.has(day.date)) continue;
      days.set(day.date, {
        typeKey: a.typeKey,
        label,
        half: day.halves === 1,
        status: a.status === "approved" ? "approved" : "requested",
      });
    }
    out.set(a.personId, days);
  }
  return out;
}

/** Applied corrections (`corrected`) and corrections waiting for a manager (`review`), keyed `personId:date`. */
async function correctionMarks(
  tx: Tx,
  ids: readonly string[],
  start: string,
  end: string,
): Promise<{ corrected: Set<string>; review: Set<string> }> {
  const rows = await tx
    .select({
      personId: hrTimeCorrections.personId,
      date: hrTimeCorrections.localDate,
      status: hrTimeCorrections.status,
      step: hrTimeCorrections.step,
    })
    .from(hrTimeCorrections)
    .where(
      and(
        inArray(hrTimeCorrections.personId, [...ids]),
        gte(hrTimeCorrections.localDate, start),
        lte(hrTimeCorrections.localDate, end),
        inArray(hrTimeCorrections.status, ["applied", "pending"]),
      ),
    );
  const corrected = new Set<string>();
  const review = new Set<string>();
  for (const r of rows) {
    if (r.status === "applied") corrected.add(`${r.personId}:${r.date}`);
    else if (r.step === "manager") review.add(`${r.personId}:${r.date}`);
  }
  return { corrected, review };
}

/** The events of the days not closed, per person and day (one query). */
async function openDayEvents(
  tx: Tx,
  people: ReadonlyMap<string, PersonTime>,
  start: string,
  end: string,
): Promise<Map<string, HrTimeEventFact[]>> {
  const out = new Map<string, HrTimeEventFact[]>();
  const ids = [...people].filter(([, p]) => p.days.some((d) => !d.closed)).map(([id]) => id);
  if (ids.length === 0) return out;
  const rows = await tx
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
        inArray(hrTimeEvents.personId, ids),
        gte(hrTimeEvents.localDate, start),
        lte(hrTimeEvents.localDate, end),
      ),
    )
    .orderBy(
      asc(hrTimeEvents.personId),
      asc(hrTimeEvents.localDate),
      asc(hrTimeEvents.at),
      asc(hrTimeEvents.id),
    );
  for (const e of rows) {
    const key = `${e.personId}:${e.localDate}`;
    const list = out.get(key) ?? [];
    list.push({
      id: e.id,
      kind: e.kind,
      at: new Date(e.at).toISOString(),
      breakType: e.breakType,
      voids: e.voids,
    });
    out.set(key, list);
  }
  return out;
}

/**
 * `GET /hr/time/week` (D-33): the team's week at `now`. The caller holds the HR lens. `query.start` omitted = the
 * week of the organization's today.
 */
export async function weekView(tx: Tx, query: HrTimeWeekQuery, now: Date): Promise<HrTimeWeek> {
  const [settings] = await tx
    .select({ timeZone: hrSettings.timeZone, clockFrom: hrSettings.clockFrom })
    .from(hrSettings)
    .limit(1);
  const orgZone = settings?.timeZone ?? "UTC";
  const clockFrom = settings?.clockFrom ?? null;
  const today = localDateOf(now, orgZone);
  const start = query.start ?? weekStart(today);
  const days = weekDays(start);
  const end = days[6] ?? start;
  const nowIso = now.toISOString();

  const people = await weekPeople(tx, query, start, end);
  if (people.length === 0) return { start, today, days, rows: [] };
  const ids = people.map((p) => p.id);

  const facts = await loadTimeFacts(tx, {
    personIds: ids,
    from: start,
    to: end,
    cutoff: end,
    terms: new Map(),
  });
  const calendarIds = [...new Set([...facts.people.values()].map((p) => p.calendarId))]
    .filter((c): c is string => c !== null)
    .sort();
  const holidays = await holidayNames(tx, calendarIds, start, end);
  const leave = await leaveDays(tx, ids, facts.people, holidays, start, end);
  const marks = await correctionMarks(tx, ids, start, end);
  const weeklyOn = await weeklyMinutesOf(tx, ids);
  const openEvents = await openDayEvents(tx, facts.people, start, end);

  const rows: HrTimeWeekRow[] = [];
  for (const person of people) {
    const pt = facts.people.get(person.id);
    if (!pt) continue;
    const personToday = localDateOf(now, pt.timeZone);
    const yesterday = addDays(personToday, -1);
    const dayOf = new Map<string, HrTimeDay>(pt.days.map((d) => [d.date, d]));
    const holidayOf = pt.calendarId ? holidays.get(pt.calendarId) : undefined;
    const leaveOf = leave.get(person.id);
    const counts = (date: string) => pt.usesClock && clockFrom !== null && date >= clockFrom;

    // The live session: the newest open day that is today's, or yesterday's under 16 h (as the clock reads it).
    let liveDate: string | null = null;
    for (const date of [...days].reverse()) {
      const day = dayOf.get(date);
      if (!day || day.closed || date > personToday) continue;
      const derived = deriveDay(openEvents.get(`${person.id}:${date}`) ?? []);
      if (derived.status === "off") continue;
      const age =
        derived.openSince === null ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(derived.openSince);
      if (date >= personToday || (date >= yesterday && age <= OPEN_MAX_MS)) liveDate = date;
      break;
    }

    const cells: HrTimeCell[] = days.map((date) => {
      const employed = date >= person.startDate && (person.endDate === null || date <= person.endDate);
      const holiday = holidayOf?.get(date) ?? null;
      const dayLeave = leaveOf?.get(date) ?? null;
      const scheduled = employed && isScheduledDay(pt.schedule, date);
      const daily = scheduled ? expectedDailyMinutes(pt.schedule, weeklyOn(person.id, date)) : 0;
      const approvedHalves = dayLeave?.status === "approved" ? (dayLeave.half ? 1 : 2) : 0;
      const covered: 0 | 1 | 2 = holiday !== null ? 2 : approvedHalves;
      const expectedMinutes = covered === 2 ? 0 : covered === 1 ? daily - Math.floor(daily / 2) : daily;
      const day = dayOf.get(date) ?? null;
      const base = {
        date,
        expectedMinutes,
        leave: dayLeave,
        holiday,
        corrected: marks.corrected.has(`${person.id}:${date}`),
        review: marks.review.has(`${person.id}:${date}`),
      };

      if (date === liveDate) {
        const derived = deriveDay(openEvents.get(`${person.id}:${date}`) ?? [], { now: nowIso });
        return {
          ...base,
          state: derived.status === "on_break" ? "on_break_now" : "working_now",
          workedMinutes: Math.min(2880, Math.floor(derived.workedSeconds / 60)),
          anomalies: [],
        };
      }
      if (day !== null) {
        const open = !day.closed && deriveDay(openEvents.get(`${person.id}:${date}`) ?? []).status !== "off";
        const anomalies: HrTimeAnomalyCode[] = dayAnomalies({
          day,
          scheduled,
          coveredHalves: covered,
          rules: facts.rules,
        }).filter((a) => open || a !== "unclosed_day");
        return {
          ...base,
          state: open ? "missing_out" : "worked",
          workedMinutes: day.workedMinutes,
          anomalies,
        };
      }
      const past = date < personToday;
      const anomalies = past
        ? dayAnomalies({
            day: null,
            scheduled: scheduled && counts(date),
            coveredHalves: covered,
            rules: facts.rules,
          })
        : [];
      const state: HrTimeCell["state"] =
        holiday !== null
          ? "holiday"
          : dayLeave !== null && !dayLeave.half
            ? "leave"
            : !past
              ? "future"
              : anomalies.includes("no_entry")
                ? "no_entry"
                : "off";
      return { ...base, state, workedMinutes: null, anomalies };
    });

    const totalMinutes = cells.reduce((sum, c) => sum + (c.workedMinutes ?? 0), 0);
    const expectedMinutes = cells.reduce((sum, c) => sum + c.expectedMinutes, 0);
    const finished = end < localDateOf(now, pt.timeZone);
    const deviation =
      finished && expectedMinutes > 0 && pt.usesClock && clockFrom !== null && clockFrom <= start
        ? weekDeviation({ workedMinutes: totalMinutes, expectedMinutes, rules: facts.rules })
        : null;
    const row: HrTimeWeekRow = {
      personId: person.id,
      displayName: person.displayName.slice(0, 120),
      usesClock: pt.usesClock,
      cells,
      totalMinutes: Math.min(20_160, totalMinutes),
      expectedMinutes: Math.min(20_160, expectedMinutes),
      deviation,
    };
    if (query.only === "missing" && !cells.some((c) => c.state === "missing_out")) continue;
    if (query.only === "anomalies" && deviation === null && !cells.some((c) => c.anomalies.length > 0))
      continue;
    rows.push(row);
  }
  return { start, today, days, rows };
}
