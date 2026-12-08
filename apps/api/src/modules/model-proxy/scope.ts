import type { ModelProxyProvider } from "@ocw/contracts";
import type { FastifyError } from "fastify";
import type { App, Core } from "../../core";
import {
  PROXY_RATE_LIMITED,
  proxyCredentialHook,
  proxyRateKey,
  proxyRefusal,
  refusalOfError,
  sendRefusal,
} from "./auth";

/** 32 MiB: Anthropic's own request limit; the API's global 2 MiB would refuse long contexts and images. */
export const MODEL_PROXY_BODY_LIMIT = 32 * 1024 * 1024;

/** A provider route's own options (fresh per route: the rate-limit plugin adds hooks to a route's options). */
export type ProxyRouteOptions = () => {
  config: {
    authz: "device";
    rateLimit: {
      max: number;
      timeWindow: string;
      keyGenerator: typeof proxyRateKey;
      errorResponseBuilder: () => ReturnType<typeof proxyRefusal>;
    };
  };
  bodyLimit: number;
  schema: { hide: true };
};

/**
 * One provider's encapsulated scope of the model proxy (07.18.1, D-05, D-06; ADR-0055) under
 * `/model-proxy/<provider>`, the same for Anthropic and OpenAI:
 *
 * - bodies are read as raw bytes (`application/json` only, up to `MODEL_PROXY_BODY_LIMIT`) and forwarded unchanged
 *   (prompt caching and preserved reasoning depend on the exact bytes);
 * - any 4xx/5xx thrown in the scope answers in the provider's own error envelope (`refusalOfError`); a 5xx logs the
 *   error's code only (a database error's detail can quote the failing row);
 * - any other path or method under the prefix answers the provider's 404 and never reaches upstream (API coverage);
 * - every request's bearer is verified as a model-proxy JWT first (`proxyCredentialHook`, a scope `onRequest` hook, no
 *   database): without one the answer is the provider's 401 before the body is read or a rate-limit bucket is used
 *   (review CR-01);
 * - every route is `authz: "device"` (the per-request check in `auth.ts` has the resolver decide `device.link`) with a
 *   per-session rate limit (`OCW_MODEL_PROXY_RATE_PER_MINUTE`, keyed by the verified claims' organization, device and
 *   subject, never the bearer, in Redis across replicas, counted before the body is read) and is hidden from the
 *   OpenAPI document.
 */
export function registerProxyScope(
  app: App,
  core: Core,
  provider: ModelProxyProvider,
  routes: (scope: App, routeOptions: ProxyRouteOptions) => void,
): void {
  app.register(
    async (raw) => {
      const scope = raw as App;
      // Before the route-level rate limit (also `onRequest`) and before any body byte is read (review CR-01).
      scope.addHook("onRequest", proxyCredentialHook(core, provider));
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser(
        "application/json",
        { parseAs: "buffer", bodyLimit: MODEL_PROXY_BODY_LIMIT },
        (_req, body, done) => done(null, body),
      );
      scope.setErrorHandler(async (err: FastifyError, req, reply) => {
        const refusal = refusalOfError(provider, err);
        if (refusal.statusCode >= 500) {
          req.log.error({ code: (err as { code?: unknown }).code ?? null }, "model proxy request failed");
        }
        return sendRefusal(reply, refusal);
      });
      scope.setNotFoundHandler((_req, reply) =>
        sendRefusal(reply, proxyRefusal(provider, 404, "not_found_error", "Not found.")),
      );
      const routeOptions: ProxyRouteOptions = () => ({
        config: {
          authz: "device",
          rateLimit: {
            max: core.env.OCW_MODEL_PROXY_RATE_PER_MINUTE,
            timeWindow: "1 minute",
            keyGenerator: proxyRateKey,
            errorResponseBuilder: () => proxyRefusal(provider, 429, "rate_limit_error", PROXY_RATE_LIMITED),
          },
        },
        bodyLimit: MODEL_PROXY_BODY_LIMIT,
        schema: { hide: true },
      });
      routes(scope, routeOptions);
    },
    { prefix: `/model-proxy/${provider}` },
  );
}
