import {
  addMonthsClamped,
  type HrGroup,
  type HrPerson,
  type HrRouteKind,
  type HrTerms,
  type HrTermsBasis,
} from "@ocw/contracts";

/**
 * 07.19 (D-03, PD-04; display only): which terms row a person is on today and which route pays them, by the same
 * rules as the engine (rows not corrected, ordered by effective date then creation; the terms' route, else the first
 * of the person's groups, by id, that has a default route). The API and the engine remain the authority on pay.
 */

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The engine's order of terms rows: effective date, then creation, then id. */
export function termsOrder(a: HrTerms, b: HrTerms): number {
  return (
    cmp(a.effectiveFrom, b.effectiveFrom) ||
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    cmp(a.id, b.id)
  );
}

/** Ids of rows another row corrects (they no longer count). */
export function correctedIds(terms: readonly HrTerms[]): Set<string> {
  return new Set(terms.map((t) => t.corrects).filter((id): id is string => id !== null));
}

/** The latest row in force on `today` among rows not corrected; null when none started yet. */
export function currentTermsOf(terms: readonly HrTerms[], today: string): HrTerms | null {
  const corrected = correctedIds(terms);
  const live = terms.filter((t) => !corrected.has(t.id) && t.effectiveFrom <= today).sort(termsOrder);
  return live.at(-1) ?? null;
}

/** The route paying a person on these terms: the terms' own, else the first group (by id) with a default route. */
export function routeIdOf(
  terms: Pick<HrTerms, "routeId"> | null,
  groupIds: readonly string[],
  groups: readonly HrGroup[],
): string | null {
  if (terms?.routeId) return terms.routeId;
  const byId = new Map(groups.map((g) => [g.id, g]));
  for (const id of [...groupIds].sort(cmp)) {
    const route = byId.get(id)?.defaultRouteId;
    if (route) return route;
  }
  return null;
}

/** Today's calendar day in the browser's zone, as `YYYY-MM-DD`. */
export function todayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** The first day of the month after `today` (the default date of a scheduled change). */
export function firstOfNextMonth(today: string): string {
  return `${addMonthsClamped(today, 1).slice(0, 7)}-01`;
}

const STATUS: Record<HrPerson["status"], string> = {
  onboarding: "Onboarding",
  active: "Active",
  left: "Left",
};

export function personStatusLabel(status: HrPerson["status"]): string {
  return STATUS[status];
}

const BASIS_NAME: Record<HrTermsBasis, string> = {
  monthly: "Monthly",
  daily: "Daily",
  hourly: "Hourly",
  per_unit: "Per unit",
  invoice: "By invoice",
};

/** "Monthly", "Per unit", "By invoice" (a column or a select option). */
export function basisName(basis: HrTermsBasis): string {
  return BASIS_NAME[basis];
}

/**
 * Which month inputs a person needs (D-06, D-22, PD-05): their terms' basis when paid by day, hour, unit or invoice,
 * "invoice" for someone without terms on an invoice route, none for monthly pay.
 */
export function inputsKindOf(
  basis: HrTermsBasis | null,
  routeKind: HrRouteKind | null,
): Exclude<HrTermsBasis, "monthly"> | null {
  if (basis !== null) return basis === "monthly" ? null : basis;
  return routeKind === "invoice" ? "invoice" : null;
}
