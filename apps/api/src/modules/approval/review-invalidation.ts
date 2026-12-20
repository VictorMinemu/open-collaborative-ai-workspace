import { TOOL_CALL_KIND } from "@ocw/contracts";
import { approvalRequests, type Tx } from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

/** A policy change cannot undo an already committed claim. Keep the previous vote and decision facts intact. */
export async function invalidateUnclaimedReviews(tx: Tx, actionIds: string[]) {
  if (!actionIds.length) return;
  const filter = and(
    eq(approvalRequests.kind, TOOL_CALL_KIND),
    inArray(approvalRequests.resourceId, actionIds),
    inArray(approvalRequests.status, ["pending", "approved"]),
    isNull(approvalRequests.consumedAt),
  );
  await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(filter)
    .orderBy(asc(approvalRequests.id))
    .for("update");
  await tx
    .update(approvalRequests)
    .set({
      expiresAt: sql`least(${approvalRequests.expiresAt},clock_timestamp())`,
      resultCode: "review_changed",
    })
    .where(filter);
}

export async function invalidateTurnReviews(tx: Tx, eventId: string) {
  await tx
    .update(approvalRequests)
    .set({
      expiresAt: sql`least(${approvalRequests.expiresAt},clock_timestamp())`,
      resultCode: "turn_stopped",
    })
    .where(
      and(
        eq(approvalRequests.eventId, eventId),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        inArray(approvalRequests.status, ["pending", "approved"]),
        isNull(approvalRequests.consumedAt),
      ),
    );
}
