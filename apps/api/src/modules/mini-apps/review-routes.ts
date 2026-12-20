import {
  Id,
  miniAppLimits as limits,
  MiniAppDone,
  MiniAppImpactRequest,
  MiniAppReview,
  MiniAppReviewRequest,
} from "@ocw/contracts";
import { approvalReviewBindings, miniAppDrafts, miniAppReviews, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { App } from "../../core";
import { activeActor, lockApp } from "./access";
import { assignedReviewer } from "./approval";
import { lockReviewBoards } from "./board";
import { appAudit, appFailure, type MiniApps, stale, unavailable } from "./context";
import { previewMiniAppChange, recheckMiniAppImpact, reviewDetails, reviewRow } from "./impact";
import { lockIssuance } from "./invalidations";
import { appUser, memberRoute } from "./member-route";
import { currentSession } from "./mounts";
import { releaseRoster } from "./quorum";
import { recordInspection } from "./review-preflight";
import { appParams } from "./share-routes";

const details = appParams.extend({ id: Id });
const tags = ["mini-apps"];
const path = "/mini-apps/:appId";
const result = { 200: MiniAppReview };

async function requestReview(tx: Tx, ctx: MiniApps, userId: string, appId: string, previewId: string) {
  const prior = await reviewRow(tx, previewId);
  if (prior.appId !== appId || prior.requestedBy !== userId) throw unavailable();
  await lockReviewBoards(tx, prior.bindings);
  await lockIssuance(tx);
  await lockApp(tx, appId);
  const review = await reviewRow(tx, previewId);
  if (review.appId !== appId || review.requestedBy !== userId) throw unavailable();
  await activeActor(
    tx,
    ctx,
    { userId },
    review.kind === "public" || review.kind === "recovery" ? "publish" : "draft",
  );
  const { facts, current, target, projection } = await recheckMiniAppImpact(tx, ctx, review.id);
  if (review.status === "pending") return reviewDetails(review, current, target, false, projection);
  if (facts.impact.rejected || !facts.impact.reversible) throw stale();
  const { obligations, eligibleIds, commitment } = await releaseRoster(tx, ctx, review);
  const ttlMs = new Date(review.expiresAt).getTime() - Date.now();
  if (ttlMs <= 0) throw stale();
  const { id } = await ctx.approvals.request(tx, {
    kind: "mini_app." + review.kind,
    resourceId: review.id,
    requestedForUserId: userId,
    requestedByAgentId: null,
    eventId: null,
    ttlMs,
    async beforeHash(tx, approval) {
      const [bound] = await tx
        .update(miniAppReviews)
        .set({ approvalId: approval.id, status: "pending", reviewers: eligibleIds })
        .where(
          and(
            eq(miniAppReviews.id, review.id),
            eq(miniAppReviews.status, "preview"),
            isNull(miniAppReviews.approvalId),
          ),
        )
        .returning({ id: miniAppReviews.id });
      if (!bound) throw stale();
      if (review.kind === "publish" || review.kind === "migration") {
        const [draft] = await tx
          .update(miniAppDrafts)
          .set({ state: "pending" })
          .where(
            and(
              eq(miniAppDrafts.versionId, review.versionId),
              eq(miniAppDrafts.authorId, userId),
              inArray(miniAppDrafts.state, ["private", "rejected"]),
            ),
          )
          .returning({ id: miniAppDrafts.versionId });
        if (!draft) throw stale();
      }
      await tx.insert(approvalReviewBindings).values({
        organizationId: tenantOf(tx).organizationId,
        userId,
        approvalId: approval.id,
        commitment,
        eligibleIds,
        obligations,
        requesterRequired: false,
      });
    },
  });
  await appAudit(tx, ctx, { userId }, "review_requested", appId, {
    approvalId: id,
    versionId: review.versionId,
  });
  return reviewDetails(await reviewRow(tx, previewId), current, target, false, projection);
}

async function withdrawReview(tx: Tx, ctx: MiniApps, userId: string, appId: string, id: string) {
  await lockIssuance(tx);
  await lockApp(tx, appId);
  const review = await reviewRow(tx, id);
  if (review.appId !== appId || review.requestedBy !== userId) throw unavailable();
  await activeActor(
    tx,
    ctx,
    { userId },
    review.kind === "public" || review.kind === "recovery" ? "publish" : "draft",
  );
  if (review.status !== "pending" || !review.approvalId) throw stale();
  const [row] = await tx
    .update(miniAppReviews)
    .set({ status: "withdrawn" })
    .where(and(eq(miniAppReviews.id, id), eq(miniAppReviews.status, "pending")))
    .returning({ id: miniAppReviews.id });
  if (!row) throw stale();
  if (review.kind === "publish" || review.kind === "migration") {
    await tx
      .update(miniAppDrafts)
      .set({ state: "private" })
      .where(and(eq(miniAppDrafts.versionId, review.versionId), eq(miniAppDrafts.state, "pending")));
  }
  await ctx.approvals.closeGone(tx, { ids: [review.approvalId] });
  await appAudit(tx, ctx, { userId }, "review_withdrawn", appId, {
    approvalId: review.approvalId,
    versionId: review.versionId,
  });
  return { ok: true as const };
}

async function inspectReview(tx: Tx, ctx: MiniApps, userId: string, appId: string, id: string) {
  const review = await reviewRow(tx, id);
  if (review.appId !== appId) throw unavailable();
  const owner = review.requestedBy === userId;
  await activeActor(
    tx,
    ctx,
    { userId },
    owner && review.kind !== "recovery" && review.kind !== "public" ? "draft" : "publish",
  );
  if (!owner && !(await assignedReviewer(tx, ctx, review, userId))) throw unavailable();
  const { current, target, projection } = await recheckMiniAppImpact(tx, ctx, id);
  const eligible =
    !owner && !!review.approvalId && (await ctx.approvals.isWaitingFor(tx, review.approvalId, userId));
  if (!owner)
    await appAudit(tx, ctx, { userId }, "review_inspected", appId, {
      versionId: review.versionId,
      approvalId: review.approvalId ?? undefined,
    });
  return { view: reviewDetails(review, current, target, eligible, projection), review };
}

export function registerMiniAppReviewRoutes(app: App, ctx: MiniApps) {
  const { db } = ctx.core;
  app.post(
    path + "/impact",
    {
      ...memberRoute(ctx),
      bodyLimit: limits.requestBytes,
      schema: { tags, params: appParams, body: MiniAppImpactRequest, response: result },
    },
    async (req) => {
      const user = appUser(req);
      try {
        return await db.withTenant(user, (tx) =>
          previewMiniAppChange(tx, ctx, user.userId, req.params.appId, req.body),
        );
      } catch (error) {
        appFailure(error);
      }
    },
  );
  app.post(
    path + "/reviews",
    {
      ...memberRoute(ctx),
      schema: { tags, params: appParams, body: MiniAppReviewRequest, response: result },
    },
    async (req) => {
      const user = appUser(req);
      try {
        return await db.withTenant(user, async (tx) => {
          await currentSession(tx, user);
          return requestReview(tx, ctx, user.userId, req.params.appId, req.body.previewId);
        });
      } catch (error) {
        appFailure(error);
      }
    },
  );
  app.get(
    path + "/reviews/:id",
    { ...memberRoute(ctx), schema: { tags, params: details, response: result } },
    async (req) => {
      const user = appUser(req);
      try {
        const { view, review } = await db.withTenant(user, async (tx) => {
          await currentSession(tx, user);
          return inspectReview(tx, ctx, user.userId, req.params.appId, req.params.id);
        });
        if (view.canDecide) await recordInspection(ctx, user, review);
        return view;
      } catch (error) {
        appFailure(error);
      }
    },
  );
  app.post(
    path + "/reviews/:id/withdraw",
    {
      ...memberRoute(ctx),
      schema: { tags, params: details, body: z.strictObject({}), response: { 200: MiniAppDone } },
    },
    async (req) => {
      const user = appUser(req);
      try {
        return await db.withTenant(user, (tx) =>
          withdrawReview(tx, ctx, user.userId, req.params.appId, req.params.id),
        );
      } catch (error) {
        appFailure(error);
      }
    },
  );
}
