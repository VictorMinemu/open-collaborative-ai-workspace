import { BotQueueView, Id, IdParams } from "@ocw/contracts";
import { type App, authOf, type Core, tenant } from "../../core";
import { botChatKey, botQueueView, editQueued } from "./bot-queue";

const tags = ["chat"];
const params = IdParams.extend({ messageId: Id });

export function registerBotQueueRoutes(app: App, core: Core) {
  const base = "/conversations/:id/bot-queue";
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };
  app.get(
    base,
    { ...user, schema: { tags, params: IdParams, response: { 200: BotQueueView } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) =>
        botQueueView(tx, core, await botChatKey(tx, core, req.params.id, authOf(req).userId, false, req)),
      ),
  );
  for (const action of ["remove", "run-next"] as const) {
    app.post(
      `${base}/:messageId/${action}`,
      { ...user, schema: { tags, params, response: { 200: BotQueueView } } },
      async (req) =>
        core.db.withTenant(tenant(req), async (tx) => {
          const p = await botChatKey(tx, core, req.params.id, authOf(req).userId, true, req);
          return editQueued(tx, core, p, req.params.messageId, action);
        }),
    );
  }
}
