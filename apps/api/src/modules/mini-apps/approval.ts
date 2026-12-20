import { MINI_APP_APPROVAL_KINDS, topic } from "@ocw/contracts";
import { miniAppDrafts, miniAppReviews, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { type ApprovalKind, type ApprovalRow, reviewVotes } from "../approval";
import { lockApp } from "./access";
import { appAuthority } from "./authority";
import { boardTopics, lockReviewBoards } from "./board";
import { type MiniApps, stale, unavailable } from "./context";
import { impactTTL, type ReviewRow, reviewRow } from "./impact";
import { lockIssuance } from "./invalidations";
import { boundReview, finalCommitment, liveReview, releaseProgress, reviewSeat } from "./quorum";
import { applyMiniAppRelease, freshRelease } from "./release";
import { miniAppHashInput } from "./release-hash";
import { registerReleasePreflight, requiredInspection } from "./review-preflight";

const title = {
  publish: "Review release",
  migration: "Review migration",
  recovery: "Review recovery",
  public: "Review public access",
};
const resourceType = "mini_app_review";
async function action(tx: Tx, row: ApprovalRow) {
  const [review] = await tx
    .select()
    .from(miniAppReviews)
    .where(and(eq(miniAppReviews.id, row.resourceId), eq(miniAppReviews.approvalId, row.id)));
  if (
    !review ||
    row.mode !== "server_apply" ||
    row.resourceType !== resourceType ||
    row.kind !== "mini_app." + review.kind ||
    row.requestedForUserId !== review.requestedBy ||
    row.requestedByAgentId ||
    row.cardMessageId ||
    row.eventId
  )
    return null;
  return review;
}

export async function assignedReviewer(tx: Tx, ctx: MiniApps, review: ReviewRow, actor: string) {
  if (actor === review.requestedBy || !review.reviewers.includes(actor)) return false;
  if (!(await appAuthority(tx, ctx.perms, { userId: actor })).publish) return false;
  const active = await liveReview(tx, ctx, review).catch(() => null);
  return !!active?.eligibleIds.includes(actor);
}

async function entitled(tx: Tx, ctx: MiniApps, review: ReviewRow, viewer: string) {
  if (viewer === review.requestedBy) {
    const rights = await appAuthority(tx, ctx.perms, { userId: viewer });
    return review.kind === "public" || review.kind === "recovery" ? rights.publish : rights.draft;
  }
  if (review.status === "pending") return assignedReviewer(tx, ctx, review, viewer);
  return review.reviewers.includes(viewer) && (await appAuthority(tx, ctx.perms, { userId: viewer })).publish;
}

function approvalKind(ctx: MiniApps, kind: (typeof MINI_APP_APPROVAL_KINDS)[number]): ApprovalKind {
  return {
    kind,
    mode: "server_apply",
    resourceType,
    ttlMs: impactTTL,
    async lockSources(tx, row) {
      const review = await action(tx, row);
      if (review?.status !== "pending") return;
      await lockReviewBoards(tx, review.bindings);
      await lockIssuance(tx);
      await lockApp(tx, review.appId);
    },
    async hashInput(tx, row) {
      const review = await action(tx, row);
      if (!review) throw unavailable();
      return miniAppHashInput(review, (await boundReview(tx, review)).commitment);
    },
    async canDecide(tx, viewer, row) {
      if (row.status !== "pending" || !viewer || viewer === row.requestedForUserId) return false;
      const review = await action(tx, row);
      if (!review || !(await assignedReviewer(tx, ctx, review, viewer))) return false;
      return !(await reviewVotes(tx, row.id)).some((v) => v.id === viewer);
    },
    async reviewAccess(tx, row, viewer) {
      const review = await action(tx, row);
      if (!review || !(await entitled(tx, ctx, review, viewer))) return { visible: false, decided: false };
      return { visible: true, decided: (await reviewVotes(tx, row.id)).some((v) => v.id === viewer) };
    },
    async reviewDecision(tx, row, actor, outcome) {
      const review = await action(tx, row);
      if (!review) throw unavailable();
      requiredInspection(tx, row, review, actor, outcome);
      if (outcome === "approved") {
        const { facts } = await freshRelease(tx, ctx, review.id);
        if (!facts.impact.reversible || facts.impact.rejected) throw stale();
      }
      return reviewSeat(tx, ctx, row, review, actor, outcome);
    },
    async quorum(tx, row, viewer, status) {
      const review = await action(tx, row);
      if (!review) return null;
      return releaseProgress(tx, ctx, review, viewer, status);
    },
    async audience(tx, row) {
      const review = await action(tx, row);
      return review?.reviewers ?? [];
    },
    async applyTopics(tx, row) {
      const review = await action(tx, row);
      if (!review) throw unavailable();
      return [
        ...boardTopics(review.bindings),
        ...[review.requestedBy, ...review.reviewers].sort().map((id) => topic("user", id)),
      ];
    },
    async view(tx, row) {
      const review = await action(tx, row);
      if (!review) throw unavailable();
      return {
        type: "fields",
        title: title[review.kind],
        fields: [{ label: "Review", value: "Open the full review in Mini apps." }],
      };
    },
    async headline(tx, row, viewer) {
      const review = await action(tx, row);
      if (!review) throw unavailable();
      return {
        title: title[review.kind],
        requester: "Workspace member",
        context: "Mini apps",
        tags: [],
        miniAppReview: {
          appId: review.appId,
          previewId: review.id,
          // A stale impact is no longer readable, but its requester must still
          // be able to release the draft without disclosing their identity.
          ...(review.status === "pending" && row.status === "pending" && viewer === review.requestedBy
            ? { canWithdraw: true as const }
            : {}),
        },
      };
    },
    async isPrivate() {
      return true;
    },
    async gone(tx, row) {
      const { rows } = await tx.execute<{ gone: boolean }>(
        sql`select app.mini_app_review_gone(${row.id}::uuid) as gone`,
      );
      return rows[0]?.gone ? "mini_app_review_again" : null;
    },
    async settled(tx, row) {
      const review = await action(tx, row);
      if (review?.status !== "pending") return;
      const rejected = row.status === "denied";
      if (review.kind === "publish" || review.kind === "migration") {
        await tx
          .update(miniAppDrafts)
          .set({ state: rejected ? "rejected" : "private" })
          .where(and(eq(miniAppDrafts.versionId, review.versionId), eq(miniAppDrafts.state, "pending")));
      }
      await tx
        .update(miniAppReviews)
        .set({ status: rejected ? "rejected" : "stale" })
        .where(and(eq(miniAppReviews.id, review.id), eq(miniAppReviews.status, "pending")));
    },
    async apply(tx, row, { deciderUserId }) {
      try {
        const review = await reviewRow(tx, row.resourceId);
        requiredInspection(tx, row, review, deciderUserId, "approved");
        const commitment = await finalCommitment(tx, ctx, row, review, deciderUserId);
        return await applyMiniAppRelease(tx, ctx, row, deciderUserId, commitment);
      } catch {
        return { ok: false, code: "mini_app_review_again" };
      }
    },
  };
}

/** All decision and inbox paths stay in the normal approval service. No card or plugin decision. */
export function registerMiniAppApprovalKinds(ctx: MiniApps) {
  for (const kind of MINI_APP_APPROVAL_KINDS) ctx.approvals.register(approvalKind(ctx, kind));
  ctx.canReview = async (tx, versionId, actor) => {
    if (tenantOf(tx).userId !== actor) return false;
    const rows = await tx
      .select()
      .from(miniAppReviews)
      .where(and(eq(miniAppReviews.versionId, versionId), eq(miniAppReviews.status, "pending")));
    for (const row of rows) if (await assignedReviewer(tx, ctx, row, actor)) return true;
    return false;
  };
  return registerReleasePreflight(ctx);
}
