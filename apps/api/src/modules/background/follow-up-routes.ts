import {
  BackgroundListQuery,
  FollowUpCreate,
  FollowUpDecision,
  FollowUpEdit,
  FollowUpList,
  FollowUpView,
  Id,
} from "@ocw/contracts";
import { z } from "zod";
import { type App, tenant } from "../../core";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { confirmFollowUp } from "./follow-up-decisions";
import { followUpView, listFollowUps } from "./follow-up-views";
import { createFollowUp, reviseFollowUp } from "./follow-ups";

export function registerFollowUpRoutes(app: App, deps: BackgroundDeps) {
  const { core } = deps;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const tags = ["background"];
  const collection = "/background/:agentId/follow-ups",
    item = "/follow-ups/:id";
  const bot = z.strictObject({ agentId: Id }),
    params = z.strictObject({ id: Id });
  const response = { 200: FollowUpView };
  app.get(
    collection,
    {
      ...user,
      schema: { tags, params: bot, querystring: BackgroundListQuery, response: { 200: FollowUpList } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        listFollowUps(tx, { ...deps, req }, req.params.agentId, req.query, backgroundNow(core, tenant(req))),
      );
    },
  );
  app.post(
    collection,
    { ...user, schema: { tags, params: bot, body: FollowUpCreate, response: { 201: FollowUpView } } },
    async (req, reply) => {
      const view = await core.db.withTenant(tenant(req), async (tx) =>
        followUpView(
          tx,
          deps,
          await createFollowUp(tx, { ...deps, req }, req.params.agentId, req.body),
          backgroundNow(core, tenant(req)),
        ),
      );
      return reply.code(201).send(view);
    },
  );
  app.get(item, { ...user, schema: { tags, params, response } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return core.db.withTenant(tenant(req), (tx) =>
      followUpView(tx, { ...deps, req }, req.params.id, backgroundNow(core, tenant(req))),
    );
  });
  app.patch(item, { ...user, schema: { tags, params, body: FollowUpEdit, response } }, async (req) => {
    const now = backgroundNow(core, tenant(req));
    return core.db.withTenant(tenant(req), async (tx) =>
      followUpView(
        tx,
        { ...deps, req },
        await reviseFollowUp(tx, { ...deps, req }, req.params.id, req.body, now),
        now,
      ),
    );
  });
  app.post(
    `${item}/decisions`,
    { ...user, schema: { tags, params, body: FollowUpDecision, response } },
    async (req) =>
      core.db.withTenant(tenant(req), (tx) =>
        confirmFollowUp(tx, { ...deps, req }, req.params.id, req.body, backgroundNow(core, tenant(req))),
      ),
  );
}
