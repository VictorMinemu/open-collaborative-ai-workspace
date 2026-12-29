import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  createFakeComposio,
  type FakeComposioHandler,
  FAKE_COMPOSIO_KEY as key,
} from "../../../../../../infra/fake-model/fake-composio.mjs";
import { createEgress } from "../../../lib/egress";
import { callTool, listTools } from "../mcp-client";
import { createComposioProvider, isProviderUrl, providerHttpError, SESSION_PREFIX } from "./composio";
import type { ConnectionProvider } from "./types";

let fake: FakeComposioHandler;
let provider: ConnectionProvider;
let baseUrl: string;
const server = createServer((req, res) => fake(req, res, new URL(req.url ?? "/", baseUrl)));
const egress = createEgress({ platformHosts: [], testHosts: new Map([["fake-mcp", "127.0.0.1"]]) });
const cache = new Map<string, string>();
const deps = {
  egress,
  readKey: async () => key,
  sessionCache: {
    get: async (k: string) => cache.get(k) ?? null,
    set: async (k: string, v: string) => {
      cache.set(k, v);
    },
    del: async (k: string) => {
      cache.delete(k);
    },
  },
};
const ctx = { organizationId: "org" };
const input = {
  toolkit: "gmail",
  accountId: "member-account",
  callbackUrl: "https://example.org/return?state=value",
};
const ref = {
  provider: "composio",
  toolkit: "gmail",
  accountId: input.accountId,
  externalAccountId: "ca_1",
} as const;
const noFetch = vi.fn(() => {
  throw Error("global fetch");
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("test host");
  const publicBase = `http://fake-mcp:${address.port}`;
  baseUrl = `${publicBase}/composio`;
  fake = createFakeComposio({ publicBase });
  provider = createComposioProvider({ ...deps, baseUrl });
  vi.stubGlobal("fetch", noFetch);
});
beforeEach(() => {
  fake.control({ reset: true });
  cache.clear();
});
afterAll(() => {
  vi.unstubAllGlobals();
  server.close();
  expect(noFetch).not.toHaveBeenCalled();
});

async function signIn() {
  const link = await provider.connectLink(ctx, input);
  const account = { ...ref, externalAccountId: link.externalAccountId };
  expect(link.expiresAt.getTime()).toBeGreaterThan(Date.now());
  expect(await provider.status(ctx, account)).toBe("pending");
  expect((await egress.fetch(`${link.authorizeUrl}?decision=allow`)).status).toBe(302);
  expect(await provider.status(ctx, account)).toBe("active");
  return account;
}

it("checks the key, reuses a managed config, and binds the account to its toolkit and Tandem user", async () => {
  await provider.testKey(key);
  expect(fake.state().hits).toEqual({ "GET /auth_configs": 1 });
  const account = await signIn();
  const first = fake.state().lastLink;
  expect(first).toEqual({
    user_id: input.accountId,
    auth_config_id: expect.stringMatching(/^ac_/),
    callback_url: input.callbackUrl,
  });
  await provider.connectLink(ctx, input);
  expect(fake.state().hits["POST /auth_configs"]).toBe(1);
  expect(fake.state().lastLink).toEqual(first);
  for (const change of [{ accountId: "other" }, { toolkit: "slack" }])
    await expect(provider.status(ctx, { ...account, ...change })).rejects.toMatchObject({
      code: "bad_response",
    });
  await provider.revoke(ctx, account);
  expect(fake.state().hits["DELETE /connected_accounts/:id"]).toBe(1);
  expect(await provider.status(ctx, account)).toBe("gone");
  await provider.revoke(ctx, account);
});

it("pins one account with no meta tools, reuses its session and replaces a missing session once", async () => {
  const account = await signIn();
  const { target, auth } = await provider.mcpEndpoint(ctx, account);
  expect(fake.state().lastSession).toEqual({
    user_id: input.accountId,
    toolkits: { enable: ["gmail"] },
    connected_accounts: { gmail: [account.externalAccountId] },
    manage_connections: { enable: false },
    workbench: { enable: false },
    proxy_execute: { enable: false },
    search: { enable: false },
    execute: { enable_multi_execute: false },
    preload: { tools: "all" },
  });
  expect(auth).toEqual({ headerName: "x-api-key", headerValue: key });
  expect((await listTools(egress, target, auth)).map((t) => t.name)).toEqual([
    "GMAIL_FETCH_EMAILS",
    "GMAIL_SEND_EMAIL",
  ]);
  const result = await callTool(
    egress,
    target,
    auth,
    { name: "GMAIL_FETCH_EMAILS", arguments: {} },
    { redact: [] },
  );
  expect(result.content).toContain("GMAIL_FETCH_EMAILS");
  expect((await provider.mcpEndpoint(ctx, account)).target).toEqual(target);
  expect(fake.state().hits["POST /tool_router/session"]).toBe(1);
  expect([...cache.keys()]).toEqual([`${SESSION_PREFIX}org:member-account`]);
  expect([...cache.values()].join()).not.toContain(key);
  fake.control({ expireSessions: true });
  expect((await provider.mcpEndpoint(ctx, account)).target.url).not.toEqual(target.url);
  expect(fake.state().hits["POST /tool_router/session"]).toBe(2);
  expect(new Set(fake.state().keysSeen)).toEqual(new Set([createHash("sha256").update(key).digest("hex")]));
  await provider.revoke(ctx, account);
  expect(cache.size).toBe(0);
});

it.each(["invalid_key", "forbidden", "rate_limited", "plan_limit", "down"] as const)(
  "maps %s to a closed code without data",
  async (mode) => {
    fake.control({ mode });
    const code = mode === "down" ? "unreachable" : mode;
    await expect(provider.testKey(key)).rejects.toMatchObject({
      code,
      message: `${code} (${new URL(baseUrl).host})`,
      ...(mode === "rate_limited" && { retryAfterSeconds: 1 }),
    });
  },
);

it("classifies MCP errors only for provider sessions, including a gone session", async () => {
  const account = await signIn();
  const { target, auth } = await provider.mcpEndpoint(ctx, account);
  for (const mode of ["invalid_key", "forbidden", "plan_limit", "rate_limited", "down", "ok"] as const) {
    fake.control({ mode, expireSessions: mode === "ok" });
    await expect(listTools(egress, target, auth)).rejects.toMatchObject({
      code: mode === "ok" ? "not_found" : mode === "down" ? "unreachable" : mode,
    });
  }
});

it("distinguishes plan and short limits even when scope is absent", async () => {
  expect(
    (await providerHttpError(Response.json({ error: { code: 7800 } }, { status: 429 }), "example.org")).code,
  ).toBe("plan_limit");
  expect(
    (
      await providerHttpError(
        Response.json({}, { status: 429, headers: { "x-ratelimit-scope": "managed_app" } }),
        "example.org",
      )
    ).code,
  ).toBe("plan_limit");
});

function replying(...responses: Response[]) {
  return createComposioProvider({
    ...deps,
    baseUrl,
    egress: {
      fetch: async () => {
        const response = responses.shift();
        if (!response) throw Error(key);
        return response;
      },
    },
  });
}
it("rejects foreign response hosts, credentials, scheme downgrades and malformed responses", async () => {
  const origin = "https://backend.composio.dev";
  const hosted = "https://connect.composio.dev/link/ln_example";
  expect(isProviderUrl(origin, hosted)).toBe(true);
  expect(isProviderUrl("https://proxy.example.org", hosted)).toBe(false);
  expect(isProviderUrl(origin, "https://app.composio.dev/session")).toBe(true);
  for (const url of [
    "http://backend.composio.dev/s",
    "https://composio.dev.example.org",
    "https://a@backend.composio.dev/",
    "https://app.composio.dev:444/s",
    "data:text/plain,a",
  ])
    expect(isProviderUrl(origin, url)).toBe(false);
  const url = "https://other.example/api";
  const account = { user_id: ref.accountId, connected_accounts: { gmail: ["ca_1"] } };
  await expect(
    replying(Response.json({ session_id: "s", config: account, mcp: { url, type: "http" } })).mcpEndpoint(
      ctx,
      ref,
    ),
  ).rejects.toMatchObject({ code: "bad_response" });
  const config = { items: [{ id: "ac_1", toolkit: { slug: "gmail" }, is_composio_managed: true }] };
  await expect(
    replying(
      Response.json(config),
      Response.json({
        connected_account_id: "ca_1",
        expires_at: new Date(Date.now() + 10000).toISOString(),
        redirect_url: url,
      }),
    ).connectLink(ctx, input),
  ).rejects.toMatchObject({ code: "bad_response" });
  await expect(replying(Response.json({})).testKey(key)).rejects.toMatchObject({ code: "bad_response" });
  await expect(replying().testKey(key)).rejects.toMatchObject({ code: "unreachable" });
  expect(cache.size).toBe(0);
});

it.each([
  ["INITIALIZING", false, "pending"],
  ["ACTIVE", true, "needs_sign_in"],
  ["EXPIRED", false, "needs_sign_in"],
  ["FAILED", false, "needs_sign_in"],
  ["UNKNOWN", false, "needs_sign_in"],
])("maps %s conservatively", async (status, is_disabled, expected) => {
  const provider = replying(
    Response.json({ id: "ca_1", user_id: input.accountId, toolkit: { slug: "gmail" }, status, is_disabled }),
  );
  expect(await provider.status(ctx, ref)).toBe(expected);
});
