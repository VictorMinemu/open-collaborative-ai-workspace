import { describe, expect, it } from "vitest";
import {
  anthropicProbeHeaders,
  anthropicUpstreamHeaders,
  OAUTH_BETA,
  openaiProbeHeaders,
  openaiUpstreamHeaders,
  passBackHeaders,
} from "./headers";

/**
 * Phase 07.18.1-10 (D-06, ADR-0057): the pure header rules of the Anthropic proxy. Upstream headers are rebuilt from
 * the client's minus a drop set, with the pool setup-token as the bearer and the OAuth beta appended; the answer passes
 * back an allow list only, so no upstream credential or cookie ever reaches the device.
 */

const SETUP = ["sk", "ant", "oat01", "T"].join("-");

describe("anthropicUpstreamHeaders", () => {
  const incoming = {
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "a, b,oauth-2025-04-20",
    "x-api-key": "k",
    authorization: "Bearer jwt",
    cookie: "c",
    "x-forwarded-for": "1.2.3.4",
    "x-forwarded-proto": "https",
    forwarded: "for=x",
    "accept-encoding": "gzip",
    "x-claude-code-session-id": "s",
    host: "api.example.test",
    "content-length": "42",
    connection: "keep-alive",
    "keep-alive": "timeout=5",
    "transfer-encoding": "chunked",
    te: "trailers",
    trailer: "x",
    upgrade: "h2c",
    "proxy-authorization": "Basic x",
    expect: "100-continue",
    "content-type": "application/json",
    "anthropic-dangerous-direct-browser-access": "true",
  };

  it("swaps the credential, appends the OAuth beta once and keeps every other anthropic-* header", () => {
    const out = anthropicUpstreamHeaders(incoming, SETUP);
    expect(out.get("authorization")).toBe(`Bearer ${SETUP}`);
    expect(out.get("anthropic-beta")).toBe("a,b,oauth-2025-04-20");
    expect(out.get("anthropic-version")).toBe("2023-06-01");
    expect(out.get("anthropic-dangerous-direct-browser-access")).toBe("true");
    expect(out.get("x-claude-code-session-id")).toBe("s");
    expect(out.get("content-type")).toBe("application/json");
    expect(out.get("accept-encoding")).toBe("identity");
  });

  it("drops the client credential, cookies, forwarding and hop-by-hop headers", () => {
    const out = anthropicUpstreamHeaders(incoming, SETUP);
    for (const name of [
      "x-api-key",
      "cookie",
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-proto",
      "host",
      "content-length",
      "connection",
      "keep-alive",
      "transfer-encoding",
      "te",
      "trailer",
      "upgrade",
      "proxy-authorization",
      "expect",
    ]) {
      expect(out.has(name), name).toBe(false);
    }
    expect([...out.values()].join("\n")).not.toContain("jwt");
  });

  it("adds the OAuth beta when the client sent none, and never filters other beta values", () => {
    expect(anthropicUpstreamHeaders({}, SETUP).get("anthropic-beta")).toBe(OAUTH_BETA);
    expect(
      anthropicUpstreamHeaders({ "anthropic-beta": ["x-2025", "y-2026"] }, SETUP).get("anthropic-beta"),
    ).toBe("x-2025,y-2026,oauth-2025-04-20");
    expect(OAUTH_BETA).toBe("oauth-2025-04-20");
  });
});

describe("passBackHeaders", () => {
  it("passes back the CLI's retry and limit headers and nothing else", () => {
    const upstream = new Headers({
      "content-type": "text/event-stream",
      "retry-after": "30",
      "x-should-retry": "true",
      "request-id": "req_1",
      "x-request-id": "req_2",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": "1700000000",
      "set-cookie": "s=1",
      authorization: `Bearer ${SETUP}`,
      "www-authenticate": "Bearer",
      "content-length": "10",
      "content-encoding": "gzip",
      "transfer-encoding": "chunked",
      "cf-ray": "x",
    });
    expect(passBackHeaders(upstream, "anthropic")).toEqual({
      "content-type": "text/event-stream",
      "retry-after": "30",
      "x-should-retry": "true",
      "request-id": "req_1",
      "x-request-id": "req_2",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": "1700000000",
    });
  });
});

/**
 * Phase 07.18.1-12 (D-06, D-07, T-07.18.1-12-03/05): the OpenAI side. Codex's headers pass upstream minus the same drop
 * set plus the headers that would retarget billing (`openai-organization`, `openai-project`, `chatgpt-account-id`);
 * the server-held ChatGPT access token is the bearer.
 */
describe("openaiUpstreamHeaders", () => {
  const incoming = {
    authorization: "Bearer jwt",
    "x-codex-turn-state": "t",
    "x-codex-beta-features": "f",
    session_id: "s",
    originator: "codex",
    version: "0.172.0",
    "openai-organization": "o",
    "openai-project": "p",
    "chatgpt-account-id": "acc",
    cookie: "c",
    "x-forwarded-for": "x",
    forwarded: "for=x",
    "x-api-key": "k",
    host: "api.example.test",
    "content-length": "42",
    connection: "keep-alive",
    "accept-encoding": "br",
    "content-type": "application/json",
    accept: "text/event-stream",
  };

  it("puts the access token as the bearer and keeps Codex's own headers", () => {
    const out = openaiUpstreamHeaders(incoming, "AT");
    expect(out.get("authorization")).toBe("Bearer AT");
    expect(out.get("x-codex-turn-state")).toBe("t");
    expect(out.get("x-codex-beta-features")).toBe("f");
    expect(out.get("session_id")).toBe("s");
    expect(out.get("originator")).toBe("codex");
    expect(out.get("version")).toBe("0.172.0");
    expect(out.get("content-type")).toBe("application/json");
    expect(out.get("accept")).toBe("text/event-stream");
    expect(out.get("accept-encoding")).toBe("identity");
  });

  it("drops billing-target, credential, cookie, forwarding and hop-by-hop headers", () => {
    const out = openaiUpstreamHeaders(incoming, "AT");
    for (const name of [
      "openai-organization",
      "openai-project",
      "chatgpt-account-id",
      "cookie",
      "x-forwarded-for",
      "forwarded",
      "x-api-key",
      "host",
      "content-length",
      "connection",
    ]) {
      expect(out.has(name), name).toBe(false);
    }
    expect([...out.values()].join("\n")).not.toContain("jwt");
    // Never an Anthropic beta on an OpenAI request.
    expect(out.has("anthropic-beta")).toBe(false);
  });
});

describe("passBackHeaders (openai)", () => {
  it("passes back Codex's retry, limit and request-id headers and nothing else", () => {
    const upstream = new Headers({
      "content-type": "text/event-stream",
      "retry-after": "30",
      "x-request-id": "req_1",
      "openai-processing-ms": "12",
      "openai-version": "2020-10-01",
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-tokens": "9",
      "set-cookie": "s=1",
      authorization: "Bearer AT",
      "www-authenticate": "Bearer",
      "openai-organization": "org-x",
      "content-encoding": "gzip",
      "cf-ray": "x",
    });
    expect(passBackHeaders(upstream, "openai")).toEqual({
      "content-type": "text/event-stream",
      "retry-after": "30",
      "x-request-id": "req_1",
      "openai-processing-ms": "12",
      "openai-version": "2020-10-01",
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-tokens": "9",
    });
  });
});

describe("probe headers (review WR-05): built from the credential only", () => {
  it("Anthropic: the setup-token, the API version and the OAuth beta, nothing else", () => {
    expect(Object.fromEntries(anthropicProbeHeaders(SETUP))).toEqual({
      authorization: `Bearer ${SETUP}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": OAUTH_BETA,
      "accept-encoding": "identity",
    });
  });

  it("OpenAI: the access token only", () => {
    expect(Object.fromEntries(openaiProbeHeaders("access-token-1"))).toEqual({
      authorization: "Bearer access-token-1",
      "accept-encoding": "identity",
    });
  });
});
