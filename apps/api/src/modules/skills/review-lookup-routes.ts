import { Id, SkillReviewRef } from "@ocw/contracts";
import { approvalRequests, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import type { SkillsCtx } from "./index";
import { SKILL_PUBLISH_KIND, SKILL_REVIEW_RESOURCE } from "./review";

const tags = ["skills"];
const ApprovalParams = z.strictObject({ approvalId: Id });

const skillNotFound = () => notFound("Skill not found", "skill_not_found");

/**
 * The review a `skill.publish` approval request stands for, for `viewerUserId` (07.27-35, U-14): the approval engine's
 * visibility rule decides first (`approvals.get`: its deciders, its requester, whoever decided it), then the request's
 * own row names the review. Anyone else, another tenant, an unknown id and a request of another kind get the one 404
 * `skill_not_found`. Ids only: the review itself is read through `GET /skill-reviews/:id`, which decides again.
 */
export async function reviewOfApproval(
  tx: Tx,
  ctx: SkillsCtx,
  viewerUserId: string,
  approvalId: string,
): Promise<SkillReviewRef> {
  let kind: string;
  try {
    kind = (await ctx.approvals.get(tx, approvalId, viewerUserId)).kind;
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) throw skillNotFound();
    throw err;
  }
  if (kind !== SKILL_PUBLISH_KIND) throw skillNotFound();
  const [row] = await tx
    .select({ resourceId: approvalRequests.resourceId })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, approvalId),
        eq(approvalRequests.kind, SKILL_PUBLISH_KIND),
        eq(approvalRequests.resourceType, SKILL_REVIEW_RESOURCE),
      ),
    )
    .limit(1);
  if (!row) throw skillNotFound();
  return { reviewId: row.resourceId };
}

/**
 * `GET /skill-reviews/by-approval/:approvalId` [07.27-35] (D-27; UI-SPEC § 6.4): the Approvals page knows a
 * `skill.publish` item only by its request id, and opens the review sheet in place once it knows the review. The route
 * decides inside its transaction (the engine's visibility), so it marks the request decided there.
 */
export function registerSkillReviewLookupRoutes(app: App, ctx: SkillsCtx): void {
  const { core } = ctx;
  app.get(
    "/skill-reviews/by-approval/:approvalId",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      schema: { tags, params: ApprovalParams, response: { 200: SkillReviewRef } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return reviewOfApproval(tx, ctx, authOf(req).userId, req.params.approvalId);
      });
    },
  );
}
