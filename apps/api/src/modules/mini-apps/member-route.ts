import { INSTALLED_WORKSPACE_ORIGIN, workspaceOperation } from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { authOf, tenant } from "../../core";
import { forbidden } from "../../lib/errors";
import type { MiniApps } from "./context";

export function appUser(req: FastifyRequest) {
  return { ...tenant(req), userId: authOf(req).userId };
}

export function memberRoute(ctx: MiniApps, grain: "use" | "draft" | "publish" | "share" = "use") {
  const env = ctx.core.env;
  const origins = new Set([env.OCW_PUBLIC_WEB_URL, env.OCW_PUBLIC_API_URL, ...env.OCW_TRUSTED_ORIGINS]);
  return {
    config: { authz: "user" as const },
    exposeHeadRoute: false,
    onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
      reply.header("cache-control", "private, no-store");
      reply.header("referrer-policy", "no-referrer");
      // Member writes are browser actions. CORS on its own only controls response visibility.
      const origin = req.headers.origin;
      if (origin === INSTALLED_WORKSPACE_ORIGIN && req.method !== "GET") {
        // app.ts binds the viewer to the cookie owner in preValidation (ADR-0116). The grain is decided below.
        if (
          req.headers["x-ocw-workspace"] !== "installed" ||
          typeof req.headers["x-ocw-viewer"] !== "string" ||
          workspaceOperation(req.method, req.url)?.scope !== "member"
        )
          throw forbidden();
        return;
      }
      if (req.method !== "GET" && (!origin || origin === "null" || !origins.has(origin))) throw forbidden();
    },
    preHandler: [ctx.core.identity.requireUser, ctx.perms.requirePermission(`mini_app.${grain}`)],
  };
}
