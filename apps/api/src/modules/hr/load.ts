import {
  addDays,
  type FxQuote,
  HR_ENGINE_VERSION,
  type HrAdjustment,
  type HrCurrency,
  type HrEngineCalendar,
  HrEngineInput,
  type HrEngineRoute,
  type HrMonthlyInputs,
  type HrRaiseRule,
  type HrRouteIssue,
  type HrTerms,
  type HrTimeRules,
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
import { loadTimeFacts, type PersonTimeKeys, personTimeKeys, type TimeFacts } from "./time-load";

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
 * end, organization yesterday); Confirm passes the snapshot's own, the agent the asker's yesterday) the time facts join
 * the snapshot (`loadTimeSnapshot`): `timeCutoff`, each group's `schedule`, the calendars people name, and per person
 * `absenceDays` (when any) and `calendarId` (when it matters). Review HI-03: approved absences and holidays are not
 * clock data, so they reach pay whether or not the clock counts; only once `hr_settings.clock_from` is set on or before
 * the period's last day do `timeRules`, `timeFrom` (when counting starts inside the period) and per person `time` (people
 * who use the clock, with their own start, HI-01) join. Never a `null` and never an empty list, so a month built
 * without a cutoff (every 07.19 snapshot) snapshots exactly as in 07.19 and the Confirm of such a month still matches
 * its hash; a month built with a cutoff can later be reconciled (an absence decided after the build, the tail after
 * the cutoff, CR-01).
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

  // 07.20 (PD-18, PD-31): time facts only with a cutoff. Review HI-03: approved absences and holidays join whenever
  // there is one; only clock days wait until a manager started counting (`clock_from` on or before the last day).
  let time: (TimeSnapshot & { cutoff: string }) | null = null;
  if (p.timeCutoff !== undefined) {
    const [settings] = await tx.select({ clockFrom: hrSettings.clockFrom }).from(hrSettings).limit(1);
    const clockFrom = settings?.clockFrom ?? null;
    const snapshot = await loadTimeSnapshot(tx, {
      personIds: ids,
      period: p.period,
      cutoff: p.timeCutoff,
      clockFrom: clockFrom !== null && clockFrom <= last ? clockFrom : null,
      terms: termsOf,
    });
    time = { ...snapshot, cutoff: p.timeCutoff };
  }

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
        ...time?.keys.get(person.id),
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
          ...(time.timeFrom !== undefined ? { timeFrom: time.timeFrom } : {}),
          ...(time.timeRules !== undefined ? { timeRules: time.timeRules } : {}),
          ...(time.calendars.length ? { calendars: time.calendars } : {}),
        }
      : {}),
  });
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

/** Review HI-03: the time part of a snapshot (see `loadTimeSnapshot`). */
export interface TimeSnapshot {
  /** Each person's time keys (`personTimeKeys`); people without any are absent. */
  keys: Map<string, PersonTimeKeys>;
  /** The calendars the keys name, with their live holidays inside the period (only those with any). */
  calendars: HrEngineCalendar[];
  /** Present only while the clock counts (it marks a counting snapshot for the reconciliation). */
  timeRules?: HrTimeRules;
  /** When the clock starts counting inside the period. */
  timeFrom?: string;
}

/**
 * 07.20 (D-25, D-31, PD-02, PD-31), reviews HI-01 and HI-03: the time keys of `personIds` for `period`. `clockFrom` null
 * = the organization's clock does not count for the period: approved absence days and holidays still load (they are
 * not clock data), clock days and `time` do not. The month build passes `hr_settings.clock_from` (when on or before the
 * period's last day); the reconciliation passes the confirmed snapshot's own start, so a later `clock_from` never
 * reopens a month confirmed before counting started.
 */
export async function loadTimeSnapshot(
  tx: Tx,
  p: {
    personIds: readonly string[];
    period: string;
    cutoff: string;
    clockFrom: string | null;
    terms: ReadonlyMap<string, readonly HrTerms[]>;
  },
): Promise<TimeSnapshot & { facts: TimeFacts }> {
  const { first, last } = periodBounds(p.period);
  const counting = p.clockFrom !== null;
  const facts = await loadTimeFacts(tx, {
    personIds: p.personIds,
    from: first,
    to: last,
    // Not counting: a cutoff before the period, so no clock day is read.
    cutoff: counting ? p.cutoff : addDays(first, -1),
    clockFrom: p.clockFrom,
    terms: p.terms,
  });
  const floor = p.clockFrom === null ? null : p.clockFrom > first ? p.clockFrom : first;
  const keys = new Map<string, PersonTimeKeys>();
  for (const id of p.personIds) {
    const k = personTimeKeys(facts.people.get(id), { floor, holidays: facts.holidays });
    if (k) keys.set(id, k);
  }
  const named = new Set([...keys.values()].map((k) => k.calendarId).filter((c): c is string => !!c));
  const calendars: HrEngineCalendar[] = [...facts.holidays]
    .filter(([calendarId, dates]) => named.has(calendarId) && dates.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([calendarId, dates]) => ({ calendarId, dates: [...dates] }));
  return {
    facts,
    keys,
    calendars,
    ...(counting ? { timeRules: facts.rules } : {}),
    ...(floor !== null && floor > first ? { timeFrom: floor } : {}),
  };
}
