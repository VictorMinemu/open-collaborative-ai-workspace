import { personPreferences, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { AuditService } from "../audit";

/**
 * 07.24 (D-18, D-32, AGS2-05): the person's IANA time zone, the default for every schedule, reminder, snooze and digest.
 * One `app.person_preferences` row per person × organization (tenant isolation, plus the owner backstop of 07.24-07);
 * null until the web sets it from the browser on first use. The zone is personal data: it is never logged and never
 * written to the audit log, which carries ids only.
 */

/**
 * The person's zone in the transaction's organization, null when unset. The one read path for other modules
 * (reminders, scheduled tasks, the digest, agent turns), through `identity/index.ts`; works in a user-less transaction.
 */
export async function personTimeZone(tx: Tx, userId: string): Promise<string | null> {
  const [row] = await tx
    .select({ timeZone: personPreferences.timeZone })
    .from(personPreferences)
    .where(eq(personPreferences.userId, userId))
    .limit(1);
  return row?.timeZone ?? null;
}

/**
 * Upserts the person's zone (the caller has validated it with `isKnownTimeZone`) in the transaction's organization.
 * Setting the zone already in place is not a change: nothing is written and nothing audited. Answers whether it changed.
 */
export async function setPersonTimeZone(
  tx: Tx,
  audit: AuditService,
  input: { userId: string; organizationId: string; timeZone: string },
): Promise<boolean> {
  const { organizationId } = tenantOf(tx);
  if (organizationId !== input.organizationId) {
    throw new Error("setPersonTimeZone: the organization is not the transaction's");
  }
  if ((await personTimeZone(tx, input.userId)) === input.timeZone) return false;
  const updatedAt = new Date().toISOString();
  await tx
    .insert(personPreferences)
    .values({ organizationId, userId: input.userId, timeZone: input.timeZone, updatedAt })
    .onConflictDoUpdate({
      target: [personPreferences.organizationId, personPreferences.userId],
      set: { timeZone: input.timeZone, updatedAt },
    });
  // Ids only (D-09): the zone says where the person is.
  await audit.record(tx, {
    action: "person.time_zone_updated",
    resourceType: "user",
    resourceId: input.userId,
    userId: input.userId,
  });
  return true;
}
