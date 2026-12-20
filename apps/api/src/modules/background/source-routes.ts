import { FollowUpSourceQuery, FollowUpSources, Id } from "@ocw/contracts";
import { z } from "zod";
import { type App, tenant } from "../../core";
import type { BackgroundDeps } from "./access";
import { listSources } from "./sources";
export function registerSourceRoutes(app: App, deps: BackgroundDeps) {
  const { core } = deps;
  app.get(
    "/background/:agentId/sources",
    {
      config: { authz: "user" },
      preHandler: [core.identity.requireUser],
      schema: {
        tags: ["background"],
        params: z.strictObject({ agentId: Id }),
        querystring: FollowUpSourceQuery,
        response: { 200: FollowUpSources },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        listSources(tx, deps, req.params.agentId, req.query, req),
      );
    },
  );
}
