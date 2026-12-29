import type { PersonTour, TourState } from "@ocw/contracts";
import { personPreferences, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";

/**
 * Phase 35 (D-11, POS-07): the guided tour's per-person state, the server fact behind "never again automatically" and
 * "carries across devices". Two nullable columns on the person's own `app.person_preferences` row in this organization
 * (tenant isolation plus the RESTRICTIVE owner backstop), set together. A walkthrough marker, not a sensitive action:
 * it is never audited and never logged (35-RESEARCH A4).
 */

/** The person's tour state in the transaction's organization, null when the row or the state is missing. */
export async function personTour(tx: Tx, userId: string): Promise<PersonTour | null> {
  const [row] = await tx
    .select({ state: personPreferences.tourState, at: personPreferences.tourAt })
    .from(personPreferences)
    .where(eq(personPreferences.userId, userId))
    .limit(1);
  if (!row?.state || !row.at) return null;
  return { state: row.state, at: new Date(row.at).toISOString() };
}

/**
 * Upserts the tour state on the person's row in the transaction's organization; the last write wins and moves `at`.
 * Touches only the tour columns and `updated_at`: the zone and the digest settings stay as they were.
 */
export async function setPersonTour(
  tx: Tx,
  input: { userId: string; organizationId: string; state: TourState },
): Promise<void> {
  const { organizationId } = tenantOf(tx);
  if (organizationId !== input.organizationId) {
    throw new Error("setPersonTour: the organization is not the transaction's");
  }
  const now = new Date().toISOString();
  await tx
    .insert(personPreferences)
    .values({ organizationId, userId: input.userId, tourState: input.state, tourAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: [personPreferences.organizationId, personPreferences.userId],
      set: { tourState: input.state, tourAt: now, updatedAt: now },
    });
}
