import { GrowthExampleSet, GrowthExamplesUpdate, IdParams } from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { growthExamples, saveGrowthExamples } from "./growth-examples";
import type { SkillsCtx } from "./index";

export function registerGrowthExampleRoutes(app: App, ctx: SkillsCtx) {
  const config = { authz: "user" as const };
  const preHandler = [ctx.core.identity.requireUser];
  const schema = { tags: ["skills"], params: IdParams, response: { 200: GrowthExampleSet } };
  const path = "/skills/:id/examples";
  app.get(path, { config, preHandler, schema }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return ctx.core.db.withTenant(tenant(req), async (tx) => {
      markDecided(req);
      const live = await growthExamples(tx, ctx.perms, req.params.id);
      if (!live) throw notFound();
      return live.set;
    });
  });
  app.put(
    path,
    { config, preHandler, schema: { ...schema, body: GrowthExamplesUpdate } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return ctx.core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return saveGrowthExamples(tx, ctx, req.params.id, req.body);
      });
    },
  );
}
