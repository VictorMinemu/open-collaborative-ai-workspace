import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { RuntimeId } from "./session-events";

/**
 * Phase 07.18.1 (D-01, D-04, ADR-0057): the model proxy's vocabulary. The API holds every account-pool credential and
 * attaches it server-side; a device reaches the provider only through `<server>/api/v1/model-proxy/<provider>` with a
 * per-session proxy credential minted at send time.
 *
 * Imports only `zod`, `common` and `session-events`. This file defines no schema that goes to a browser, the audit log
 * or a log line: `ModelProxyCredential` travels only inside server → device frames (`SessionAccount.proxy`,
 * `AccountSourcesFrame.catalog` / `.catalogs` in `device-link.ts`).
 */

/** The proxy credential's JWT audience; distinct from the user and device audiences, so it never verifies as either. */
export const MODEL_PROXY_TOKEN_AUDIENCE = "ocw:model-proxy";

/**
 * 12 h: longer than any turn, so a credential never expires mid-turn. Revocation is not by expiry but by the per-request
 * check of the session, device and account (D-05).
 */
export const MODEL_PROXY_TOKEN_TTL_SECONDS = 43_200;

/** A daemon relaunches a CLI between turns when the credential it launched with has less than this left (4 h). */
export const MODEL_PROXY_RENEW_BEFORE_MS = 4 * 3_600_000;

/** `session` = one Work Zone session's inference; `catalog` = device-scoped, `GET /v1/models` only, never inference. */
export const ModelProxyUse = z.enum(["session", "catalog"]);
export type ModelProxyUse = z.infer<typeof ModelProxyUse>;

/**
 * The proxy credential's claims. Strict: an unexpected claim fails. `sub` is the session id for `use: "session"` and the
 * device id for `use: "catalog"`; `dev` is always the device the credential was sent to, `rt` the runtime it serves.
 */
export const ModelProxyTokenClaims = z.strictObject({
  sub: Id,
  org: Id,
  dev: Id,
  rt: RuntimeId,
  use: ModelProxyUse,
  typ: z.literal("model_proxy"),
  epoch: Id.optional(),
  owner: Id.optional(),
  jti: z.uuid(),
  iat: z.number().int(),
  exp: z.number().int(),
  iss: z.string(),
  aud: z.literal(MODEL_PROXY_TOKEN_AUDIENCE),
});
export type ModelProxyTokenClaims = z.infer<typeof ModelProxyTokenClaims>;

/** The upstream families the proxy speaks (a fixed host each, D-01). */
export const ModelProxyProvider = z.enum(["anthropic", "openai"]);
export type ModelProxyProvider = z.infer<typeof ModelProxyProvider>;

/** The upstream a Work Zone runtime reaches through the proxy. */
export const MODEL_PROXY_PROVIDER_OF_RUNTIME: Readonly<Record<RuntimeId, ModelProxyProvider>> = {
  "claude-code": "anthropic",
  codex: "openai",
};

/** The proxy's route prefix on the API. */
export const MODEL_PROXY_PATH = "/api/v1/model-proxy";

/** The path each provider's CLI appends its own routes to (Claude Code adds `/v1/messages`; Codex `/responses`). */
const PROVIDER_SUFFIX: Readonly<Record<ModelProxyProvider, string>> = {
  anthropic: "/anthropic",
  openai: "/openai/v1",
};

/**
 * The base URL a CLI is pointed at: Claude Code's `ANTHROPIC_BASE_URL` = `<server>/api/v1/model-proxy/anthropic`,
 * Codex's provider `base_url` = `<server>/api/v1/model-proxy/openai/v1`. Built by the daemon from its own configured
 * server URL (never sent over the wire); keeps a path prefix, drops a query or fragment. Throws on a non-http(s) URL.
 */
export function modelProxyBaseUrl(serverUrl: string, provider: ModelProxyProvider): string {
  const url = new URL(serverUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("The server URL must use http or https");
  }
  const prefix = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${prefix}${MODEL_PROXY_PATH}${PROVIDER_SUFFIX[provider]}`;
}

/**
 * A proxy credential as it travels to one device (server → device frames only). Never logged, never stored on the
 * device beyond memory, never written to `device_commands` (added only to the frame actually sent, the PD-02 rule).
 */
export const ModelProxyCredential = z.strictObject({
  token: z.string().min(20).max(4096),
  expiresAt: IsoDateTime,
});
export type ModelProxyCredential = z.infer<typeof ModelProxyCredential>;
