import type { ApiModule, Core } from "../../core";
import { createPermissionService } from "../organization";
import type { ModelProxySessionPort } from "../work-session";
import { registerAnthropicProxyRoutes } from "./route-anthropic";
import { registerOpenaiProxyRoutes } from "./route-openai";

export {
  authenticateProxyRequest,
  failOverProxyCaller,
  identifyProxyCaller,
  openCredential,
  type ProxyAuthDeps,
  type ProxyCaller,
  type ProxyIdentity,
  ProxyRefusal,
  type ProxyRefusalKind,
  proxyRefusal,
  refusalOfError,
} from "./auth";
export {
  type AuthProbe,
  type ForwardFailover,
  forwardUpstream,
  MAX_ERROR_BODY_BYTES,
  MODEL_PROXY_PROBE_POLICY,
  MODEL_PROXY_STREAM_POLICY,
  type StreamObserver,
} from "./forward";
export {
  ANTHROPIC_PROBE_VERSION,
  anthropicProbeHeaders,
  anthropicUpstreamHeaders,
  OAUTH_BETA,
  openaiProbeHeaders,
  openaiUpstreamHeaders,
  passBackHeaders,
} from "./headers";
export {
  type AccountVerdict,
  cappedRetryAfter,
  classifyStreamEvent,
  classifyUpstream,
  MAX_RETRY_AFTER_SECONDS,
  type UpstreamVerdict,
} from "./limits";
export { ANTHROPIC_UPSTREAM } from "./route-anthropic";
export { OPENAI_UPSTREAM } from "./route-openai";
export { MODEL_PROXY_BODY_LIMIT } from "./scope";

export interface ModelProxyDeps {
  /** The work-session module's view of proxied sessions (`WorkSessionModule.proxyPort`). */
  sessions: ModelProxySessionPort;
}

/**
 * model-proxy module (Phase 07.18.1, D-01, D-04 … D-06, D-09, D-10; ADR-0057): the API's model proxy for the account
 * pool. A proxy device's CLI (Claude Code or Codex) sends its model requests to the API with a
 * per-session model-proxy JWT; the proxy re-checks the credential, the device and the session on every request, picks
 * the session's sticky pool account, attaches that account's credential server-side and forwards to the provider's
 * fixed host through the egress guard, streaming the answer back unbuffered. Account credentials never leave the
 * server; bodies, header maps, SSE lines and credentials never reach a log, an audit row or the database.
 *
 * Routes (all under `/api/v1/model-proxy`, `authz: "device"`, hidden from the OpenAPI document):
 * - `POST /anthropic/v1/messages`, `POST /anthropic/v1/messages/count_tokens` (session credential);
 * - `GET /anthropic/v1/models` (session or catalog credential);
 * - `HEAD /anthropic/api/hello` (authenticated probe, 204, never upstream);
 * - any other path or method under `/anthropic`: 404 `not_found_error`, never upstream;
 * - `POST /openai/v1/responses` (session credential, on the session's server-held ChatGPT account);
 * - `GET /openai/v1/models` (session or catalog credential);
 * - any other path or method under `/openai`: 404 `{"error":{"code":"not_found"}}`, never upstream.
 */
export function createModelProxyModule(core: Core, deps: ModelProxyDeps): ApiModule {
  const perms = createPermissionService(core);
  return {
    name: "model-proxy",
    register(app) {
      const auth = { core, perms, sessions: deps.sessions };
      registerAnthropicProxyRoutes(app, core, auth);
      registerOpenaiProxyRoutes(app, core, auth);
    },
  };
}
