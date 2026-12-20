import { Id, RoutineEnrollment, RoutineList, RoutineTemplate, RoutineView } from "@ocw/contracts";
import { z } from "zod";
import { type App, authOf, tenant } from "../../core";
import { enrollRoutine, listRoutines, type RoutineDeps } from "./routines";

export function registerRoutineRoutes(app: App, deps: RoutineDeps) {
  const { core } = deps;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const tags = ["automations"];
  const path = "/background/:agentId/routines";
  const params = z.strictObject({ agentId: Id });
  app.get(path, { ...user, schema: { tags, params, response: { 200: RoutineList } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return core.db.withTenant(tenant(req), (tx) =>
      listRoutines(tx, deps, { req, userId: authOf(req).userId }, req.params.agentId),
    );
  });
  app.post(
    `${path}/:templateId`,
    {
      ...user,
      schema: {
        tags,
        params: params.extend({ templateId: RoutineTemplate }),
        body: RoutineEnrollment,
        response: { 201: RoutineView },
      },
    },
    async (req, reply) => {
      const result = await core.db.withTenant(tenant(req), (tx) =>
        enrollRoutine(
          tx,
          deps,
          { req, userId: authOf(req).userId },
          req.params.agentId,
          req.params.templateId,
          req.body,
        ),
      );
      return reply.code(201).send(result);
    },
  );
}
