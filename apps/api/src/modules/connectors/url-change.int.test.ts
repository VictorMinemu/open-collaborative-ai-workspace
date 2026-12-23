import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  assertNoGlobalFetch,
  auditRows,
  authorize,
  bundleOf,
  CC_SECRET,
  type ConnectorsStack,
  callback,
  connectionRow,
  connectOAuth,
  connectOrgOAuth,
  fails,
  fakeStats,
  insertConnectorAccount,
  type Json,
  ok,
  orgBundleOf,
  orgConnectionRow,
  PRE_REGISTERED_CC,
  registerCcConnector,
  registerConnector,
  registerOrgConnector,
  resetConnectorRateLimits,
  saveCc,
  startConnectorsStack,
} from "../../testing-connectors";
import { accessTokenFor, disconnectOrg, forceRefresh, markNeedsReconnect, storeSharedAccount } from "./index";

/**
 * 07.14 review CR-01: a stored credential belongs to the server URL it was granted for. Changing a proxied server's URL
 * is a credential change (the same 409 + `clearConnections` confirmation as a mode switch, the credentials destroyed on
 * confirm), and at use time a credential whose `resource` (or stored server URL) no longer covers the server's current
 * URL is never sent: the call fails closed with a reconnect reason. A sign-in that started on another URL stores
 * nothing. The canary is a second server at another origin (same test host, another port) that records every request
 * it gets: it must get none.
 */

let s: ConnectorsStack;
let canary: Server;
let canaryUrl = "";
const canaryHits: Array<{ url: string; authorization: string | undefined; body: string }> = [];

const WEB_MCP = "http://localhost:3999/settings/mcp-servers";
const WEB_CONN = "http://localhost:3999/settings/connections";
const KEY_CANARY = "MEMBER-KEY-URL-CHANGE-CANARY";

/** Moves a server's URL behind the registry's back: the race the use-time binding must still catch. */
const moveUrl = (serverId: string, url: string) =>
  s.su.query("update app.mcp_servers set url = $2 where id = $1", [serverId, url]);

const secretExists = async (id: string) =>
  (await s.su.query("select 1 from app.secrets where id = $1", [id])).rowCount === 1;

const orgKey = (serverId: string) => ({
  organizationId: s.orgA,
  serverId,
  principal: "organization" as const,
  actingUserId: s.victorId,
});

/** Nothing reached the canary: no request at all, so neither a token nor a client secret. */
function expectCanaryUntouched(secrets: string[] = []): void {
  expect(canaryHits).toEqual([]);
  for (const v of secrets) expect(JSON.stringify(canaryHits)).not.toContain(v);
}

beforeAll(async () => {
  s = await startConnectorsStack();
  canary = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += String(c);
    });
    req.on("end", () => {
      canaryHits.push({ url: req.url ?? "", authorization: req.headers.authorization, body });
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => canary.listen(0, "127.0.0.1", resolve));
  canaryUrl = `http://fake-mcp:${(canary.address() as AddressInfo).port}/mcp-oauth/mcp`;
}, 240_000);

afterEach(async () => {
  assertNoGlobalFetch(s);
  s.fake.setScenario({});
  canaryHits.length = 0;
  await resetConnectorRateLimits(s);
});

afterAll(async () => {
  canary?.closeAllConnections();
  await new Promise<void>((resolve) => (canary ? canary.close(() => resolve()) : resolve()));
  await s?.stop();
});

describe("a URL change on a proxied server is a credential change (confirm, then destroy)", () => {
  it("org client credentials: 409 org_connection_exists, nothing changed; confirmed, the row and its bundle go", async () => {
    const server = await registerCcConnector(s);
    await ok(saveCc(s, s.victor, server.id));
    const before = await orgConnectionRow(s, s.orgA, server.id);
    expect(before?.secret_id).toBeTruthy();

    const refused = await fails(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { url: canaryUrl }),
      409,
      "org_connection_exists",
    );
    expect(refused.error.details).toEqual({ method: "client_credentials" });
    const unchanged = await ok(s.victor.request("GET", `/api/v1/mcp-servers/${server.id}`));
    expect(unchanged.url).toBe(server.url);
    expect(unchanged.orgConnection).toMatchObject({ status: "connected" });

    const moved = await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, {
        url: canaryUrl,
        clearConnections: true,
      }),
    );
    expect(moved).toMatchObject({ url: canaryUrl, orgConnection: null, status: "pending" });
    expect(await orgConnectionRow(s, s.orgA, server.id)).toBeUndefined();
    expect(await secretExists(before?.secret_id)).toBe(false);
    expect(
      (await auditRows(s, s.orgA, ["connector.org_disconnected"])).filter(
        (a) => a.metadata.serverId === server.id,
      ),
    ).toEqual([
      expect.objectContaining({
        metadata: {
          serverId: server.id,
          method: "client_credentials",
          revoked: false,
          reason: "url_changed",
        },
      }),
    ]);
    // Nothing was sent anywhere for the new URL: the bots wait for the organization to connect again.
    await fails(s.victor.request("POST", `/api/v1/connectors/${server.id}/probe`), 409, "not_connected");
    expectCanaryUntouched([CC_SECRET]);
  });

  it("org sign-in: the same confirmation", async () => {
    const server = await registerOrgConnector(s);
    expect((await connectOrgOAuth(s, s.victor, server.id)).location).toBe(
      `${WEB_MCP}?connected=${server.id}`,
    );
    await fails(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { url: canaryUrl }),
      409,
      "org_connection_exists",
    );
    const moved = await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, {
        url: canaryUrl,
        clearConnections: true,
      }),
    );
    expect(moved.orgConnection).toBeNull();
    expect(await orgConnectionRow(s, s.orgA, server.id)).toBeUndefined();
    expectCanaryUntouched();
  });

  it("member sign-in: 409 connections_exist with the count; confirmed, every member's credential goes", async () => {
    const server = await registerConnector(s);
    expect((await connectOAuth(s, s.sam, server.id)).location).toBe(`${WEB_CONN}?connected=${server.id}`);
    const secretId = (await connectionRow(s, s.samId, server.id))?.secret_id as string;

    const refused = await fails(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { url: canaryUrl }),
      409,
      "connections_exist",
    );
    expect(refused.error.details).toEqual({ count: 1 });
    expect(await connectionRow(s, s.samId, server.id)).toBeDefined();

    await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, {
        url: canaryUrl,
        clearConnections: true,
      }),
    );
    expect(await connectionRow(s, s.samId, server.id)).toBeUndefined();
    expect(await secretExists(secretId)).toBe(false);
    expect((await auditRows(s, s.orgA, ["connector.connections_cleared"])).at(-1)).toMatchObject({
      metadata: { serverId: server.id, count: 1, reason: "url_changed" },
    });
    expectCanaryUntouched();
  });

  it("a rename, or the same URL sent again, needs no confirmation and keeps the credential", async () => {
    const server = await registerCcConnector(s);
    await ok(saveCc(s, s.victor, server.id));
    await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, {
        name: "Ledger renamed",
        url: server.url,
      }),
    );
    expect((await orgConnectionRow(s, s.orgA, server.id))?.status).toBe("connected");
  });
});

describe("at use time a credential is sent only to the URL it was granted for", () => {
  it("org client credentials, URL moved: Re-probe 409 needs_reconnect, the canary gets nothing, the credential is dropped", async () => {
    const server = await registerCcConnector(s);
    await ok(saveCc(s, s.victor, server.id));
    const token = (await orgBundleOf(s, s.orgA, server.id))?.accessToken as string;
    await moveUrl(server.id, canaryUrl);
    const ccBefore = (await fakeStats(s)).tokenRequests.client_credentials;

    await fails(s.victor.request("POST", `/api/v1/connectors/${server.id}/probe`), 409, "needs_reconnect");
    expect(await accessTokenFor(s.stack.built.core, orgKey(server.id))).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    expect(await forceRefresh(s.stack.built.core, orgKey(server.id))).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    expectCanaryUntouched([token, CC_SECRET]);
    // No re-grant either: the secret was not sent to the token endpoint for a token the new URL would get.
    expect((await fakeStats(s)).tokenRequests.client_credentials).toBe(ccBefore);
    expect(await orgConnectionRow(s, s.orgA, server.id)).toMatchObject({
      status: "needs_reconnect",
      last_error: "url_changed",
      secret_id: null,
    });
    const dto = await ok(s.victor.request("GET", `/api/v1/mcp-servers/${server.id}`));
    expect(dto.orgConnection).toMatchObject({
      status: "needs_reconnect",
      reconnectReason: "provider_changed",
    });
  });

  it("org sign-in, URL moved: the token is refused and never sent, nor refreshed", async () => {
    const server = await registerOrgConnector(s);
    expect((await connectOrgOAuth(s, s.victor, server.id)).location).toBe(
      `${WEB_MCP}?connected=${server.id}`,
    );
    const b = await orgBundleOf(s, s.orgA, server.id);
    await moveUrl(server.id, canaryUrl);
    const before = await fakeStats(s);
    await fails(s.victor.request("POST", `/api/v1/connectors/${server.id}/probe`), 409, "needs_reconnect");
    expectCanaryUntouched([b?.accessToken, b?.refreshToken]);
    expect((await fakeStats(s)).tokenRequests.refresh_token).toBe(before.tokenRequests.refresh_token);
    expect((await orgConnectionRow(s, s.orgA, server.id))?.last_error).toBe("url_changed");
  });

  it("a member's key, URL moved: refused needs_reconnect, the key is never sent", async () => {
    const server = await registerConnector(s, {
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
      oauthClient: undefined,
    });
    await ok(s.sam.request("PUT", `/api/v1/connectors/${server.id}/secret`, { value: KEY_CANARY }));
    expect(await bundleOf(s, s.orgA, s.samId, server.id)).toMatchObject({
      kind: "secret",
      serverUrl: server.url,
    });
    await moveUrl(server.id, canaryUrl);
    expect(
      await accessTokenFor(s.stack.built.core, {
        organizationId: s.orgA,
        userId: s.samId,
        serverId: server.id,
      }),
    ).toEqual({ ok: false, reason: "needs_reconnect" });
    expectCanaryUntouched([KEY_CANARY]);
    expect(await connectionRow(s, s.samId, server.id)).toMatchObject({
      status: "needs_reconnect",
      last_error: "url_changed",
    });
  });

  it("an unmoved credential still works (the binding is not a false positive)", async () => {
    const server = await registerCcConnector(s);
    await ok(saveCc(s, s.victor, server.id));
    const token = await accessTokenFor(s.stack.built.core, orgKey(server.id));
    expect(token).toMatchObject({ ok: true, headerName: "Authorization", url: server.url });
    await ok(s.victor.request("POST", `/api/v1/connectors/${server.id}/probe`));
  });
});

/**
 * 07.40-17 (D-05, T-07.40-17-02): shared organization-custody accounts (AAD form 4) belong to the URL they were granted
 * for like every other account. A URL change clears every account of the server, shared team accounts included, each
 * audited; a mode switch clears what it cleared before plus the shared accounts whose method the new mode no longer
 * takes, and keeps those it still takes.
 */
describe("shared organization accounts follow the server's URL and mode (07.40-17)", () => {
  const SHARED_KEY = "SHARED-KEY-URL-CHANGE-CANARY";
  let soporte = "";

  beforeAll(async () => {
    soporte = (
      await ok(
        s.victor.request("POST", "/api/v1/units", {
          kind: "department",
          name: `Soporte ${Math.random().toString(36).slice(2, 8)}`,
          parentId: null,
        }),
      )
    ).id;
  });

  /** A shared organization-custody account sealed the way the account routes seal it (AAD form 4). */
  async function shared(serverId: string, label: string, method: string, bundle: Json): Promise<string> {
    const { core } = s.stack.built;
    const row = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeSharedAccount(tx, core, {
        serverId,
        label,
        audience: { kind: "units", unitIds: [soporte] },
        // biome-ignore lint/suspicious/noExplicitAny: the method literal is one of ConnectorAccountMethod's
        method: method as any,
        // biome-ignore lint/suspicious/noExplicitAny: the test builds the sealed bundle literally
        bundle: bundle as any,
        createdBy: s.victorId,
      }),
    );
    return row.id;
  }
  const accountRow = async (id: string) =>
    (await s.su.query("select * from app.connector_accounts where id = $1", [id])).rows[0] as
      | Json
      | undefined;
  const ccBundle = (server: Json): Json => ({
    kind: "client_credentials",
    clientId: PRE_REGISTERED_CC,
    clientSecret: CC_SECRET,
    tokenEndpoint: `${s.fakeBase}/mcp-oauth/token`,
    issuer: `${s.fakeBase}/mcp-oauth`,
    resource: server.url,
    revocationEndpoint: null,
    authMethod: "client_secret_post",
    scopes: [],
    accessToken: "shared-cc-token",
    expiresAt: Date.now() + 3_600_000,
  });
  const oauthBundle = (server: Json): Json => ({
    kind: "oauth",
    accessToken: "shared-oauth-token",
    expiresAt: null,
    scopes: [],
    issuer: `${s.fakeBase}/mcp-oauth`,
    clientId: "ocw-test",
    resource: server.url,
    tokenEndpoint: `${s.fakeBase}/mcp-oauth/token`,
    revocationEndpoint: null,
    authMethod: "none",
    accountLabel: null,
  });
  const disconnectedAudits = async (serverId: string) =>
    (await auditRows(s, s.orgA, ["connector.account_disconnected"])).filter(
      (a) => a.metadata.serverId === serverId,
    );

  it("a key service's URL change removes the shared Soporte key with its secret, audited", async () => {
    const server = await registerConnector(s, {
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
      oauthClient: undefined,
    });
    await ok(s.sam.request("PUT", `/api/v1/connectors/${server.id}/secret`, { value: KEY_CANARY }));
    const soporteId = await shared(server.id, "soporte@", "secret", {
      kind: "secret",
      value: SHARED_KEY,
      serverUrl: server.url,
    });
    const secretId = (await accountRow(soporteId))?.secret_id as string;
    expect(await secretExists(secretId)).toBe(true);

    await fails(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { url: canaryUrl }),
      409,
      "connections_exist",
    );
    expect(await accountRow(soporteId)).toBeDefined();
    await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, {
        url: canaryUrl,
        clearConnections: true,
      }),
    );
    expect(await accountRow(soporteId)).toBeUndefined();
    expect(await secretExists(secretId)).toBe(false);
    expect(await disconnectedAudits(server.id)).toEqual([
      expect.objectContaining({
        resource_id: soporteId,
        metadata: {
          serverId: server.id,
          accountId: soporteId,
          audience: "units",
          method: "secret",
          revoked: false,
          reason: "url_changed",
        },
      }),
    ]);
    expect(JSON.stringify(await disconnectedAudits(server.id))).not.toContain(SHARED_KEY);
    expectCanaryUntouched([KEY_CANARY, SHARED_KEY]);
  });

  it("an organization server's URL change removes the company account and every shared account, each audited", async () => {
    const server = await registerCcConnector(s);
    await ok(saveCc(s, s.victor, server.id));
    const company = await orgConnectionRow(s, s.orgA, server.id);
    const soporteId = await shared(server.id, "soporte@", "client_credentials", ccBundle(server));
    const secretId = (await accountRow(soporteId))?.secret_id as string;

    await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, {
        url: canaryUrl,
        clearConnections: true,
      }),
    );
    expect(await orgConnectionRow(s, s.orgA, server.id)).toBeUndefined();
    expect(await accountRow(soporteId)).toBeUndefined();
    expect(await secretExists(company?.secret_id)).toBe(false);
    expect(await secretExists(secretId)).toBe(false);
    expect(
      (await auditRows(s, s.orgA, ["connector.org_disconnected"])).filter(
        (a) => a.metadata.serverId === server.id,
      ),
    ).toEqual([expect.objectContaining({ resource_id: company?.id })]);
    expect(await disconnectedAudits(server.id)).toEqual([
      expect.objectContaining({
        resource_id: soporteId,
        metadata: expect.objectContaining({ method: "client_credentials", reason: "url_changed" }),
      }),
    ]);
    expectCanaryUntouched([CC_SECRET]);
  });

  // 07.40 review MD-04 / W-1: shared team accounts are confirmed like the organization's own account before they go.
  it("a URL or mode change that would clear only shared accounts asks the same 409 confirmation first", async () => {
    const keyed = await registerConnector(s, {
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
      oauthClient: undefined,
    });
    const keyId = await shared(keyed.id, "soporte@", "secret", {
      kind: "secret",
      value: SHARED_KEY,
      serverUrl: keyed.url,
    });
    const refusedKey = await fails(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${keyed.id}`, { url: canaryUrl }),
      409,
      "org_connection_exists",
    );
    expect(refusedKey.error.details).toMatchObject({ shared: 1 });
    expect(await accountRow(keyId)).toBeDefined();
    await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${keyed.id}`, {
        url: canaryUrl,
        clearConnections: true,
      }),
    );
    expect(await accountRow(keyId)).toBeUndefined();

    // An organization server holding only a team account (no organization connection shown): the same.
    const team = await registerCcConnector(s);
    const ccId = await shared(team.id, "soporte@", "client_credentials", ccBundle(team));
    await fails(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${team.id}`, { authMode: "org_oauth" }),
      409,
      "org_connection_exists",
    );
    expect(await accountRow(ccId)).toBeDefined();
    // A switch that keeps every shared account asks nothing.
    const kept = await registerCcConnector(s);
    const oauthId = await shared(kept.id, "ventas@", "oauth", oauthBundle(kept));
    await ok(s.victor.request("PATCH", `/api/v1/mcp-servers/${kept.id}`, { authMode: "org_oauth" }));
    expect(await accountRow(oauthId)).toMatchObject({ status: "connected" });
  });

  it("a mode switch removes the shared accounts the new mode cannot use and keeps the ones it can", async () => {
    const server = await registerCcConnector(s);
    await ok(saveCc(s, s.victor, server.id));
    const ccId = await shared(server.id, "soporte@", "client_credentials", ccBundle(server));
    const oauthId = await shared(server.id, "ventas@", "oauth", oauthBundle(server));
    const ccSecret = (await accountRow(ccId))?.secret_id as string;

    await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, {
        authMode: "org_oauth",
        clearConnections: true,
      }),
    );
    // What a mode switch cleared before: the organization's own account (form 3).
    expect(await orgConnectionRow(s, s.orgA, server.id)).toBeUndefined();
    // A client-credentials account cannot sign in on a sign-in server: gone with its secret, audited.
    expect(await accountRow(ccId)).toBeUndefined();
    expect(await secretExists(ccSecret)).toBe(false);
    expect(await disconnectedAudits(server.id)).toEqual([
      expect.objectContaining({
        resource_id: ccId,
        metadata: expect.objectContaining({ method: "client_credentials", reason: "mode_changed" }),
      }),
    ]);
    // A sign-in account still fits the new mode: kept as it was.
    expect(await accountRow(oauthId)).toMatchObject({ status: "connected", method: "oauth", aad_form: 4 });
  });
});

/**
 * 07.40-17: an organization account connected before 07.40 (AAD form 3, seeded below the API in connector_accounts
 * since 07.40-18). Removing its sealed secret must never bring a disconnected account back or overwrite the account's
 * newer state, and a change of its sign-in method is what the API reads.
 */
describe("an organization account seeded before 07.40 stays in step (07.40-17)", () => {
  async function seedLegacy(serverId: string): Promise<{ id: string; secretId: string }> {
    const { core } = s.stack.built;
    const secretId = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      core.secrets.putSealed(tx, {
        name: "Organization connector sign-in",
        kind: "connector_credential",
        provider: serverId,
        value: JSON.stringify({ kind: "secret", value: "x" }),
        aad: `${s.orgA}:org:connector:${serverId}`,
      }),
    );
    const id = String(
      (
        await insertConnectorAccount(s.su, {
          organization_id: s.orgA,
          server_id: serverId,
          custody: "org",
          audience_kind: "company",
          aad_form: 3,
          method: "oauth",
          secret_id: secretId,
          created_by: s.victorId,
        })
      ).id,
    );
    return { id, secretId };
  }

  it("a disconnected account does not come back when its secret goes", async () => {
    const server = await registerOrgConnector(s);
    const { id } = await seedLegacy(server.id);
    expect((await orgConnectionRow(s, s.orgA, server.id))?.id).toBe(id);
    await disconnectOrg(s.stack.built.core, {
      organizationId: s.orgA,
      serverId: server.id,
      actingUserId: s.victorId,
    });
    expect((await s.su.query("select 1 from app.connector_accounts where id = $1", [id])).rowCount).toBe(0);
  });

  it("a reconnect state written to the account is not overwritten by the earlier row", async () => {
    const server = await registerOrgConnector(s);
    const { id } = await seedLegacy(server.id);
    expect(
      await markNeedsReconnect(s.stack.built.core, { ...orgKey(server.id), code: "upstream_unauthorized" }),
    ).toBe("needs_reconnect");
    expect(await orgConnectionRow(s, s.orgA, server.id)).toMatchObject({
      id,
      status: "needs_reconnect",
      secret_id: null,
      last_error: "upstream_unauthorized",
    });
  });

  it("an update of the account's method is what the API reads", async () => {
    const server = await registerOrgConnector(s);
    const { id } = await seedLegacy(server.id);
    await s.su.query("update app.connector_accounts set method = 'client_credentials' where id = $1", [id]);
    expect((await orgConnectionRow(s, s.orgA, server.id))?.method).toBe("client_credentials");
  });
});

describe("a sign-in that started on another URL stores nothing", () => {
  it("organization: the URL changes between authorize and callback → flow_expired, no code redeemed, no row", async () => {
    const server = await registerOrgConnector(s);
    const start = await ok(
      s.victor.request("POST", `/api/v1/connectors/${server.id}/org-connection/connect`),
    );
    const location = await authorize(s, start.authorizeUrl);
    // No connection yet: the URL change needs no confirmation.
    await ok(s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { url: canaryUrl }));
    const before = await fakeStats(s);
    expect((await callback(s, location, s.victor)).location).toBe(
      `${WEB_MCP}?error=flow_expired&connector=${server.id}`,
    );
    expect((await fakeStats(s)).tokenRequests.authorization_code).toBe(
      before.tokenRequests.authorization_code,
    );
    expect(await orgConnectionRow(s, s.orgA, server.id)).toBeUndefined();
    expectCanaryUntouched();
  });

  it("member: the same → flow_expired, nothing stored", async () => {
    const server = await registerConnector(s);
    const start = await ok(s.sam.request("POST", `/api/v1/connectors/${server.id}/connect`));
    const location = await authorize(s, start.authorizeUrl);
    await ok(s.victor.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { url: canaryUrl }));
    const before = await fakeStats(s);
    expect((await callback(s, location, s.sam)).location).toBe(
      `${WEB_CONN}?error=flow_expired&connector=${server.id}`,
    );
    expect((await fakeStats(s)).tokenRequests.authorization_code).toBe(
      before.tokenRequests.authorization_code,
    );
    expect(await connectionRow(s, s.samId, server.id)).toBeUndefined();
    expectCanaryUntouched();
  });
});
