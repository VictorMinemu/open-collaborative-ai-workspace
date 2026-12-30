import type { ModelProxyUse } from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { App, Core } from "../../core";
import { egressFor } from "../../lib/egress";
import {
  authenticateProxyRequest,
  failOverProxyCaller,
  type ProxyAuthDeps,
  ProxyRefusal,
  proxyRefusal,
  sendRefusal,
} from "./auth";
import { forwardUpstream } from "./forward";
import { openaiProbeHeaders, openaiUpstreamHeaders } from "./headers";
import { registerProxyScope } from "./scope";
import { proxyUsageSink } from "./usage";

/**
 * The fixed OpenAI base (D-07, upstream (a)): the official Sign in with ChatGPT route for plan usage, never the ChatGPT
 * backend and never chosen by the request. Tests replace it only through `OCW_MODEL_PROXY_OPENAI_BASE_URL` (refused in
 * production).
 */
export const OPENAI_UPSTREAM = "https://api.openai.com/v1";

const SESSION: readonly ModelProxyUse[] = ["session"];
const SESSION_OR_CATALOG: readonly ModelProxyUse[] = ["session", "catalog"];

/** `GET /v1/models?client_version=` (a version string) is the only query forwarded anywhere on the OpenAI side. */
function clientVersionQuery(req: FastifyRequest): string {
  const raw = (req.query as Record<string, unknown> | undefined)?.client_version;
  return typeof raw === "string" && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/.test(raw)
    ? `?client_version=${encodeURIComponent(raw)}`
    : "";
}

/**
 * The OpenAI side of the model proxy (07.18.1, D-03, D-05, D-07, D-09; ADR-0057), mounted at
 * `/api/v1/model-proxy/openai` + `/v1` = Codex's custom-provider `base_url` on a proxy device. Requests run on the
 * session's server-held ChatGPT account, whose access token the server alone holds and refreshes (`auth.ts`). Only the
 * paths Codex uses for a turn exist here; anything else (`/v1/chat/completions`, `/v1/files`, `/v1/realtime`, other
 * methods) answers 404 in OpenAI's envelope and never reaches upstream:
 *
 * - `POST /v1/responses` (session credential; no query forwarded);
 * - `GET /v1/models` (session or catalog credential; `?client_version=` forwarded).
 *
 * The scope's parser, limits and error envelopes are `registerProxyScope`'s.
 */
export function registerOpenaiProxyRoutes(app: App, core: Core, deps: ProxyAuthDeps): void {
  const egress = egressFor(core.env);
  const base = (core.env.OCW_MODEL_PROXY_OPENAI_BASE_URL ?? OPENAI_UPSTREAM).replace(/\/+$/, "");

  registerProxyScope(app, core, "openai", (scope, routeOptions) => {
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
      const authenticate = () => authenticateProxyRequest(deps, req, "openai", uses, generation);
      const caller = await authenticate();
      if (caller instanceof ProxyRefusal) return sendRefusal(reply, caller);
      const body = method === "POST" ? req.body : undefined;
      if (method === "POST" && !Buffer.isBuffer(body)) {
        return sendRefusal(
          reply,
          proxyRefusal("openai", 400, "invalid_request_error", "The request body must be JSON."),
        );
      }
      const usage = generation ? proxyUsageSink(deps, caller, "openai") : undefined;
      return forwardUpstream({
        egress,
        provider: "openai",
        caller,
        url: `${base}${path}`,
        method,
        headers: (credential) => openaiUpstreamHeaders(req.headers, credential),
        ...(Buffer.isBuffer(body) ? { body } : {}),
        req,
        reply,
        ...(usage ? { usage, current: authenticate } : {}),
        // D-09 (plan 16): a plan limit or a dead credential before the first byte moves to the session's next account.
        failover: {
          next: (from, verdict, move, cut) =>
            failOverProxyCaller(deps, req, "openai", from, verdict, move, cut),
        },
        // Review WR-05: a dead sign-in retires the account only when this server-built request is refused too.
        probe: { url: `${base}/models`, headers: openaiProbeHeaders },
      });
    };

    scope.post("/v1/responses", routeOptions(), (req, reply) =>
      forward(req, reply, SESSION, "POST", "/responses", true),
    );
    scope.get("/v1/models", { ...routeOptions(), exposeHeadRoute: false }, (req, reply) =>
      forward(req, reply, SESSION_OR_CATALOG, "GET", `/models${clientVersionQuery(req)}`),
    );
  });
}
