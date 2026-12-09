import type { ModelProxyProvider } from "@ocw/contracts";

/**
 * The model proxy's header rules (07.18.1, D-06; RESEARCH §1-2, Code Example 1). Pure; unit-tested in `headers.test.ts`.
 *
 * Upstream: the client's headers minus a drop set (its own credential, cookies, forwarding and hop-by-hop headers), the
 * pool credential as the bearer and `accept-encoding: identity` so the stream can be observed.
 * - Anthropic: every `anthropic-*` header verbatim (Claude Code's gateway protocol: "forward as open lists") and the
 *   OAuth capability appended to `anthropic-beta`.
 * - OpenAI: Codex's own headers (`x-codex-*`, `session_id`, `originator`, `version`, …) verbatim, minus the headers that
 *   would retarget the request to another organization, project or ChatGPT workspace. A deny list, not an allow list:
 *   the exact header set Codex sends to a custom provider is not documented (RESEARCH A6).
 * The body is never touched here or anywhere in the proxy.
 *
 * Downstream: an allow list only, so no upstream credential, cookie or `www-authenticate` reaches the device.
 */

/** The beta Anthropic requires for an OAuth (setup-token) bearer; without it the request fails with 401. */
export const OAUTH_BETA = "oauth-2025-04-20";

/** Never forwarded upstream: the client's credential, cookies, forwarding and hop-by-hop headers. */
const DROP = new Set([
  "authorization",
  "x-api-key",
  "proxy-authorization",
  "cookie",
  "host",
  "connection",
  "proxy-connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "content-length",
  "accept-encoding",
  "forwarded",
  "via",
  "x-real-ip",
]);

export type IncomingHeaders = Record<string, string | string[] | undefined>;

/** The upstream request headers for Anthropic, rebuilt from the client's with the pool setup-token as the bearer. */
export function anthropicUpstreamHeaders(incoming: IncomingHeaders, setupToken: string): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(incoming)) {
    const name = key.toLowerCase();
    if (value === undefined || DROP.has(name) || name.startsWith("x-forwarded-")) continue;
    out.set(name, Array.isArray(value) ? value.join(",") : value);
  }
  // Append, never filter: new CLI releases add betas the proxy must not know about.
  const betas = (out.get("anthropic-beta") ?? "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);
  if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA);
  out.set("anthropic-beta", [...new Set(betas)].join(","));
  out.set("authorization", `Bearer ${setupToken}`);
  out.set("accept-encoding", "identity");
  return out;
}

/**
 * Never forwarded to OpenAI on top of `DROP`: the client's choice of billing organization, project or ChatGPT workspace
 * (the server-held account decides those; T-07.18.1-12-05).
 */
const OPENAI_DROP = new Set(["openai-organization", "openai-project", "chatgpt-account-id"]);

/** The upstream request headers for OpenAI, rebuilt from Codex's with the server-held ChatGPT access token as the bearer. */
export function openaiUpstreamHeaders(incoming: IncomingHeaders, accessToken: string): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(incoming)) {
    const name = key.toLowerCase();
    if (value === undefined || DROP.has(name) || OPENAI_DROP.has(name) || name.startsWith("x-forwarded-")) {
      continue;
    }
    out.set(name, Array.isArray(value) ? value.join(",") : value);
  }
  out.set("authorization", `Bearer ${accessToken}`);
  out.set("accept-encoding", "identity");
  return out;
}

/** The Messages API version the server's own probe sends (07.18.1 review WR-05). */
export const ANTHROPIC_PROBE_VERSION = "2023-06-01";

/**
 * The headers of the server's own credential probe (07.18.1 review WR-05): built only on the server, never from the
 * client's. Anthropic: the setup-token, the API version and the OAuth beta only.
 */
export function anthropicProbeHeaders(setupToken: string): Headers {
  return new Headers({
    authorization: `Bearer ${setupToken}`,
    "anthropic-version": ANTHROPIC_PROBE_VERSION,
    "anthropic-beta": OAUTH_BETA,
    "accept-encoding": "identity",
  });
}

/** OpenAI's probe headers (review WR-05): the server-held ChatGPT access token only. */
export function openaiProbeHeaders(accessToken: string): Headers {
  return new Headers({ authorization: `Bearer ${accessToken}`, "accept-encoding": "identity" });
}

/** Response headers the CLI reads (retry logic, limits, request ids), by provider. */
const PASS_BACK: Readonly<Record<ModelProxyProvider, { names: ReadonlySet<string>; prefixes: string[] }>> = {
  anthropic: {
    names: new Set(["content-type", "retry-after", "x-should-retry", "request-id", "x-request-id"]),
    prefixes: ["anthropic-ratelimit-"],
  },
  openai: {
    names: new Set(["content-type", "retry-after", "x-request-id", "openai-processing-ms", "openai-version"]),
    prefixes: ["x-ratelimit-"],
  },
};

/** The upstream response headers passed back to the device: the provider's allow list, nothing else. */
export function passBackHeaders(upstream: Headers, provider: ModelProxyProvider): Record<string, string> {
  const rule = PASS_BACK[provider];
  const out: Record<string, string> = {};
  for (const [name, value] of upstream) {
    if (rule.names.has(name) || rule.prefixes.some((p) => name.startsWith(p))) out[name] = value;
  }
  return out;
}
