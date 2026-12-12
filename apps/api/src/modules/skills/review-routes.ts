import {
  IdParams,
  PromoteSkillRequest,
  PublishSkillRequest,
  ReviewDecisionRequest,
  SkillReviewStarted,
  SkillReviewView,
} from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import type { SkillsCtx } from "./index";
import { decideReview, requestPromote, requestPublish, reviewHeader } from "./review";

const tags = ["skills"];

/**
 * Publishing and review [07.27-17, -32] (D-04, D-26, D-27): publish a personal skill to a team, the company or a project,
 * promote a shared skill's candidate to stable, the decision bound to the version's manifest, and the review's header.
 * Every route decides inside its transaction (the maintainer check, the approval engine's visibility and `canDecide`),
 * so each marks the request decided there.
 */
export function registerSkillReviewRoutes(app: App, ctx: SkillsCtx): void {
  const { core } = ctx;

  app.post(
    "/skills/:id/publish",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      logLevel: "info",
      schema: { tags, params: IdParams, body: PublishSkillRequest, response: { 200: SkillReviewStarted } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const started = await core.db.withTenant(tenant(req), async (tx) => {
        // The skill's readable set and the maintainer rule decide (404 / 403 inside); the review's deciders are the
        // resolver's.
        markDecided(req);
        return requestPublish(tx, ctx, {
          actorUserId: authOf(req).userId,
          skillId: req.params.id,
          target: req.body.target,
          seq: req.body.seq,
        });
      });
      // Ids only.
      req.log.info({ skillId: req.params.id, reviewId: started.reviewId }, "skill publish requested");
      return started;
    },
  );

  app.post(
    "/skills/:id/promote",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      logLevel: "info",
      schema: { tags, params: IdParams, body: PromoteSkillRequest, response: { 200: SkillReviewStarted } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const started = await core.db.withTenant(tenant(req), async (tx) => {
        // The skill's readable set and the maintainer rule decide (404 / 403 inside); the review's deciders are the
        // resolver's, in the skill's own scope.
        markDecided(req);
        return requestPromote(tx, ctx, {
          actorUserId: authOf(req).userId,
          skillId: req.params.id,
          seq: req.body.seq,
        });
      });
      // Ids only.
      req.log.info({ skillId: req.params.id, reviewId: started.reviewId }, "skill promote requested");
      return started;
    },
  );

  app.post(
    "/skill-reviews/:id/decision",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      logLevel: "info",
      schema: { tags, params: IdParams, body: ReviewDecisionRequest, response: { 200: SkillReviewView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const view = await core.db.withTenant(tenant(req), async (tx) => {
        // The approval engine decides who may see (404) and decide (403) the review, once, bound to its hash.
        markDecided(req);
        return decideReview(tx, ctx, {
          reviewId: req.params.id,
          deciderUserId: authOf(req).userId,
          outcome: req.body.outcome,
          manifestSha: req.body.manifestSha,
          readScripts: req.body.readScripts,
          reason: req.body.reason,
        });
      });
      // Ids and the outcome only: never the reason.
      req.log.info({ reviewId: view.id, outcome: req.body.outcome }, "skill review decided");
      return view;
    },
  );

  app.get(
    "/skill-reviews/:id",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      schema: { tags, params: IdParams, response: { 200: SkillReviewView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        // The approval engine's visibility rule decides: its deciders, its requester and whoever decided it.
        markDecided(req);
        return reviewHeader(tx, ctx, authOf(req).userId, req.params.id);
      });
    },
  );
}
