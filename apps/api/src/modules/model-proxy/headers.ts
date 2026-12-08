import type { ModelProxyProvider } from "@ocw/contracts";

/**
 * The model proxy's header rules (07.18.1, D-06; RESEARCH §1, Code Example 1). Pure; unit-tested in `headers.test.ts`.
 *
 * Upstream: the client's headers minus a drop set (its own credential, cookies, forwarding and hop-by-hop headers),
 * every `anthropic-*` header verbatim (Claude Code's gateway protocol: "forward as open lists"), the pool credential as
 * the bearer, the OAuth capability appended to `anthropic-beta`, and `accept-encoding: identity` so the stream can be
 * observed. The body is never touched here or anywhere in the proxy.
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

/** Response headers the CLI reads (retry logic, limits, request ids), by provider. Plan 12 adds the OpenAI list. */
const PASS_BACK: Readonly<Record<ModelProxyProvider, { names: ReadonlySet<string>; prefixes: string[] }>> = {
  anthropic: {
    names: new Set(["content-type", "retry-after", "x-should-retry", "request-id", "x-request-id"]),
    prefixes: ["anthropic-ratelimit-"],
  },
  openai: {
    names: new Set(["content-type", "retry-after", "x-request-id"]),
    prefixes: [],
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
