import type { ModelProxyUse } from "@ocw/contracts";
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import type { App, Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import {
  authenticateProxyRequest,
  identifyProxyCaller,
  type ProxyAuthDeps,
  ProxyRefusal,
  proxyRateKey,
  proxyRefusal,
  sendRefusal,
} from "./auth";
import { forwardUpstream } from "./forward";
import { anthropicUpstreamHeaders } from "./headers";

/** The fixed Anthropic host (D-01). Tests replace it only through `OCW_MODEL_PROXY_ANTHROPIC_BASE_URL` (refused in production). */
export const ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

/** 32 MiB: Anthropic's own request limit; the API's global 2 MiB would refuse long contexts and images. */
export const MODEL_PROXY_BODY_LIMIT = 32 * 1024 * 1024;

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

/** The error a 4xx/5xx thrown in this scope becomes: Anthropic's envelope, never the API's own `{ error: { code } }`. */
function refusalOf(err: FastifyError | Error): ProxyRefusal {
  if (err instanceof ProxyRefusal) return err;
  const status = err instanceof HttpError ? err.statusCode : ((err as FastifyError).statusCode ?? 500);
  if (status === 413) {
    return proxyRefusal("anthropic", 413, "request_too_large", "The request is larger than 32 MB.");
  }
  if (status === 429) {
    return proxyRefusal(
      "anthropic",
      429,
      "rate_limit_error",
      "Too many requests to the model proxy. Try again shortly.",
    );
  }
  if (status === 404) return proxyRefusal("anthropic", 404, "not_found_error", "Not found.");
  if (status < 500) return proxyRefusal("anthropic", status, "invalid_request_error", "Invalid request.");
  return proxyRefusal("anthropic", 500, "api_error", "Internal error in the model proxy.");
}

/**
 * The Anthropic side of the model proxy (07.18.1, D-01, D-05, D-06; ADR-0055), mounted at
 * `/api/v1/model-proxy/anthropic` = Claude Code's `ANTHROPIC_BASE_URL` on a proxy device. Only the upstream paths Claude
 * Code uses exist here; anything else answers 404 `not_found_error` and never reaches upstream:
 *
 * - `POST /v1/messages` and `POST /v1/messages/count_tokens` (session credential; `?beta=` forwarded);
 * - `GET /v1/models` (session or catalog credential; `?limit=` forwarded);
 * - `HEAD /api/hello` (Claude Code's startup probe: authenticated, 204, never upstream).
 *
 * Bodies are read as raw bytes (`application/json` only, up to `MODEL_PROXY_BODY_LIMIT`) and forwarded unchanged.
 * Every route is `authz: "device"`: the per-request check (`auth.ts`) has the resolver decide `device.link`.
 */
export function registerAnthropicProxyRoutes(app: App, core: Core, deps: ProxyAuthDeps): void {
  const egress = egressFor(core.env);
  const base = (core.env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL ?? ANTHROPIC_UPSTREAM).replace(/\/+$/, "");

  app.register(
    async (raw) => {
      const scope = raw as App;
      // The exact bytes: the body is forwarded byte-identical (prompt caching and preserved thinking depend on it).
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser(
        "application/json",
        { parseAs: "buffer", bodyLimit: MODEL_PROXY_BODY_LIMIT },
        (_req, body, done) => done(null, body),
      );
      scope.setErrorHandler(async (err: FastifyError, req, reply) => {
        const refusal = refusalOf(err);
        if (refusal.statusCode >= 500) {
          // Only the error's code: a database error's detail can quote the failing row.
          req.log.error({ code: (err as { code?: unknown }).code ?? null }, "model proxy request failed");
        }
        return sendRefusal(reply, refusal);
      });
      // Any other path or method under this prefix: the provider's 404, never upstream (API coverage).
      scope.setNotFoundHandler((_req, reply) =>
        sendRefusal(reply, proxyRefusal("anthropic", 404, "not_found_error", "Not found.")),
      );

      /**
       * Each route's own options (the rate-limit plugin adds hooks to a route's options, never to share). The limit is
       * per proxy credential (`OCW_MODEL_PROXY_RATE_PER_MINUTE`, keyed by a hash of the bearer, never the bearer), in
       * Redis across replicas, counted before the body is read; over it the CLI gets Anthropic's 429 envelope.
       */
      const routeOptions = () => ({
        config: {
          authz: "device" as const,
          rateLimit: {
            max: core.env.OCW_MODEL_PROXY_RATE_PER_MINUTE,
            timeWindow: "1 minute",
            keyGenerator: proxyRateKey,
            errorResponseBuilder: () =>
              proxyRefusal(
                "anthropic",
                429,
                "rate_limit_error",
                "Too many requests to the model proxy. Try again shortly.",
              ),
          },
        },
        bodyLimit: MODEL_PROXY_BODY_LIMIT,
        schema: { hide: true },
      });

      /** Authenticate, rebuild the headers and stream the upstream answer back. */
      const forward = async (
        req: FastifyRequest,
        reply: FastifyReply,
        uses: readonly ModelProxyUse[],
        method: "GET" | "POST",
        path: string,
      ) => {
        const caller = await authenticateProxyRequest(deps, req, "anthropic", uses);
        if (caller instanceof ProxyRefusal) return sendRefusal(reply, caller);
        const body = method === "POST" ? req.body : undefined;
        if (method === "POST" && !Buffer.isBuffer(body)) {
          return sendRefusal(
            reply,
            proxyRefusal("anthropic", 400, "invalid_request_error", "The request body must be JSON."),
          );
        }
        return forwardUpstream({
          egress,
          provider: "anthropic",
          caller,
          url: `${base}${path}`,
          method,
          headers: anthropicUpstreamHeaders(req.headers, caller.credential),
          ...(Buffer.isBuffer(body) ? { body } : {}),
          req,
          reply,
        });
      };

      scope.post("/v1/messages", routeOptions(), (req, reply) =>
        forward(req, reply, SESSION, "POST", `/v1/messages${betaQuery(req)}`),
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
    },
    { prefix: "/model-proxy/anthropic" },
  );
}
