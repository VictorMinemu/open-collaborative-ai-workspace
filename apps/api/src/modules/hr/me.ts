import type { HrCurrency, HrMe, HrMyPayment, HrTerms } from "@ocw/contracts";
import { hrLedger, hrPayouts, hrPayRoutes, hrPeople, type Tx } from "@ocw/db";
import { and, eq, inArray, ne } from "drizzle-orm";
import { getPerson, hrToday } from "./people";
import { listTerms } from "./terms";

/**
 * Phase 07.19 (D-01, D-03, D-24; ADR-0054): My HR, the caller's own record. Everything here runs as the caller, never
 * under the HR lens: RLS returns only the person linked to their account and that person's terms, ledger lines and
 * payouts, so another person's data cannot leak even through a bug in a filter. A member without a record gets
 * `{ person: null }`. 07.21 (D-24, D-28): each payment carries its receipt state, and My HR whether it can be answered.
 */

/** How many payouts My HR lists (the contract's bound). */
export const MY_PAYMENTS_MAX = 24;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The terms row in force on `date` (the engine's rule): corrected rows drop out, the rest sort by effective date then
 * entry order, and the last one that started on or before `date` wins. Null when none has started yet. Code review
 * IN-01: the rows are sorted here (effective date, then entry instant, then id: the engine's `termsOrder`), so any
 * input order gives the same answer (the engine input lists them by id).
 */
export function termsInForce(terms: readonly HrTerms[], date: string): HrTerms | null {
  const corrected = new Set(terms.map((t) => t.corrects).filter((id): id is string => id !== null));
  const timeline = [...terms].sort(
    (a, b) =>
      cmp(a.effectiveFrom, b.effectiveFrom) ||
      Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
      cmp(a.id, b.id),
  );
  let found: HrTerms | null = null;
  for (const row of timeline) {
    if (corrected.has(row.id)) continue;
    if (row.effectiveFrom <= date) found = row;
  }
  return found;
}

/**
 * A person's live payouts (not void: a reopen voids the earlier confirmation's), newest period first, at most `limit`.
 * The period comes from the person's own confirmed ledger lines of the month, which they may read (the month itself is
 * the managers'); the route name from the routes every member reads.
 */
export async function personPayments(
  tx: Tx,
  personId: string,
  limit = MY_PAYMENTS_MAX,
): Promise<HrMyPayment[]> {
  const payouts = await tx
    .select({
      payoutId: hrPayouts.id,
      monthId: hrPayouts.monthId,
      routeName: hrPayRoutes.name,
      amountMinor: hrPayouts.amountMinor,
      currency: hrPayouts.currency,
      status: hrPayouts.status,
      paidAt: hrPayouts.paidAt,
      receiptStatus: hrPayouts.receiptStatus,
      receivedAt: hrPayouts.receivedAt,
      createdAt: hrPayouts.createdAt,
    })
    .from(hrPayouts)
    .innerJoin(hrPayRoutes, eq(hrPayRoutes.id, hrPayouts.routeId))
    .where(and(eq(hrPayouts.personId, personId), ne(hrPayouts.status, "void")));
  if (payouts.length === 0) return [];
  const monthIds = [...new Set(payouts.map((p) => p.monthId))];
  const periods = new Map(
    (
      await tx
        .selectDistinct({ monthId: hrLedger.monthId, period: hrLedger.period })
        .from(hrLedger)
        .where(
          and(
            eq(hrLedger.personId, personId),
            eq(hrLedger.stage, "confirmed"),
            inArray(hrLedger.monthId, monthIds),
          ),
        )
    ).map((r) => [r.monthId, r.period]),
  );
  const out: (HrMyPayment & { createdAt: string })[] = [];
  for (const p of payouts) {
    const period = periods.get(p.monthId);
    if (!period) continue; // A payout is always written with the month's confirmed lines; never guess a period.
    out.push({
      payoutId: p.payoutId,
      monthId: p.monthId,
      period,
      routeName: p.routeName,
      amountMinor: p.amountMinor,
      currency: p.currency as HrCurrency,
      status: p.status as HrMyPayment["status"],
      paidAt: p.paidAt === null ? null : new Date(p.paidAt).toISOString(),
      receiptStatus: p.receiptStatus,
      receivedAt: p.receivedAt === null ? null : new Date(p.receivedAt).toISOString(),
      createdAt: p.createdAt,
    });
  }
  out.sort(
    (a, b) =>
      b.period.localeCompare(a.period) ||
      Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      a.payoutId.localeCompare(b.payoutId),
  );
  return out.slice(0, limit).map(({ createdAt: _createdAt, ...payment }) => payment);
}

/**
 * 07.21 (D-24, D-28, PD-10): one of the caller's OWN payments with whether they may answer its receipt now: paid and
 * not yet received (unanswered, or a problem that may still become received). Only for the recipient's own record.
 */
export const withCanAnswer = (p: HrMyPayment): HrMyPayment => ({
  ...p,
  canAnswer: p.status === "paid" && p.receiptStatus !== "received",
});

/** `GET /hr/me`: the caller's own person, the terms in force today (HR time zone) and their last payments. */
export async function hrMe(tx: Tx, userId: string): Promise<HrMe> {
  const [mine] = await tx
    .select({ id: hrPeople.id })
    .from(hrPeople)
    .where(eq(hrPeople.userId, userId))
    .limit(1);
  const person = mine ? await getPerson(tx, mine.id) : null;
  if (!person) return { person: null, currentTerms: null, payments: [] };
  return {
    person,
    currentTerms: termsInForce(await listTerms(tx, person.id), await hrToday(tx)),
    payments: (await personPayments(tx, person.id)).map(withCanAnswer),
  };
}
