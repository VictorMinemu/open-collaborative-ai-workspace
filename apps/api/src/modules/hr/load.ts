import {
  type FxQuote,
  HR_ENGINE_VERSION,
  type HrAdjustment,
  type HrCurrency,
  type HrEngineCalendar,
  HrEngineInput,
  type HrEnginePerson,
  type HrEngineRoute,
  type HrMonthlyInputs,
  type HrRaiseRule,
  type HrRouteIssue,
  periodBounds,
} from "@ocw/contracts";
import {
  hrGroups,
  hrLedger,
  hrMonthlyInputs,
  hrPayRoutes,
  hrPeople,
  hrPersonGroups,
  hrRaiseRules,
  hrSettings,
  hrTerms,
  type Tx,
} from "@ocw/db";
import { and, asc, eq, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { toTerms } from "./terms";
import { loadTimeFacts, type TimeFacts } from "./time-load";

/**
 * Phase 07.19 (D-22, D-27, PD-04 … PD-06, PD-11, Pitfall 6; ADR-0054): the stored facts of one period as the engine's
 * input, read in the build job's user-less transaction (the tenant's RLS only). Only engine facts go in: no clock, no
 * row order, no timestamps beyond the terms' and rules' own `createdAt` (the engine's tie-break), and every array is
 * sorted by id, so the snapshot recomputes bit for bit.
 *
 * - People: not onboarding, started on or before the period's last day and not ended before its first (a person who
 *   left during the period is still paid for the days worked).
 * - Terms: every row effective on or before the period's last day (the engine reads the timeline).
 * - Raise rules: the person's own and their groups', with disabled and superseded rows resolved away (PD-04).
 * - Inputs and `agreed` adjustments of the period only; non-archived routes with their payer and intermediary.
 * - `quotes` and `routeIssues`: the month's frozen FX quotes and the routes left without one and why (`monthQuotes`,
 *   07.19-11), passed in by the build; none by default.
 *
 * Phase 07.20 (D-25, D-31, D-40, PD-02, PD-16 … PD-19, PD-31; ADR-0055): with a `timeCutoff` (the build's min(period
 * end, organization yesterday); Confirm passes the snapshot's own, the agent the asker's yesterday) AND
 * `hr_settings.clock_from` set on or before the period's last day, the time facts join the snapshot (`time-load.ts`):
 * `timeCutoff`, `timeFrom` (when counting starts inside the period), `timeRules`, the calendars people name, each
 * group's `schedule`, and per person `time` (people who use the clock), `absenceDays` (when any) and `calendarId` (when
 * one applies to such a person). Never a `null` and never an empty list, so a person without time facts, a month built
 * without a cutoff (every 07.19 snapshot) and an organization that has not started counting snapshot exactly as in
 * 07.19, and the Confirm of such a month still matches its hash.
 */
export async function loadEngineInput(
  tx: Tx,
  p: {
    period: string;
    quotes?: readonly FxQuote[];
    routeIssues?: readonly HrRouteIssue[];
    timeCutoff?: string;
  },
): Promise<HrEngineInput> {
  const { first, last } = periodBounds(p.period);
  const people = await tx
    .select({ id: hrPeople.id, startDate: hrPeople.startDate, endDate: hrPeople.endDate })
    .from(hrPeople)
    .where(
      and(
        ne(hrPeople.status, "onboarding"),
        lte(hrPeople.startDate, last),
        or(isNull(hrPeople.endDate), gte(hrPeople.endDate, first)),
      ),
    )
    .orderBy(asc(hrPeople.id));
  const ids = people.map((r) => r.id);

  const memberships = ids.length
    ? await tx
        .select({ personId: hrPersonGroups.personId, groupId: hrPersonGroups.groupId })
        .from(hrPersonGroups)
        .where(inArray(hrPersonGroups.personId, ids))
    : [];
  const groupsOf = groupBy(
    memberships,
    (m) => m.personId,
    (m) => m.groupId,
  );
  const groupIds = [...new Set(memberships.map((m) => m.groupId))].sort();
  const groups = groupIds.length
    ? await tx
        .select({
          id: hrGroups.id,
          timePolicy: hrGroups.timePolicy,
          defaultRouteId: hrGroups.defaultRouteId,
          workDays: hrGroups.workDays,
          dailyMinutes: hrGroups.dailyMinutes,
        })
        .from(hrGroups)
        .where(inArray(hrGroups.id, groupIds))
        .orderBy(asc(hrGroups.id))
    : [];

  const terms = ids.length
    ? await tx
        .select()
        .from(hrTerms)
        .where(and(inArray(hrTerms.personId, ids), lte(hrTerms.effectiveFrom, last)))
        .orderBy(asc(hrTerms.id))
    : [];
  const termsOf = groupBy(terms, (t) => t.personId, toTerms);

  const ruleRows = ids.length
    ? await tx
        .select()
        .from(hrRaiseRules)
        .where(
          or(
            inArray(hrRaiseRules.personId, ids),
            ...(groupIds.length ? [inArray(hrRaiseRules.groupId, groupIds)] : []),
          ),
        )
        .orderBy(asc(hrRaiseRules.id))
    : [];
  const superseded = new Set(ruleRows.map((r) => r.supersedes).filter((id): id is string => id !== null));
  const rules = ruleRows.filter((r) => !r.disabled && !superseded.has(r.id)).map(toRule);

  const inputRows = ids.length
    ? await tx
        .select()
        .from(hrMonthlyInputs)
        .where(and(eq(hrMonthlyInputs.period, p.period), inArray(hrMonthlyInputs.personId, ids)))
    : [];
  const inputsOf = new Map(inputRows.map((r) => [r.personId, toInputs(r)]));

  const adjustmentRows = ids.length
    ? await tx
        .select()
        .from(hrLedger)
        .where(
          and(
            eq(hrLedger.stage, "agreed"),
            eq(hrLedger.period, p.period),
            inArray(hrLedger.personId, ids),
            inArray(hrLedger.kind, ["adjustment", "bonus", "deduction"]),
          ),
        )
        .orderBy(asc(hrLedger.id))
    : [];
  const adjustmentsOf = groupBy(
    adjustmentRows.filter((r) => r.personId !== null),
    (r) => r.personId as string,
    toAdjustment,
  );

  const routes = await tx
    .select()
    .from(hrPayRoutes)
    .where(isNull(hrPayRoutes.archivedAt))
    .orderBy(asc(hrPayRoutes.id));

  // 07.20 (PD-18, PD-31): time facts only with a cutoff, and only once a manager started counting.
  let time: { cutoff: string; clockFrom: string; facts: TimeFacts } | null = null;
  if (p.timeCutoff !== undefined) {
    const [settings] = await tx.select({ clockFrom: hrSettings.clockFrom }).from(hrSettings).limit(1);
    const clockFrom = settings?.clockFrom ?? null;
    if (clockFrom !== null && clockFrom <= last) {
      const facts = await loadTimeFacts(tx, {
        personIds: ids,
        from: first,
        to: last,
        cutoff: p.timeCutoff,
        clockFrom,
        terms: termsOf,
      });
      time = { cutoff: p.timeCutoff, clockFrom, facts };
    }
  }
  const timeKeys = new Map<string, TimeKeys>();
  for (const id of ids) {
    const keys = timeKeysOf(time?.facts, id);
    if (keys) timeKeys.set(id, keys);
  }
  const named = new Set([...timeKeys.values()].map((k) => k.calendarId).filter((c): c is string => !!c));
  const calendars: HrEngineCalendar[] = [...(time?.facts.holidays ?? [])]
    .filter(([calendarId, dates]) => named.has(calendarId) && dates.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([calendarId, dates]) => ({ calendarId, dates: [...dates] }));

  return HrEngineInput.parse({
    engineVersion: HR_ENGINE_VERSION,
    period: p.period,
    people: people.map((person) => {
      const own = groupsOf.get(person.id) ?? [];
      const mine = new Set(own);
      return {
        personId: person.id,
        startDate: person.startDate,
        endDate: person.endDate,
        groupIds: [...own].sort(),
        terms: termsOf.get(person.id) ?? [],
        rules: rules.filter(
          (r) =>
            r.personId === person.id || (r.groupId !== null && r.personId === null && mine.has(r.groupId)),
        ),
        inputs: inputsOf.get(person.id) ?? null,
        adjustments: adjustmentsOf.get(person.id) ?? [],
        ...timeKeys.get(person.id),
      };
    }),
    groups: groups.map((g) => ({
      groupId: g.id,
      timePolicy: g.timePolicy,
      defaultRouteId: g.defaultRouteId,
      // 07.20 (D-23, PD-16): the group's working week, only in a snapshot with time facts.
      ...(time
        ? { schedule: { workDays: [...g.workDays].sort((a, b) => a - b), dailyMinutes: g.dailyMinutes } }
        : {}),
    })),
    routes: routes.map(
      (r): HrEngineRoute => ({
        routeId: r.id,
        kind: r.kind,
        payCurrency: r.payCurrency as HrCurrency,
        fundingCurrency: (r.fundingCurrency as HrCurrency | null) ?? null,
        fxSource: r.fxSource ?? null,
        commissionPercent: r.commissionPercent ?? "0",
        commissionFixedMinor: r.commissionFixedMinor ?? 0,
        payerUserId: r.payerUserId ?? null,
        intermediaryUserId: r.intermediaryUserId ?? null,
      }),
    ),
    quotes: [...(p.quotes ?? [])],
    // Only when the build found any, so a month without FX trouble keeps the plain snapshot shape.
    ...(p.routeIssues?.length ? { routeIssues: [...p.routeIssues] } : {}),
    ...(time
      ? {
          timeCutoff: time.cutoff,
          ...(time.clockFrom > first ? { timeFrom: time.clockFrom } : {}),
          timeRules: time.facts.rules,
          ...(calendars.length ? { calendars } : {}),
        }
      : {}),
  });
}

type TimeKeys = Pick<HrEnginePerson, "time" | "absenceDays" | "calendarId">;

/**
 * PD-02: a person's time keys, only those that carry information: `time` for someone who uses the clock (even with no
 * day yet), `absenceDays` when any, and `calendarId` when such a person has one. Null for everyone else.
 */
function timeKeysOf(facts: TimeFacts | undefined, personId: string): TimeKeys | null {
  const pt = facts?.people.get(personId);
  if (!pt) return null;
  const absent = pt.absenceDays.length === 0;
  if (!pt.usesClock && absent) return null;
  return {
    ...(pt.usesClock ? { time: { days: pt.days } } : {}),
    ...(absent ? {} : { absenceDays: pt.absenceDays }),
    ...(pt.calendarId !== null ? { calendarId: pt.calendarId } : {}),
  };
}

function groupBy<R, V>(rows: readonly R[], key: (r: R) => string, value: (r: R) => V): Map<string, V[]> {
  const out = new Map<string, V[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(value(r));
    else out.set(k, [value(r)]);
  }
  return out;
}

function toRule(r: typeof hrRaiseRules.$inferSelect): HrRaiseRule {
  return {
    id: r.id,
    personId: r.personId,
    groupId: r.groupId,
    kind: r.kind,
    months: r.months,
    onDate: r.onDate,
    amountMinor: r.amountMinor,
    deltaMinor: r.deltaMinor,
    currency: r.currency as HrCurrency,
    levelName: r.levelName,
    requiresApproval: r.requiresApproval,
    supersedes: r.supersedes,
    disabled: r.disabled,
    createdAt: new Date(r.createdAt).toISOString(),
  };
}

function toInputs(r: typeof hrMonthlyInputs.$inferSelect): HrMonthlyInputs {
  // The jsonb columns hold what `HrInputsPut` accepted; the engine's schema re-validates them.
  return {
    personId: r.personId,
    period: r.period,
    days: r.days as HrMonthlyInputs["days"],
    hours: r.hours as HrMonthlyInputs["hours"],
    units: r.units as HrMonthlyInputs["units"],
    absences: r.absences as HrMonthlyInputs["absences"],
    missedDays: r.missedDays,
    invoice:
      r.invoiceMinor !== null && r.invoiceCurrency !== null
        ? {
            amountMinor: r.invoiceMinor,
            currency: r.invoiceCurrency as HrCurrency,
            attachmentId: r.invoiceAttachmentId,
            note: r.invoiceNote ?? "",
          }
        : null,
  };
}

function toAdjustment(r: typeof hrLedger.$inferSelect): HrAdjustment {
  return {
    id: r.id,
    personId: r.personId as string,
    period: r.period,
    kind: r.kind as HrAdjustment["kind"],
    amountMinor: r.amountMinor,
    currency: r.currency as HrCurrency,
    reason: (r.reason ?? r.breakdown).slice(0, 120),
    correctsMonthId: r.correctsMonthId,
  };
}
