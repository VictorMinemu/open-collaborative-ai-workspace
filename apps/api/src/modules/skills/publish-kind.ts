import { STORE_SKILL_LIMITS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { ApprovalKind, ApprovalRow } from "../approval";
import type { SkillsCtx } from "./index";
import {
  applyReview,
  deciderAudience,
  mayDecideReview,
  reviewFacts,
  reviewGone,
  reviewHeadline,
  reviewOfRequest,
  SKILL_PUBLISH_KIND,
  SKILL_REVIEW_RESOURCE,
  settleReview,
} from "./review";

export { SKILL_PUBLISH_KIND } from "./review";

/** A review waits 14 days (`STORE_SKILL_LIMITS.reviewDays`), then expires (07.27-32). */
const TTL_MS = STORE_SKILL_LIMITS.reviewDays * 24 * 60 * 60 * 1000;

/** A review that is gone or no longer readable cannot be shown, decided or applied. */
const reviewGoneError = () => new Error("skill_review_gone");

/**
 * `skill.publish` [07.27-17, -32] (D-26, D-27, D-28): a publish (personal → team, company or project) or a promote
 * (candidate → stable) review, hash-bound to the version's manifest, decided by the people who hold `skill.publish` on
 * the target (or `skill.manage`) and applied by the server (the scope moved, or the candidate promoted). Never
 * auto-approved; the requester decides only when nobody else could (`self_reviewed`).
 *
 * The review row and its personal skill are read under the requester's lens (`withSkillRequester` in `review.ts`), and
 * only inside these hooks, which the approval engine calls after its visibility rule or as part of it (`canDecide`).
 */
export function skillPublishKind(ctx: SkillsCtx): ApprovalKind {
  async function visible(tx: Tx, row: ApprovalRow) {
    const review = await reviewOfRequest(tx, row);
    if (
      review?.growthSuggestionId &&
      !(await ctx.core.growthGuard?.improvements.publication(tx, review, false))
    )
      return null;
    return review;
  }
  return {
    kind: SKILL_PUBLISH_KIND,
    mode: "server_apply",
    resourceType: SKILL_REVIEW_RESOURCE,
    ttlMs: TTL_MS,
    async hashInput(tx, row) {
      const review = await reviewOfRequest(tx, row);
      if (!review) throw reviewGoneError();
      const digest = review.growthSuggestionId
        ? await ctx.core.growthGuard?.improvements.publication(tx, review, false)
        : null;
      if (review.growthSuggestionId && !digest) throw reviewGoneError();
      return [
        review.id,
        review.manifestSha256,
        review.targetScope,
        review.targetUnitId ?? "",
        review.versionId,
        ...(digest && review.growthSuggestionId
          ? ["memory-growth-v1", review.growthSuggestionId, digest]
          : []),
      ];
    },
    async canDecide(tx, deciderUserId, row) {
      const review = await visible(tx, row);
      return review ? mayDecideReview(tx, ctx.perms, review, deciderUserId) : false;
    },
    async audience(tx, row) {
      const review = await reviewOfRequest(tx, row);
      return review ? deciderAudience(tx, ctx.perms, review) : [];
    },
    async view(tx, row) {
      const review = await visible(tx, row);
      const line = review ? await reviewHeadline(tx, review) : null;
      const facts = review ? await reviewFacts(tx, review) : null;
      if (!review || !line || !facts) return { type: "fields", title: "Skill review", fields: [] };
      return {
        type: "fields",
        title: line.title,
        fields: [
          { label: "Skill", value: facts.skill.name },
          { label: "Version", value: facts.version.semver },
          { label: review.kind === "publish" ? "Publish to" : "Stable in", value: line.target },
          { label: "Asked by", value: line.author },
        ],
      };
    },
    async headline(tx, row) {
      const review = await visible(tx, row);
      const line = review ? await reviewHeadline(tx, review) : null;
      return {
        title: line?.title ?? "Skill review",
        context: line ? line.target.slice(0, 120) : null,
        requester: line?.author ?? "",
        tags: [],
      };
    },
    async applyTopics(tx, row) {
      const review = await reviewOfRequest(tx, row);
      return review ? [`user:${review.requestedBy}`] : [];
    },
    async apply(tx, row, { deciderUserId }) {
      return applyReview(ctx, tx, row, deciderUserId);
    },
    async settled(tx, row, { deciderUserId }) {
      await settleReview(ctx, tx, row, deciderUserId);
    },
    async gone(tx, row) {
      if (await ctx.core.growthGuard?.closed(tx, row.id)) {
        await tx.execute(sql`update app.skill_reviews set status='expired',decided_at=now()
         where approval_request_id=${row.id} and id=${row.resourceId} and growth_suggestion_id is not null and status='pending'`);
        return "memory_review_closed";
      }
      return reviewGone(tx, row);
    },
    async isPrivate() {
      return true;
    },
  };
}
