import { sql } from "drizzle-orm";
import type { JobData } from "../../lib/jobs";
import type { SkillsCtx } from "./index";
import { closeExpiredReviews } from "./review";

/**
 * `skill_review.expire` [07.27-32] (D-27, D-36): pending reviews past their 14 days end `expired`, each author told
 * through `skill.review_decided`. Ids only. Each review schedules one job at its expiry (`singletonKey` = the review),
 * so a job may find several due reviews of its organization, or none (then it changes nothing).
 *
 * Two user-less tenant transactions of the job's organization (the 07.26 connector expiry's shape): first the plan 04
 * expiry function below (SECURITY DEFINER, this organization only: due pending reviews become `expired`, answering
 * their ids, skills and requesters); then `closeExpiredReviews` closes each one's approval request through the
 * kind's `gone`, audits `skill.reviewed { outcome: "expired" }` (system actor) and tells the author, under the
 * requester's lens for her rows only. Committing the expiry first keeps the lock order every decision takes (the
 * request, then the review); a follow-up that fails is retried by pg-boss and picks up the expired reviews whose request
 * is still open, so nobody's review lingers and nobody is told twice.
 */
export async function handleSkillReviewExpire(
  ctx: SkillsCtx,
  data: JobData<"skill_review.expire">,
): Promise<void> {
  const { db } = ctx.core;
  const tenantCtx = { organizationId: data.organizationId, userId: null };
  const expired = await db.withTenant(tenantCtx, async (tx) => {
    const res = await tx.execute(sql`select id from app.expire_skill_reviews(now())`);
    return (res.rows as { id: string }[]).map((r) => r.id);
  });
  await db.withTenant(tenantCtx, (tx) => closeExpiredReviews(ctx, tx, expired));
}
