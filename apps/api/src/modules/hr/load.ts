import {
  type FxQuote,
  HR_ENGINE_VERSION,
  type HrAdjustment,
  type HrCurrency,
  HrEngineInput,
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
  hrTerms,
  type Tx,
} from "@ocw/db";
import { and, asc, eq, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { toTerms } from "./terms";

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
 */
export async function loadEngineInput(
  tx: Tx,
  p: { period: string; quotes?: readonly FxQuote[]; routeIssues?: readonly HrRouteIssue[] },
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
        .select({ id: hrGroups.id, timePolicy: hrGroups.timePolicy, defaultRouteId: hrGroups.defaultRouteId })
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
      };
    }),
    groups: groups.map((g) => ({
      groupId: g.id,
      timePolicy: g.timePolicy,
      defaultRouteId: g.defaultRouteId,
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
