import type { HrPersonListItem, HrTerms } from "@ocw/contracts";
import { hrTerms, type Tx } from "@ocw/db";
import { asc } from "drizzle-orm";
import { termsInForce } from "./me";
import { hrToday, listPeople, onboardingSummaries } from "./people";
import { toTerms } from "./terms";

/**
 * Phase 07.19-18 (D-02, D-03): the People directory in one request. Every person the transaction may read (a manager
 * under the HR lens: everyone) with the terms row in force today and the next scheduled one, from ONE read of the terms
 * table. "In force" is the engine's rule (`termsInForce`): corrected rows drop out and the latest row that started on
 * or before today, in entry order, wins. "Next" is the earliest live row that starts after today.
 */

/** The earliest live row starting after `date`, in the engine's order; null when nothing is scheduled. */
export function termsNext(terms: readonly HrTerms[], date: string): HrTerms | null {
  const corrected = new Set(terms.map((t) => t.corrects).filter((id): id is string => id !== null));
  return terms.find((t) => !corrected.has(t.id) && t.effectiveFrom > date) ?? null;
}

export async function listPeopleWithTerms(tx: Tx): Promise<HrPersonListItem[]> {
  const people = await listPeople(tx);
  if (people.length === 0) return [];
  const rows = await tx
    .select()
    .from(hrTerms)
    .orderBy(asc(hrTerms.effectiveFrom), asc(hrTerms.createdAt), asc(hrTerms.id));
  const byPerson = new Map<string, HrTerms[]>();
  for (const r of rows) {
    const list = byPerson.get(r.personId);
    if (list) list.push(toTerms(r));
    else byPerson.set(r.personId, [toTerms(r)]);
  }
  const today = await hrToday(tx);
  // 07.21-12 (PD-06): the managers' onboarding column (this list is the managers' route only).
  const onboarding = await onboardingSummaries(
    tx,
    people.map((p) => p.id),
  );
  return people.map((p) => {
    const terms = byPerson.get(p.id) ?? [];
    const summary = onboarding.get(p.id);
    return {
      ...p,
      currentTerms: termsInForce(terms, today),
      nextTerms: termsNext(terms, today),
      ...(summary ? { onboarding: summary } : {}),
    };
  });
}
