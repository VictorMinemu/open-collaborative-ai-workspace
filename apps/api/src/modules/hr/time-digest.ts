import {
  addDays,
  dayAnomalies,
  deriveDay,
  expectedDailyMinutes,
  HR_OPEN_SESSION_MAX_HOURS,
  type HrTimeAnomalyCode,
  type HrTimeEventFact,
  type HrTimeRules,
  isoWeekday,
  isScheduledDay,
  weekDays,
  weekDeviation,
  weekStart,
} from "@ocw/contracts";
import {
  hrAbsencePolicies,
  hrGroups,
  hrPeople,
  hrPersonGroups,
  type hrSettings,
  hrTerms,
  hrTimeEvents,
  type Tx,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { loadTimeFacts, type PersonTime } from "./time-load";
import { localDateOf } from "./time-zone";

/**
 * Phase 07.20 (D-03, D-24, PD-21, PD-27, PD-31; ADR-0055): what the HR agent tells the managers each morning. Read in
 * the caller's user-less tenant transaction (the tick and the `anomaly_digest` step), so RLS decides what is seen.
 *
 * - People: active, with an account (D-01: only they clock), employed on the day, not on invoice terms that day.
 * - Yesterday (organization-local, and ended in the person's zone): `dayAnomalies` over the same facts the month uses
 *   (`loadTimeFacts`: schedule, calendar, approved absences, holidays). A day left open counts as `unclosed_day` only
 *   when the open session is older than 16 h at `now` (PD-04: a night shift is still live). PD-31: `no_entry` only
 *   from `clock_from` on (never while it is null); a day with taps is judged whatever `clock_from` says.
 * - Mondays (organization-local): last ISO week (Mon … Sun = yesterday), whole, `weekDeviation` of the worked
 *   minutes against the expected (scheduled employed days minus holidays and approved absences), only when counting
 *   started on or before that Monday (PD-31). Partial weeks are never judged.
 *
 * Items come sorted: the day's (by name, id, code order), then the week's (by name, id).
 */

const OPEN_MAX_MS = HR_OPEN_SESSION_MAX_HOURS * 3_600_000;
const CODE_ORDER: readonly HrTimeAnomalyCode[] = [
  "no_entry",
  "unclosed_day",
  "long_day",
  "long_break",
  "invalid_sequence",
  "hours_over",
  "hours_under",
];

export interface DigestItem {
  personId: string;
  displayName: string;
  code: HrTimeAnomalyCode;
  /** The week's worked and expected minutes (`hours_over` / `hours_under` only). */
  workedMinutes?: number;
  expectedMinutes?: number;
}

export interface DailyDigest {
  /** The organization-local day the digest is about (yesterday at `now`). */
  date: string;
  /** Whether last week was judged (an organization-local Monday). */
  weekly: boolean;
  rules: HrTimeRules;
  items: DigestItem[];
}

type DigestSettings = Pick<typeof hrSettings.$inferSelect, "timeZone" | "clockFrom">;

interface DigestPerson {
  id: string;
  displayName: string;
  startDate: string;
  endDate: string | null;
}

/** Each person's terms in force on a day: weekly minutes (PD-16) and whether they are invoice terms. */
async function termsOf(
  tx: Tx,
  ids: readonly string[],
): Promise<(personId: string, date: string) => { basis: string; weeklyMinutes: number | null } | null> {
  const rows = await tx
    .select({
      id: hrTerms.id,
      personId: hrTerms.personId,
      effectiveFrom: hrTerms.effectiveFrom,
      basis: hrTerms.basis,
      weeklyMinutes: hrTerms.weeklyMinutes,
      corrects: hrTerms.corrects,
    })
    .from(hrTerms)
    .where(inArray(hrTerms.personId, [...ids]))
    .orderBy(desc(hrTerms.effectiveFrom), desc(hrTerms.createdAt), desc(hrTerms.id));
  const corrected = new Set(rows.map((r) => r.corrects).filter((id): id is string => id !== null));
  const byPerson = new Map<string, typeof rows>();
  for (const r of rows) {
    if (corrected.has(r.id)) continue;
    byPerson.set(r.personId, [...(byPerson.get(r.personId) ?? []), r]);
  }
  return (personId, date) => byPerson.get(personId)?.find((t) => t.effectiveFrom <= date) ?? null;
}

/** The events of the people's open days on `date` (one query), to tell a live session from a day left open. */
async function openDayEvents(
  tx: Tx,
  people: ReadonlyMap<string, PersonTime>,
  date: string,
): Promise<Map<string, HrTimeEventFact[]>> {
  const out = new Map<string, HrTimeEventFact[]>();
  const ids = [...people]
    .filter(([, p]) => p.days.some((d) => d.date === date && !d.closed))
    .map(([id]) => id);
  if (ids.length === 0) return out;
  const rows = await tx
    .select({
      personId: hrTimeEvents.personId,
      id: hrTimeEvents.id,
      kind: hrTimeEvents.kind,
      at: hrTimeEvents.at,
      breakType: hrTimeEvents.breakType,
      voids: hrTimeEvents.voids,
    })
    .from(hrTimeEvents)
    .where(and(inArray(hrTimeEvents.personId, ids), eq(hrTimeEvents.localDate, date)))
    .orderBy(asc(hrTimeEvents.personId), asc(hrTimeEvents.at), asc(hrTimeEvents.id));
  for (const e of rows) {
    const list = out.get(e.personId) ?? [];
    list.push({
      id: e.id,
      kind: e.kind,
      at: new Date(e.at).toISOString(),
      breakType: e.breakType,
      voids: e.voids,
    });
    out.set(e.personId, list);
  }
  return out;
}

/** How much of `date` a holiday of the person's calendar or an approved absence covers (2 = the whole day). */
function coveredHalves(
  pt: PersonTime,
  holidays: ReadonlyMap<string, readonly string[]>,
  date: string,
): 0 | 1 | 2 {
  if (pt.calendarId !== null && (holidays.get(pt.calendarId) ?? []).includes(date)) return 2;
  const absence = pt.absenceDays.find((a) => a.date === date);
  if (!absence) return 0;
  return absence.half ? 1 : 2;
}

const byNameThenId = (a: DigestItem, b: DigestItem) =>
  a.displayName.localeCompare(b.displayName, "en") ||
  (a.personId < b.personId ? -1 : a.personId > b.personId ? 1 : 0) ||
  CODE_ORDER.indexOf(a.code) - CODE_ORDER.indexOf(b.code);

/** D-03, D-24: yesterday's time oddities and, on Mondays, last week's deviations (see the file comment). */
export async function dailyDigest(tx: Tx, settings: DigestSettings, now: Date): Promise<DailyDigest> {
  const today = localDateOf(now, settings.timeZone);
  const date = addDays(today, -1);
  const weekly = isoWeekday(today) === 1;
  const monday = weekStart(date);
  const clockFrom = settings.clockFrom;

  const people: DigestPerson[] = await tx
    .select({
      id: hrPeople.id,
      displayName: hrPeople.displayName,
      startDate: hrPeople.startDate,
      endDate: hrPeople.endDate,
    })
    .from(hrPeople)
    .where(and(eq(hrPeople.status, "active"), isNotNull(hrPeople.userId)))
    .orderBy(asc(hrPeople.id));
  const ids = people.map((p) => p.id);
  const facts = await loadTimeFacts(tx, {
    personIds: ids,
    from: weekly ? monday : date,
    to: date,
    cutoff: date,
    terms: new Map(),
  });
  if (ids.length === 0) return { date, weekly, rules: facts.rules, items: [] };
  const termsOn = await termsOf(tx, ids);
  const openEvents = await openDayEvents(tx, facts.people, date);
  const employedOn = (p: DigestPerson, d: string) =>
    p.startDate <= d && (p.endDate === null || d <= p.endDate);

  const dayItems: DigestItem[] = [];
  const weekItems: DigestItem[] = [];
  for (const person of people) {
    const pt = facts.people.get(person.id);
    if (!pt || !employedOn(person, date)) continue;
    if (termsOn(person.id, date)?.basis === "invoice") continue;
    // The day must be over where the person is (a zone behind the organization's is still living it).
    if (localDateOf(now, pt.timeZone) <= date) continue;

    const day = pt.days.find((d) => d.date === date) ?? null;
    const counts = clockFrom !== null && date >= clockFrom;
    const codes = dayAnomalies({
      day,
      scheduled: isScheduledDay(pt.schedule, date) && (day !== null || counts),
      coveredHalves: coveredHalves(pt, facts.holidays, date),
      rules: facts.rules,
    }).filter((code) => {
      if (code !== "unclosed_day") return true;
      const derived = deriveDay(openEvents.get(person.id) ?? []);
      if (derived.status === "off" || derived.openSince === null) return false;
      return now.getTime() - Date.parse(derived.openSince) > OPEN_MAX_MS;
    });
    for (const code of codes) dayItems.push({ personId: person.id, displayName: person.displayName, code });

    if (!weekly || clockFrom === null || clockFrom > monday) continue;
    let expected = 0;
    for (const d of weekDays(monday)) {
      if (!employedOn(person, d) || !isScheduledDay(pt.schedule, d)) continue;
      const daily = expectedDailyMinutes(pt.schedule, termsOn(person.id, d)?.weeklyMinutes ?? null);
      const covered = coveredHalves(pt, facts.holidays, d);
      expected += covered === 2 ? 0 : covered === 1 ? daily - Math.floor(daily / 2) : daily;
    }
    if (expected <= 0) continue;
    const worked = pt.days
      .filter((d) => d.date >= monday && d.date <= date)
      .reduce((s, d) => s + d.workedMinutes, 0);
    const deviation = weekDeviation({ workedMinutes: worked, expectedMinutes: expected, rules: facts.rules });
    if (deviation)
      weekItems.push({
        personId: person.id,
        displayName: person.displayName,
        code: deviation,
        workedMinutes: worked,
        expectedMinutes: expected,
      });
  }
  return {
    date,
    weekly,
    rules: facts.rules,
    items: [...dayItems.sort(byNameThenId), ...weekItems.sort(byNameThenId)],
  };
}

// ── Missing vacation allowances (D-41, PD-13) ──────────────────────────────────────────────────────────────────────

export interface UnsetPolicy {
  groupId: string;
  groupName: string;
}

/**
 * D-41, PD-13: the live groups with active people whose vacation allowance is not set: the group's own vacation row
 * when it has one (PD-13: it wins over the organization's), else the organization's row, has no allowance, or neither
 * exists. Groups by id. Nothing is ever filled in: the caller asks the managers.
 */
export async function unsetVacationPolicies(tx: Tx): Promise<UnsetPolicy[]> {
  const groups = await tx
    .selectDistinct({ id: hrGroups.id, name: hrGroups.name })
    .from(hrGroups)
    .innerJoin(hrPersonGroups, eq(hrPersonGroups.groupId, hrGroups.id))
    .innerJoin(hrPeople, eq(hrPeople.id, hrPersonGroups.personId))
    .where(and(isNull(hrGroups.archivedAt), eq(hrPeople.status, "active")))
    .orderBy(asc(hrGroups.id));
  if (groups.length === 0) return [];
  const policies = await tx
    .select({ groupId: hrAbsencePolicies.groupId, days: hrAbsencePolicies.daysPerYearHalves })
    .from(hrAbsencePolicies)
    .where(eq(hrAbsencePolicies.typeKey, "vacation"));
  const org = policies.find((r) => r.groupId === null);
  return groups
    .filter((g) => {
      const own = policies.find((r) => r.groupId === g.id);
      return (own ?? org)?.days == null;
    })
    .map((g) => ({ groupId: g.id, groupName: g.name }));
}
