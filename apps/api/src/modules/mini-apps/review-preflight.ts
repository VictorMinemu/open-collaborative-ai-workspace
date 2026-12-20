import { miniAppReviews, miniAppStages, miniAppVersions, type Tx, tenantOf } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { type ApprovalRow, registerDecisionPreflight } from "../approval";
import { activeActor, checkedVersion } from "./access";
import { type AppUser, appStorage, type MiniApps, stale, unavailable } from "./context";
import type { ReviewRow } from "./impact";
import { appHash } from "./mini-app-version";
import { currentSession } from "./mounts";
import { readAppObject } from "./objects";
import { liveReview } from "./quorum";

const inspected = new WeakMap<
  object,
  { approval: string; actor: string; session: string; planHash: string; outcome: "approved" | "denied" }
>();
function reviewKey(user: AppUser, review: ReviewRow) {
  return (
    "ocw:mini-app-review:" +
    appHash("inspected", [
      user.organizationId,
      user.userId,
      user.sessionId,
      review.id,
      review.approvalId,
      review.planHash,
    ])
  );
}

/** A short-lived acknowledgement of loading the full authorized review, never a decision or a bearer.
 * Sharing Redis lets another API instance serve the human's next request. */
export async function recordInspection(ctx: MiniApps, user: AppUser, review: ReviewRow) {
  if (!user.sessionId || review.status !== "pending") throw unavailable();
  await ctx.core.bus.pub.set(reviewKey(user, review), "1", { EX: 900 });
}

export function requiredInspection(
  tx: Tx,
  approval: ApprovalRow,
  review: ReviewRow,
  actor: string,
  outcome: "approved" | "denied",
) {
  const { root, sessionId, userId } = tenantOf(tx);
  const proof = inspected.get(root);
  if (
    !proof ||
    userId !== actor ||
    proof.session !== sessionId ||
    proof.approval !== approval.id ||
    proof.actor !== actor ||
    proof.outcome !== outcome ||
    proof.planHash !== review.planHash
  )
    throw stale();
}

export function registerReleasePreflight(ctx: MiniApps) {
  return registerDecisionPreflight(ctx.approvals, async (user, id, decision) => {
    const evidence = await ctx.core.db.withTenant(user, async (tx) => {
      const [review] = await tx.select().from(miniAppReviews).where(eq(miniAppReviews.approvalId, id));
      if (
        !review ||
        review.requestedBy === user.userId ||
        review.status !== "pending" ||
        !review.reviewers.includes(user.userId)
      )
        return null;
      await currentSession(tx, user);
      await activeActor(tx, ctx, { userId: user.userId }, "publish");
      const live = await liveReview(tx, ctx, review);
      if (!live.eligibleIds.includes(user.userId)) throw unavailable();
      const [source] = await tx
        .select({ stage: miniAppStages, version: miniAppVersions })
        .from(miniAppVersions)
        .innerJoin(miniAppStages, eq(miniAppStages.id, miniAppVersions.stageId))
        .where(and(eq(miniAppVersions.appId, review.appId), eq(miniAppVersions.id, review.versionId)));
      if (!source || checkedVersion(source.version).sourceHash !== source.stage.sourceHash)
        throw unavailable();
      return { review, stage: source.stage };
    });
    if (!evidence) return null;
    const { review, stage } = evidence;
    if ((await ctx.core.bus.pub.get(reviewKey(user, review))) !== "1") throw stale();
    if (decision.outcome === "approved") await readAppObject(appStorage(ctx), stage);
    return (tx) => {
      inspected.set(tenantOf(tx).root, {
        approval: id,
        session: user.sessionId,
        actor: user.userId,
        outcome: decision.outcome,
        planHash: review.planHash,
      });
    };
  });
}
