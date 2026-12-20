import {
  miniAppLimits as limits,
  MINI_APP_ACTION_PATH,
  MINI_APP_PUBLIC_PATH,
  MiniAppPublicResponse,
} from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { App } from "../../core";
import type { MiniApps } from "./context";
import { resolvePublicMiniApp } from "./public-access";
import { type PublicClient, reservePublicRequest } from "./public-limits";
import { servesPublicShell } from "./public-policy";
import { publicMiniAppShell } from "./public-shell.js";

function refuse(reply: FastifyReply) {
  return reply.code(404).send({ error: { code: "not_found", message: "Not found" } });
}

/** Register at the root, before session routes. Host isolation runs before parsing.
 * Keep parser and serializer errors out of the ordinary error and request logging path. */
export function registerPublicRoutes(app: App, ctx: MiniApps) {
  const { env } = ctx.core;
  if (!env.miniAppPublicEnabled || !env.miniAppViewerOrigin || !env.miniAppPublicOrigin) return;
  const shell = publicMiniAppShell(env.miniAppViewerOrigin);
  const clients = new WeakMap<FastifyRequest, PublicClient>();
  const common = {
    config: { authz: "public" as const },
    schema: { hide: true },
    async onRequest(req: FastifyRequest) {
      clients.set(req, await reservePublicRequest(ctx, req.ip));
    },
    errorHandler(_err: unknown, _req: FastifyRequest, reply: FastifyReply) {
      return refuse(reply);
    },
  };
  app.get(MINI_APP_PUBLIC_PATH, { ...common, exposeHeadRoute: false }, async (_req, reply) => {
    if (!(await servesPublicShell(ctx))) return refuse(reply);
    return reply
      .type("text/html; charset=utf-8")
      .header("content-security-policy", shell.policy)
      .send(shell.body);
  });
  app.post(MINI_APP_ACTION_PATH, { ...common, bodyLimit: limits.requestBytes }, async (req, reply) => {
    const client = clients.get(req);
    clients.delete(req);
    if (!client) return refuse(reply);
    const response = await resolvePublicMiniApp(ctx, req.body, client);
    return reply.type("application/json").send(MiniAppPublicResponse.parse(response));
  });
}
