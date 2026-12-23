import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ApiConnectorsStack,
  apiBot,
  fakeItemsDefinition,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import {
  authorize,
  bundleOf,
  CC_SECRET,
  callback,
  connectionRow,
  fails,
  fakeStats,
  ok,
  PRE_REGISTERED,
  PRE_REGISTERED_CC,
} from "../../testing-connectors";
import { apiDiscoveredAuth, apiOAuthClientOf, grantApiClientCredentials } from "./api-oauth";
import { createApiConnectorServer, createApiConnectorVersion } from "./api-versions";
import { startConnectSignIn } from "./connect-api";
import { accountVersionOf, memberAccounts } from "./credentials";
import { connectFlowKey, startOAuthFlow } from "./flow";

let s: ApiConnectorsStack;
beforeAll(async () => {
  s = await startApiConnectorsStack();
  s.fake.setScenario({ no_iss: true });
}, 60000);
afterAll(async () => await s?.stop());
const definition = (flow: "authorization_code" | "client_credentials" = "authorization_code") =>
  fakeItemsDefinition(s.fakeBase + "/mcp-oauth/mcp", {
    kind: "oauth_company_app",
    flow,
    authorizationUrl: s.fakeBase + "/mcp-oauth/authorize",
    tokenUrl: s.fakeBase + "/mcp-oauth/token",
    scopes: ["records:read"],
  });
async function seed() {
  const core = s.stack.built.core;
  const ctx = { organizationId: s.orgA, userId: s.victorId };
  const { server, version } = await core.db.withTenant(ctx, async (tx) => {
    const def = definition();
    const server = await createApiConnectorServer(tx, {
      name: def.name,
      baseUrl: def.baseUrl,
      authMode: "per_member_oauth",
      createdBy: s.victorId,
    });
    const version = await createApiConnectorVersion(
      tx,
      {
        serverId: server.id,
        definition: def,
        origin: "editor",
        outsideContent: false,
        source: null,
        authorUserId: s.victorId,
        authorAgentId: null,
      },
      core,
    );
    return { server, version };
  });
  const req = { auth: ctx, log: core.log } as unknown as FastifyRequest;
  const begin = () =>
    startOAuthFlow(core, req, { server, principal: "member", discovered: apiDiscoveredAuth(version) });
  const register = () =>
    ok(
      s.victor.request("PATCH", "/api/v1/mcp-servers/" + server.id, {
        oauthClient: { issuer: s.fakeBase, clientId: PRE_REGISTERED },
      }),
    );
  return { core, server, version, ctx, begin, register, req };
}
it("uses only the declared endpoints and scopes", () => {
  const d = apiDiscoveredAuth({ definition: definition() });
  expect(d).toMatchObject({
    serverUrl: definition().baseUrl,
    resource: definition().baseUrl,
    issuer: s.fakeBase,
    sameOrigin: new URL(s.fakeBase).host,
    scopes: ["records:read"],
    metadata: {
      authorization_endpoint: s.fakeBase + "/mcp-oauth/authorize",
      token_endpoint: s.fakeBase + "/mcp-oauth/token",
      code_challenge_methods_supported: ["S256"],
      response_types_supported: ["code"],
    },
  });
});
it("requires an administrator's exact issuer registration and does no discovery", async () => {
  const { core, ctx, server, begin } = await seed();
  expect(await core.db.withTenant(ctx, (tx) => apiOAuthClientOf(tx, core, server.id))).toBeNull();
  await expect(begin()).rejects.toMatchObject({ code: "needs_client" });
  expect((await fakeStats(s)).registrations).toBe(0);
  expect(s.wellKnownRequests()).toBe(0);
});
it("pins the account on return and refreshes once when a bearer is refused", async () => {
  const { core, server, version, begin, register } = await seed();
  await register();
  const { authorizeUrl } = await begin();
  const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
  const record = JSON.parse((await core.bus.pub.get(connectFlowKey(state))) ?? "null");
  expect(record.apiVersionId).toBe(version.id);
  expect(record.discovered.metadata.token_endpoint).toBe(s.fakeBase + "/mcp-oauth/token");
  const complete = await callback(s, await authorize(s, authorizeUrl), s.victor);
  expect(complete.status).toBe(302);
  const account = await connectionRow(s, s.victorId, server.id);
  expect(account?.api_version_id, complete.location).toBe(version.id);
  const bundle = await bundleOf(s, s.orgA, s.victorId, server.id);
  expect(bundle?.tokenEndpoint).toBe(s.fakeBase + "/mcp-oauth/token");
  const bot = await apiBot(s, server, ["list_items"]);
  const read = async () => bot.call((await bot.turn()).eventId, "list_items", {});
  s.fakeRest.configure({ auth: { kind: "bearer", tokens: s.fake.issuedTokens().access } });
  const answer = await ok(read());
  const before = (await fakeStats(s)).tokenRequests.refresh_token;
  s.fakeRest.configure({ auth: { kind: "bearer", tokens: [] } });
  await fails(read(), 409, "needs_reconnect");
  expect((await fakeStats(s)).tokenRequests.refresh_token).toBe(before + 1);
  expect(s.fakeRest.stats().requests).toHaveLength(3);
  expect(s.wellKnownRequests()).toBe(0);
  const surfaces = JSON.stringify([
    s.logs,
    answer,
    (await s.su.query("select metadata from app.audit_events")).rows,
  ]);
  for (const token of s.fake.issuedTokens().access) expect(surfaces.includes(token)).toBe(false);
}, 30000);
it("refuses a missing or invalid client pair before saving and mints at the declared token URL", async () => {
  const grant = (value: string) =>
    grantApiClientCredentials(s.stack.built.core, definition("client_credentials"), value);
  const before = (await fakeStats(s)).tokenRequests.client_credentials;
  expect(await grant("nocolon")).toBeNull();
  expect((await fakeStats(s)).tokenRequests.client_credentials).toBe(before);
  expect(await grant(PRE_REGISTERED_CC + ":wrong")).toBeNull();
  const bundle = await grant(PRE_REGISTERED_CC + ":" + CC_SECRET);
  expect(bundle?.tokenEndpoint).toBe(s.fakeBase + "/mcp-oauth/token");
  expect(bundle?.kind).toBe("client_credentials");
  expect((await fakeStats(s)).tokenRequests.client_credentials).toBe(before + 2);
  expect(JSON.stringify(s.logs).includes(CC_SECRET)).toBe(false);
});
it("pins a company sign-in to the version the account holder authorized", async () => {
  const { core, server, version, req, register } = await seed();
  await register();
  const { authorizeUrl } = await startOAuthFlow(core, req, {
    server,
    principal: "organization",
    discovered: apiDiscoveredAuth(version),
    shared: { label: "Shared", audience: { kind: "company" }, createdBy: s.victorId },
  });
  const complete = await callback(s, await authorize(s, authorizeUrl), s.victor);
  const row = (
    await s.su.query(
      "select api_version_id,audience_kind from app.connector_accounts where server_id=$1 and custody='org'",
      [server.id],
    )
  ).rows[0];
  expect(row, complete.location).toEqual({ api_version_id: version.id, audience_kind: "company" });
});
it("refuses an old callback if the API version changed while the sign-in was open", async () => {
  const { core, server, ctx, begin, register } = await seed();
  await register();
  const { authorizeUrl } = await begin();
  const redirect = await authorize(s, authorizeUrl);
  await core.db.withTenant(ctx, (tx) =>
    createApiConnectorVersion(
      tx,
      {
        serverId: server.id,
        definition: { ...definition(), name: "Changed" },
        origin: "editor",
        outsideContent: false,
        source: null,
        authorUserId: s.victorId,
        authorAgentId: null,
      },
      core,
    ),
  );
  const before = (await fakeStats(s)).tokenRequests.authorization_code;
  expect((await callback(s, redirect, s.victor)).location).toContain("flow_expired");
  expect((await fakeStats(s)).tokenRequests.authorization_code).toBe(before);
  expect(await connectionRow(s, s.victorId, server.id)).toBeUndefined();
});

it.each(["named", "default", "stale", "unbound"] as const)(
  "binds an API reconnect to its own account and connection epoch (%s)",
  async (kind) => {
    const { core, server, req, ctx, begin, register, version } = await seed();
    await register();
    await callback(s, await authorize(s, (await begin()).authorizeUrl), s.victor);
    const accounts = () => core.db.withTenant(ctx, (tx) => memberAccounts(tx, ctx.userId, server.id));
    const label = kind === "named" ? "Service account" : null;
    if (label) {
      const second = await startOAuthFlow(core, req, {
        server,
        principal: "member",
        account: { mode: "new", label },
        discovered: apiDiscoveredAuth(version),
      });
      await callback(s, await authorize(s, second.authorizeUrl), s.victor);
    }
    const initial = await accounts();
    const target = initial.find((r) => (label ? r.label === label : r.isDefault))!;
    const next = await core.db.withTenant(ctx, (tx) =>
      createApiConnectorVersion(
        tx,
        {
          serverId: server.id,
          definition: { ...definition(), name: "Renewed" },
          origin: "editor",
          outsideContent: false,
          source: null,
          authorUserId: s.victorId,
          authorAgentId: null,
        },
        core,
      ),
    );
    if (kind !== "unbound") {
      await s.su.query("update app.connector_accounts set status='needs_reconnect' where id=$1", [target.id]);
    }
    const started = await startConnectSignIn(core, req, {
      serverId: server.id,
      label,
      discovered: apiDiscoveredAuth(next),
      connect: { requestId: randomUUID(), actionHash: "a".repeat(64) },
      ...(kind === "unbound"
        ? {}
        : { apiReconnect: { accountId: target.id, accountVersion: accountVersionOf(target) } }),
    });
    if (started.kind !== "started") throw Error("expected a sign-in");
    const redirect = await authorize(s, started.authorizeUrl);
    if (kind === "stale") {
      await s.su.query(
        "update app.connector_accounts set connected_at=connected_at + interval '1 second' where id=$1",
        [target.id],
      );
    }
    const before = (await fakeStats(s)).tokenRequests.authorization_code;
    await callback(s, redirect, s.victor);
    const after = await accounts();
    expect(after).toHaveLength(initial.length);
    const account = after.find((r) => r.id === target.id)!;
    expect(account.label).toBe(target.label);
    expect(account.isDefault).toBe(target.isDefault);
    if (kind === "stale" || kind === "unbound") {
      expect((await fakeStats(s)).tokenRequests.authorization_code).toBe(before);
      expect(account.apiVersionId).toBe(target.apiVersionId);
      expect(account.authorizationId).toBe(target.authorizationId);
    } else {
      expect(account.status).toBe("connected");
      expect(account.apiVersionId).toBe(next.id);
      expect(account.authorizationId).not.toBe(target.authorizationId);
      if (label) expect(after[0]?.authorizationId).toBe(initial[0]?.authorizationId);
    }
  },
);
