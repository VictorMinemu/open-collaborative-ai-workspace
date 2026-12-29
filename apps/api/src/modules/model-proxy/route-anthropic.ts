import type { ModelProxyUse } from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { App, Core } from "../../core";
import { egressFor } from "../../lib/egress";
import {
  authenticateProxyRequest,
  failOverProxyCaller,
  identifyProxyCaller,
  type ProxyAuthDeps,
  ProxyRefusal,
  proxyRefusal,
  sendRefusal,
} from "./auth";
import { forwardUpstream } from "./forward";
import { anthropicProbeHeaders, anthropicUpstreamHeaders } from "./headers";
import { registerProxyScope } from "./scope";
import { proxyUsageSink } from "./usage";

export { MODEL_PROXY_BODY_LIMIT } from "./scope";

/** The fixed Anthropic host (D-01). Tests replace it only through `OCW_MODEL_PROXY_ANTHROPIC_BASE_URL` (refused in production). */
export const ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

const SESSION: readonly ModelProxyUse[] = ["session"];
const SESSION_OR_CATALOG: readonly ModelProxyUse[] = ["session", "catalog"];

/** `?beta=true` is the only query Claude Code's Messages calls carry upstream. */
function betaQuery(req: FastifyRequest): string {
  const beta = (req.query as Record<string, unknown> | undefined)?.beta;
  return beta === "true" || beta === "false" ? `?beta=${beta}` : "";
}

/** `GET /v1/models?limit=` (1..1000) is the only query the catalog forwards. */
function limitQuery(req: FastifyRequest): string {
  const raw = (req.query as Record<string, unknown> | undefined)?.limit;
  const limit = typeof raw === "string" && /^\d{1,4}$/.test(raw) ? Number(raw) : null;
  return limit !== null && limit >= 1 && limit <= 1000 ? `?limit=${limit}` : "";
}

/**
 * The Anthropic side of the model proxy (07.18.1, D-01, D-05, D-06; ADR-0057), mounted at
 * `/api/v1/model-proxy/anthropic` = Claude Code's `ANTHROPIC_BASE_URL` on a proxy device. Only the upstream paths Claude
 * Code uses exist here; anything else answers 404 `not_found_error` and never reaches upstream:
 *
 * - `POST /v1/messages` and `POST /v1/messages/count_tokens` (session credential; `?beta=` forwarded);
 * - `GET /v1/models` (session or catalog credential; `?limit=` forwarded);
 * - `HEAD /api/hello` (Claude Code's startup probe: authenticated, 204, never upstream).
 *
 * The scope's parser, limits and error envelopes are `registerProxyScope`'s.
 */
export function registerAnthropicProxyRoutes(app: App, core: Core, deps: ProxyAuthDeps): void {
  const egress = egressFor(core.env);
  const base = (core.env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL ?? ANTHROPIC_UPSTREAM).replace(/\/+$/, "");

  registerProxyScope(app, core, "anthropic", (scope, routeOptions) => {
    /** Authenticate, rebuild the headers and stream the upstream answer back. */
    const forward = async (
      req: FastifyRequest,
      reply: FastifyReply,
      uses: readonly ModelProxyUse[],
      method: "GET" | "POST",
      path: string,
      /** A generation route: its usage is recorded (D-10). */
      generation = false,
    ) => {
      const authenticate = () => authenticateProxyRequest(deps, req, "anthropic", uses, generation);
      const caller = await authenticate();
      if (caller instanceof ProxyRefusal) return sendRefusal(reply, caller);
      const body = method === "POST" ? req.body : undefined;
      if (method === "POST" && !Buffer.isBuffer(body)) {
        return sendRefusal(
          reply,
          proxyRefusal("anthropic", 400, "invalid_request_error", "The request body must be JSON."),
        );
      }
      const usage = generation ? proxyUsageSink(deps, caller, "anthropic") : undefined;
      return forwardUpstream({
        egress,
        provider: "anthropic",
        caller,
        url: `${base}${path}`,
        method,
        headers: (credential) => anthropicUpstreamHeaders(req.headers, credential),
        ...(Buffer.isBuffer(body) ? { body } : {}),
        req,
        reply,
        ...(usage ? { usage, current: authenticate } : {}),
        // D-09 (plan 16): a plan limit or a dead credential before the first byte moves to the session's next account.
        failover: {
          next: (from, verdict, move, cut) =>
            failOverProxyCaller(deps, req, "anthropic", from, verdict, move, cut),
        },
        // Review WR-05: a 401 retires the account only when this server-built request is refused too.
        probe: { url: `${base}/v1/models?limit=1`, headers: anthropicProbeHeaders },
      });
    };

    scope.post("/v1/messages", routeOptions(), (req, reply) =>
      forward(req, reply, SESSION, "POST", `/v1/messages${betaQuery(req)}`, true),
    );
    scope.post("/v1/messages/count_tokens", routeOptions(), (req, reply) =>
      forward(req, reply, SESSION, "POST", `/v1/messages/count_tokens${betaQuery(req)}`),
    );
    scope.get("/v1/models", { ...routeOptions(), exposeHeadRoute: false }, (req, reply) =>
      forward(req, reply, SESSION_OR_CATALOG, "GET", `/v1/models${limitQuery(req)}`),
    );
    scope.route({
      method: "HEAD",
      url: "/api/hello",
      ...routeOptions(),
      handler: async (req, reply) => {
        const caller = await identifyProxyCaller(deps, req, "anthropic", SESSION_OR_CATALOG);
        if (caller instanceof ProxyRefusal) return sendRefusal(reply, caller);
        return reply.status(204).header("cache-control", "no-store").send();
      },
    });
  });
}
