import { Id } from "@ocw/contracts";
import { advancedConnectionRequests as requests, advancedConnectionWaiters as waiters } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../../authz";
import { type App, authOf, type Core, tenant } from "../../../core";
import { conflict, notFound } from "../../../lib/errors";
import { lockProvider } from "../providers/composio";
import { advancedLimit, requestSummary } from "./key-routes";

/** Anyone may withdraw their own wait, including a member who can no longer connect. */
export function registerAdvancedWaiters(app: App, core: Core) {
  app.post(
    "/connectors/advanced/waiters/:waiterId/cancel",
    {
      config: { authz: "user", rateLimit: advancedLimit("advanced-wait-cancel") },
      preHandler: [core.identity.requireUser],
      schema: {
        tags: ["connectors"],
        params: z.strictObject({ waiterId: Id }),
        body: z.strictObject({ requestId: Id }),
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { organizationId, userId } = authOf(req);
      const { waiterId } = req.params;
      await core.db.withTenant(tenant(req), async (tx) => {
        await lockProvider(tx, organizationId);
        // The hourly tick locks requests before their waiters.
        await tx.select({ id: requests.id }).from(requests).where(eq(requests.status, "open")).for("update");
        const [wait] = await tx
          .select()
          .from(waiters)
          .where(and(eq(waiters.id, waiterId), eq(waiters.userId, userId)))
          .for("update");
        if (!wait) throw notFound("Wait not found");
        markDecided(req); // The authenticated owner, under the restrictive personal policy.
        // Repeat asks can reuse the waiter, but not the card the user saw.
        if (wait.connectRequestId !== req.body.requestId)
          throw conflict("The card changed.", "changed_since");
        if (wait.status !== "waiting") return;
        const bridge = core.chatAgent.connectCards();
        if (!bridge) throw new Error("Missing connect cards provider");
        await bridge.wakeAdvanced(tx, { requestId: wait.connectRequestId, action: "cancel" });
        await tx
          .update(waiters)
          .set({ status: "cancelled", endedAt: sql`now()` })
          .where(eq(waiters.id, waiterId));
        await core.audit.record(tx, {
          action: "connector.advanced_cancelled",
          resourceType: "advanced_connection_waiter",
          resourceId: waiterId,
        });
        if ((await requestSummary(tx, wait.requestId))?.waiting_count === 0) {
          await tx
            .update(requests)
            .set({ status: "closed", closedReason: "no_waiters", closedAt: sql`now()` })
            .where(and(eq(requests.id, wait.requestId), eq(requests.status, "open")));
        }
        await core.jobs.sendInTx(tx, "advanced_connection.notify_admins", {
          organizationId,
          requestId: wait.requestId,
        });
      });
      return reply.code(204).send();
    },
  );
}
