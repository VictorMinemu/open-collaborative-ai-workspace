import {
  GrowthDecision,
  GrowthImprovement,
  GrowthImprovementSummary,
  GrowthImprovements,
  Id,
  IdParams,
} from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import type { SkillsCtx } from "./index";

export function registerGrowthReviewRoutes(app: App, ctx: SkillsCtx) {
  const shared = { config: { authz: "user" as const }, preHandler: [ctx.core.identity.requireUser] };
  const tags = ["skills"];
  const base = "/skills/:id/improvements";
  const path = `${base}/:suggestionId`;
  const params = IdParams.extend({ suggestionId: Id });
  const reader = () => {
    const service = ctx.core.growthGuard?.improvements;
    if (!service) throw notFound();
    return service;
  };
  app.get(
    base,
    { ...shared, schema: { tags, params: IdParams, response: { 200: GrowthImprovements } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return ctx.core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return reader().list(tx, req.params.id);
      });
    },
  );
  app.get(
    path,
    { ...shared, schema: { tags, params, response: { 200: GrowthImprovement } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return ctx.core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return reader().detail(tx, req.params.id, req.params.suggestionId);
      });
    },
  );
  app.post(
    `${path}/decision`,
    {
      ...shared,
      schema: { tags, params, body: GrowthDecision, response: { 200: GrowthImprovementSummary } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return ctx.core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return reader().decide(tx, req.params.id, req.params.suggestionId, req.body);
      });
    },
  );
}
