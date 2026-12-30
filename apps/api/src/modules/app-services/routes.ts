import {
  APP_LIMITS,
  AppKey,
  AppServiceAllow,
  AppServiceCall,
  AppServiceReply,
  AppServiceViews,
  Id,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { type AppActor, assertGrain } from "../apps";
import type { AppServices } from "./index";
import { allowService, callService, stopService, viewServices } from "./use";

const appParams = z.object({ appId: Id });
const params = appParams.extend({ key: AppKey });

export function registerAppServiceRoutes(app: App, ctx: AppServices) {
  const tags = ["apps"];
  const actorOf = (req: FastifyRequest): AppActor => {
    const { organizationId, userId } = authOf(req);
    return { organizationId, userId, madeBy: "person" };
  };
  const as = <T>(req: FastifyRequest, run: (tx: Tx, actor: AppActor) => Promise<T>) =>
    ctx.core.db.withTenant(tenant(req), async (tx) => {
      const actor = actorOf(req);
      await assertGrain(tx, ctx.apps, actor);
      markDecided(req);
      return run(tx, actor);
    });
  const paced = (kind: string, max: number) => ({
    config: {
      authz: "user" as const,
      rateLimit: {
        max,
        timeWindow: "1 minute",
        hook: "preHandler" as const,
        keyGenerator: (r: FastifyRequest) =>
          `app-services-${kind}:${r.auth?.userId ?? r.ip}:${(r.params as { appId?: string }).appId ?? ""}`,
      },
    },
    onRequest: ctx.core.identity.requireUser,
  });
  const choose = paced("choose", 60);

  app.get(
    "/apps/:appId/services",
    { ...choose, schema: { tags, params: appParams, response: { 200: AppServiceViews } } },
    (req) => as(req, (tx, actor) => viewServices(tx, ctx, actor, req.params.appId)),
  );
  app.post(
    "/apps/:appId/services/:key/allow",
    { ...choose, schema: { tags, params, body: AppServiceAllow, response: { 200: AppServiceViews } } },
    (req) =>
      as(req, async (tx, actor) => {
        await allowService(tx, ctx, actor, req.params.appId, req.params.key, req.body);
        return viewServices(tx, ctx, actor, req.params.appId);
      }),
  );
  app.post(
    "/apps/:appId/services/:key/stop",
    { ...choose, schema: { tags, params, response: { 200: AppServiceViews } } },
    (req) =>
      as(req, async (tx, actor) => {
        await stopService(tx, ctx, actor, req.params.appId, req.params.key);
        return viewServices(tx, ctx, actor, req.params.appId);
      }),
  );
  app.post(
    "/apps/:appId/services/:key/call",
    {
      ...paced("call", APP_LIMITS.serviceCallsPerMinute),
      schema: { tags, params, body: AppServiceCall, response: { 200: AppServiceReply } },
    },
    (req) => {
      // Decided inside, in the transaction that reads the app: the service answers outside every transaction.
      markDecided(req);
      return callService(ctx, actorOf(req), { ...req.params, call: req.body });
    },
  );
}
