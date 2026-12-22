import { WorkConnectorCallsResponse } from "@ocw/contracts";
import { workSessions } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { AuthzDeniedError, type PermissionService } from "../organization";
import { sessionFacts, sessionNotFound } from "../work-session";
import { callsForViewer } from "./ledger";

const SessionParams = z.object({ id: z.uuid() });
const CallsQuery = z.strictObject({ promptId: z.uuid() });
const SESSION_NOT_FOUND = "Work session not found";

/**
 * `GET /api/v1/work-sessions/:id/connector-calls?promptId=` [07.42-11] (ADR-0117 §3): the connector calls of one prompt.
 * A per-viewer surface (never on `ws:`): the session's readers only, every refusal the 404 of a missing session. In a
 * shared session it names a shared account by its label (ADR-0115 §3, ADR-0117 §2). The author's own account is labelled
 * for the author only: until they rename it, the label is what the service calls it, often an e-mail address. No ids of
 * accounts or servers, no arguments and nothing the service answered.
 */
export function registerWorkConnectorRoutes(app: App, core: Core, deps: { perms: PermissionService }): void {
  app.get(
    "/work-sessions/:id/connector-calls",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: {
        tags: ["work-session"],
        params: SessionParams,
        querystring: CallsQuery,
        response: { 200: WorkConnectorCallsResponse },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { id } = req.params;
      const viewerId = authOf(req).userId;
      return core.db.withTenant(tenant(req), async (tx) => {
        const [s] = await tx.select().from(workSessions).where(eq(workSessions.id, id));
        if (!s) return sessionNotFound(tx, id, SESSION_NOT_FOUND);
        const facts = await sessionFacts(tx, viewerId, s);
        await deps.perms
          .assertCan(req, tx, "work_session.read", facts, { hideAs404: true })
          .catch((err: unknown) => {
            if (err instanceof AuthzDeniedError && err.hidden)
              throw new AuthzDeniedError(err.denial, { hideAs404: true, message: SESSION_NOT_FOUND });
            throw err;
          });
        return { calls: await callsForViewer(tx, { sessionId: id, promptId: req.query.promptId, viewerId }) };
      });
    },
  );
}
