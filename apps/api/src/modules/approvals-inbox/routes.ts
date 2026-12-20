import { InboxList } from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import type { InboxService } from "./service";

/**
 * `GET /approvals-inbox` (07.24, D-01, D-02): the signed-in member's own list, in one tenant transaction. What it holds
 * is decided per request by each kind's live `canDecide` (through the resolver), as `/approvals` is. Authenticated on
 * request: an anonymous caller gets 401. Read-only: deciding stays on `/approvals/:id/decision` and
 * `/cards/:messageId/decision` (D-03).
 */
export function registerInboxRoutes(app: App, core: Core, inbox: InboxService): void {
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  app.get(
    "/approvals-inbox",
    { ...user, schema: { tags: ["approvals"], response: { 200: InboxList } } },
    async (req, reply) => {
      reply.header("cache-control", "private, no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const list = await inbox.list(tx, authOf(req).userId);
        markDecided(req);
        return list;
      });
    },
  );
}
