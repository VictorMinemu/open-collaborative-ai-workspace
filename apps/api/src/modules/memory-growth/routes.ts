import {
  GrowthHistory,
  GrowthRunDetail,
  GrowthSettingsUpdate,
  Id,
  MemoryGrowthSettings,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, tenant } from "../../core";
import { registerOrganizeRoute } from "../memory";
import { growthDetail, growthHistory } from "./history";
import type { GrowthDeps } from "./index";
import { organizeMemory } from "./legacy";
import { readSettings, saveSettings } from "./settings";
import { registerGrowthTestRoutes } from "./test-routes";

export const reviewPath = "/me/agents/:agentId/memory-review";
export const agentParams = z.strictObject({ agentId: Id });

export function registerGrowthRoutes(app: App, deps: GrowthDeps) {
  const { core } = deps;
  registerOrganizeRoute(app, core, (auth, fileId, body) => organizeMemory(deps, auth, fileId, body));
  const user = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
    onSend: async (_req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
      reply.header("cache-control", "no-store");
      return payload;
    },
  };
  async function asOwner<T>(req: FastifyRequest, read: (tx: Tx) => Promise<T>) {
    const value = await core.db.withTenant(tenant(req), read);
    // The service resolved bot.read on the owner's live personal agent and checked the memory module.
    markDecided(req);
    return value;
  }
  const schema = { tags: ["Memory"], params: agentParams, response: { 200: MemoryGrowthSettings } };
  app.get(reviewPath, { ...user, schema }, async (req) =>
    asOwner(req, (tx) => readSettings(tx, deps, req.params.agentId)),
  );
  app.get(
    `${reviewPath}/runs`,
    {
      ...user,
      schema: {
        tags: schema.tags,
        params: agentParams,
        querystring: z.strictObject({ cursor: Id.optional() }),
        response: { 200: GrowthHistory },
      },
    },
    async (req) => asOwner(req, (tx) => growthHistory(tx, deps, req.params.agentId, req.query.cursor)),
  );
  app.get(
    `${reviewPath}/runs/:runId`,
    {
      ...user,
      schema: {
        tags: schema.tags,
        params: agentParams.extend({ runId: Id }),
        response: { 200: GrowthRunDetail },
      },
    },
    async (req) => asOwner(req, (tx) => growthDetail(tx, deps, req.params.agentId, req.params.runId)),
  );
  app.patch(reviewPath, { ...user, schema: { ...schema, body: GrowthSettingsUpdate } }, async (req) =>
    asOwner(req, (tx) => saveSettings(tx, deps, req.params.agentId, req.body)),
  );
  app.delete(
    reviewPath,
    {
      ...user,
      schema: {
        ...schema,
        querystring: z.strictObject({
          expectedVersion: z
            .string()
            .regex(/^(0|[1-9]\d{0,9})$/u)
            .transform(Number),
        }),
      },
    },
    async (req) =>
      asOwner(req, (tx) =>
        saveSettings(tx, deps, req.params.agentId, {
          clear: true,
          expectedVersion: req.query.expectedVersion,
        }),
      ),
  );
  return registerGrowthTestRoutes(app, deps);
}
