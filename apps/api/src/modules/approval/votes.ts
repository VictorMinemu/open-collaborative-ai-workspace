import {
  approvalRequests,
  approvalReviewBindings as reviews,
  type Tx,
  tenantOf,
  approvalVotes as votes,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { conflict, forbidden } from "../../lib/errors";
import type { ApprovalRow } from "./registry";

export async function reviewVotes(tx: Tx, id: string) {
  return tx
    .select({ id: votes.userId, decision: votes.decision })
    .from(votes)
    .where(eq(votes.approvalId, id))
    .orderBy(votes.userId);
}
const closed = () => conflict("This review is already recorded.", "approval_already_decided");
/** Under the locked approval row. Personal confirmation is never inserted into the voter roster. */
export async function recordReviewVote(
  tx: Tx,
  row: ApprovalRow,
  actor: string,
  outcome: "approved" | "denied",
  personal: boolean,
) {
  const { userId, organizationId } = tenantOf(tx);
  if (!userId || userId !== actor || personal !== (actor === row.requestedForUserId)) throw forbidden();
  const [open] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, row.id),
        eq(approvalRequests.status, "pending"),
        sql`${approvalRequests.expiresAt}>clock_timestamp()`,
      ),
    );
  if (!open) throw conflict("This request expired", "approval_expired");
  if (personal) {
    if (outcome === "denied") return;
    const [changed] = await tx
      .update(reviews)
      .set({ confirmedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(reviews.approvalId, row.id),
          eq(reviews.userId, userId),
          eq(reviews.requesterRequired, true),
          isNull(reviews.invalidatedAt),
          isNull(reviews.confirmedAt),
        ),
      )
      .returning({ id: reviews.id });
    if (!changed) throw closed();
  } else {
    const [saved] = await tx
      .insert(votes)
      .values({
        organizationId,
        userId,
        approvalId: row.id,
        decision: outcome === "approved" ? "approve" : "deny",
      })
      .onConflictDoNothing()
      .returning({ id: votes.id });
    if (!saved) throw closed();
  }
}
