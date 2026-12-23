import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accountBundleOf,
  assertNoGlobalFetch,
  auditRows,
  bundleOf,
  type ConnectorsStack,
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
  PRE_REGISTERED,
  registerConnector,
  registerOrgConnector,
  resetConnectorRateLimits,
  startConnectorsStack,
} from "../../testing-connectors";
import { type AccountKey, type CredentialKey, storeBotConnection, storeConnection } from "./credentials";
import {
  accessTokenFor,
  ConnectorTokenUnavailableError,
  connectionAad,
  credentialStatusFor,
  forceRefresh,
  markNeedsReconnect,
  touchCredential,
} from "./index";

/**
 * Custody of a member's connector credential (07.4-10 Task 2; D-01, CONN-02, C-02): serialized refresh under races,
 * terminal vs transient failures, an issuer change, forced refresh, the secret mode, disconnect with revocation, and
 * isolation between members (API, owner-only RLS, WINDOWS #170) and organizations (WINDOWS #169).
 */

let s: ConnectorsStack;
let oauth: Json;
let keyServer: Json;
const KEY_CANARY = "MEMBER-KEY-CANARY";

const key = (userId: string, serverId: string, organizationId = s.orgA) => ({
  organizationId,
  userId,
  serverId,
});
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const refreshes = async () => (await fakeStats(s)).tokenRequests.refresh_token;
const listOf = async (c = s.victor) =>
  (await ok(c.request("GET", "/api/v1/connectors"))).connectors as Json[];
const rowFor = async (serverId: string, c = s.victor) =>
  (await listOf(c)).find((r) => r.serverId === serverId);

/** Rewrites Víctor's sealed bundle (test-only), e.g. to drop the refresh token or age the access token. */
async function rewriteBundle(userId: string, serverId: string, change: (b: Json) => Json) {
  const { core } = s.stack.built;
  const row = await connectionRow(s, userId, serverId);
  const b = await bundleOf(s, s.orgA, userId, serverId);
  if (!row || !b) throw new Error("no bundle");
  await core.db.withTenant({ organizationId: s.orgA }, (tx) =>
    core.secrets.replaceSealed(
      tx,
      row.secret_id,
      JSON.stringify(change(b)),
      connectionAad(s.orgA, userId, serverId, row?.id),
    ),
  );
}

/** Presents a stored refresh token at the main issuer's token endpoint (out of band): 200 while its grant lives. */
async function refreshStatus(b: Json | null): Promise<number> {
  const res = await s.browser.fetch(
    `${s.fakeBase}/mcp-oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: b?.refreshToken,
        client_id: b?.clientId,
        resource: b?.resource,
      }),
    },
    { privateAllow: [`fake-mcp:${s.fakePort}`] },
  );
  await res.body?.cancel();
  return res.status;
}
const revocations = async () => (await fakeStats(s)).revocations;

async function reconnect(c = s.victor) {
  expect((await connectOAuth(s, c, oauth.id)).status).toBe(302);
}

beforeAll(async () => {
  s = await startConnectorsStack();
  oauth = await registerConnector(s);
  keyServer = await ok(
    s.victor.request("POST", "/api/v1/mcp-servers", {
      name: "ERP",
      transport: "streamable-http",
      url: `${s.fakeBase}/keyed/mcp`,
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
    }),
  );
}, 240_000);

afterEach(async () => {
  assertNoGlobalFetch(s);
  s.fake.setScenario({});
  s.setDown(false);
  // The organization's save and Connect are limited per admin (WR-01); this file uses them more often than that.
  await resetConnectorRateLimits(s);
});

afterAll(async () => {
  await s?.stop();
});

describe("serialized refresh", () => {
  it("two racing callers on an expired token make exactly one refresh and get the same new token", async () => {
    s.fake.setScenario({ expires_in: 1 });
    await reconnect();
    s.fake.setScenario({});
    // Past its 1 s life (a token is reused for its first half, WR-04).
    await new Promise((r) => setTimeout(r, 1_100));
    const before = await refreshes();
    const [a, b] = await Promise.all([
      accessTokenFor(s.stack.built.core, key(s.victorId, oauth.id)),
      accessTokenFor(s.stack.built.core, key(s.victorId, oauth.id)),
    ]);
    if (!a.ok || !b.ok) throw new Error("expected tokens");
    expect(a.headerValue).toBe(b.headerValue);
    expect(await refreshes()).toBe(before + 1);
    const c = await accessTokenFor(s.stack.built.core, key(s.victorId, oauth.id));
    expect(c).toMatchObject({ ok: true, headerValue: a.headerValue });
    expect(await refreshes()).toBe(before + 1);
    // The new token is the fake's, and the row's expiry moved forward.
    expect((await fakeStats(s)).accessTokenHashes).toContain(sha(a.headerValue.slice(7)));
    expect(Date.parse((await connectionRow(s, s.victorId, oauth.id))?.access_expires_at)).toBeGreaterThan(
      Date.now() + 3_000_000,
    );
  });

  it("forceRefresh after an upstream 401 refreshes once, shared by concurrent and immediate callers", async () => {
    // A fresh grant: the previous test's refresh is still inside the lock window (which would be reused).
    await reconnect();
    const before = await refreshes();
    const old = await accessTokenFor(s.stack.built.core, key(s.victorId, oauth.id));
    const [a, b] = await Promise.all([
      forceRefresh(s.stack.built.core, key(s.victorId, oauth.id)),
      forceRefresh(s.stack.built.core, key(s.victorId, oauth.id)),
    ]);
    if (!a.ok || !b.ok || !old.ok) throw new Error("expected tokens");
    expect(a.headerValue).toBe(b.headerValue);
    expect(a.headerValue).not.toBe(old.headerValue);
    expect(await refreshes()).toBe(before + 1);
    // Within the lock window a third forced refresh reuses the result.
    expect(await forceRefresh(s.stack.built.core, key(s.victorId, oauth.id))).toMatchObject({
      headerValue: a.headerValue,
    });
    expect(await refreshes()).toBe(before + 1);
  });
});

describe("terminal and transient failures", () => {
  it("a reused refresh token (rotated elsewhere) → needs_reconnect, audited, reason revoked, committed", async () => {
    await reconnect();
    const b = await bundleOf(s, s.orgA, s.victorId, oauth.id);
    // Someone spends the stored refresh token out of band: the API's next refresh presents a rotated one.
    const res = await s.browser.fetch(
      `${s.fakeBase}/mcp-oauth/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: b?.refreshToken,
          client_id: PRE_REGISTERED,
          resource: b?.resource,
        }),
      },
      { privateAllow: [`fake-mcp:${s.fakePort}`] },
    );
    expect(res.status).toBe(200);
    await res.body?.cancel();
    const secretId = (await connectionRow(s, s.victorId, oauth.id))?.secret_id;
    const revoked = await revocations();
    expect(await forceRefresh(s.stack.built.core, key(s.victorId, oauth.id))).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    expect((await fakeStats(s)).refreshReuse).toBeGreaterThan(0);
    // WINDOWS #193: the refused grant's access token is revoked at its issuer before the credential is dropped.
    expect(await revocations()).toBe(revoked + 1);
    const row = await connectionRow(s, s.victorId, oauth.id);
    expect(row).toMatchObject({ status: "needs_reconnect", last_error: "invalid_grant", secret_id: null });
    expect((await s.su.query("select 1 from app.secrets where id = $1", [secretId])).rowCount).toBe(0);
    const audits = await auditRows(s, s.orgA, ["connector.needs_reconnect"]);
    expect(audits.at(-1)).toMatchObject({
      user_id: s.victorId,
      metadata: { serverId: oauth.id, code: "invalid_grant", revokeAtIssuer: true },
    });
    expect(await rowFor(oauth.id)).toMatchObject({
      status: "needs_reconnect",
      reconnectReason: "revoked",
      accountLabel: null,
      scopes: [],
    });
    expect(await accessTokenFor(s.stack.built.core, key(s.victorId, oauth.id))).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
  });

  it("revoke_all at the provider → needs_reconnect (revoked); reconnecting restores the connection", async () => {
    await reconnect();
    expect(await rowFor(oauth.id)).toMatchObject({ status: "connected", reconnectReason: null });
    s.fake.setScenario({ revoke_all: true });
    expect(await forceRefresh(s.stack.built.core, key(s.victorId, oauth.id))).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    expect(await rowFor(oauth.id)).toMatchObject({ status: "needs_reconnect", reconnectReason: "revoked" });
  });

  it("an expired access token without a refresh token → needs_reconnect (expired)", async () => {
    await reconnect();
    await rewriteBundle(s.victorId, oauth.id, ({ refreshToken: _drop, ...b }) => ({
      ...b,
      expiresAt: Date.now() - 1000,
    }));
    const before = await refreshes();
    const revoked = await revocations();
    expect(await accessTokenFor(s.stack.built.core, key(s.victorId, oauth.id))).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    expect(await refreshes()).toBe(before);
    expect(await revocations()).toBe(revoked + 1);
    expect(await connectionRow(s, s.victorId, oauth.id)).toMatchObject({
      status: "needs_reconnect",
      last_error: "expired_no_refresh",
    });
    expect(await rowFor(oauth.id)).toMatchObject({ reconnectReason: "expired" });
  });

  it("a 5xx at the token endpoint is transient: the call fails, the connection stays connected, nothing audited", async () => {
    await reconnect();
    const audits = (await auditRows(s, s.orgA, ["connector.needs_reconnect"])).length;
    const revoked = await revocations();
    s.fake.setScenario({ fail_token_5xx: true });
    await expect(forceRefresh(s.stack.built.core, key(s.victorId, oauth.id))).rejects.toBeInstanceOf(
      ConnectorTokenUnavailableError,
    );
    expect(await revocations()).toBe(revoked);
    expect(await connectionRow(s, s.victorId, oauth.id)).toMatchObject({
      status: "connected",
      last_error: null,
    });
    expect(await auditRows(s, s.orgA, ["connector.needs_reconnect"])).toHaveLength(audits);
    s.fake.setScenario({});
    expect(await accessTokenFor(s.stack.built.core, key(s.victorId, oauth.id))).toMatchObject({ ok: true });
  });

  it("an issuer change → needs_reconnect (provider_changed), no token request to either issuer, the grant revoked at the OLD issuer (#193)", async () => {
    await reconnect();
    const b = await bundleOf(s, s.orgA, s.victorId, oauth.id);
    const before = (await fakeStats(s)).tokenRequests;
    const revoked = await revocations();
    s.fake.setScenario({ different_issuer: true });
    expect(await forceRefresh(s.stack.built.core, key(s.victorId, oauth.id))).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    expect((await fakeStats(s)).tokenRequests).toEqual(before);
    expect(await revocations()).toBe(revoked + 1);
    expect(await connectionRow(s, s.victorId, oauth.id)).toMatchObject({ last_error: "issuer_changed" });
    expect(await rowFor(oauth.id)).toMatchObject({ reconnectReason: "provider_changed" });
    // The old grant is dead at the issuer that granted it, not merely forgotten here.
    s.fake.setScenario({});
    expect(await refreshStatus(b)).toBe(400);
  });

  it("markNeedsReconnect (the proxy, after a refreshed token still got a 401) commits, maps to revoked and revokes the grant (#193)", async () => {
    await reconnect();
    const b = await bundleOf(s, s.orgA, s.victorId, oauth.id);
    const revoked = await revocations();
    await markNeedsReconnect(s.stack.built.core, {
      ...key(s.victorId, oauth.id),
      code: "upstream_unauthorized",
    });
    expect(await rowFor(oauth.id)).toMatchObject({ status: "needs_reconnect", reconnectReason: "revoked" });
    expect(await revocations()).toBe(revoked + 1);
    expect(await refreshStatus(b)).toBe(400);
    expect((await auditRows(s, s.orgA, ["connector.needs_reconnect"])).at(-1)).toMatchObject({
      metadata: { serverId: oauth.id, code: "upstream_unauthorized", revokeAtIssuer: true },
    });
  });
});

describe("the secret mode", () => {
  it("PUT /connectors/:id/secret stores the member's key once; it is never returned", async () => {
    const res = await s.victor.request("PUT", `/api/v1/connectors/${keyServer.id}/secret`, {
      value: KEY_CANARY,
    });
    const body = await ok(res);
    expect(body).toMatchObject({
      serverId: keyServer.id,
      authMode: "per_member_secret",
      status: "connected",
      accountLabel: null,
      secretHeaderName: "X-Api-Key",
      secretHeaderPrefix: null,
    });
    expect(JSON.stringify(body)).not.toContain(KEY_CANARY);
    expect(JSON.stringify(await listOf())).not.toContain(KEY_CANARY);
    expect(await accessTokenFor(s.stack.built.core, key(s.victorId, keyServer.id))).toEqual({
      ok: true,
      headerName: "X-Api-Key",
      headerValue: KEY_CANARY,
      secretParts: [KEY_CANARY],
      // 07.14 review CR-01: the URL the key was checked against; the proxy sends it there only.
      url: keyServer.url,
    });
    // The probe of a server that refuses the key failed, but the connection stands.
    expect((await ok(s.victor.request("GET", `/api/v1/mcp-servers/${keyServer.id}`))).status).toBe("error");
    expect(await connectionRow(s, s.victorId, keyServer.id)).toMatchObject({ status: "connected" });
    const audits = await auditRows(s, s.orgA, ["connector.connected"]);
    expect(audits.at(-1)?.metadata).toEqual({
      serverId: keyServer.id,
      connectionId: (await connectionRow(s, s.victorId, keyServer.id))?.id,
      method: "secret",
    });
    expect(s.logs.join("\n")).not.toContain(KEY_CANARY);
  });

  it("a key with a line break is refused; PUT on an OAuth connector is 409; connect on a key connector is 409", async () => {
    await fails(
      s.victor.request("PUT", `/api/v1/connectors/${keyServer.id}/secret`, { value: "a\r\nX-Evil: 1" }),
      400,
      "invalid_key",
    );
    await fails(
      s.victor.request("PUT", `/api/v1/connectors/${oauth.id}/secret`, { value: KEY_CANARY }),
      409,
      "wrong_auth_mode",
    );
    await fails(
      s.victor.request("POST", `/api/v1/connectors/${keyServer.id}/connect`),
      409,
      "wrong_auth_mode",
    );
  });
});

describe("disconnect", () => {
  it("revokes at the provider, deletes the secret and the row, audits connector.disconnected", async () => {
    await reconnect();
    const secretId = (await connectionRow(s, s.victorId, oauth.id))?.secret_id;
    const before = (await fakeStats(s)).revocations;
    const res = await s.victor.request("DELETE", `/api/v1/connectors/${oauth.id}/connection`);
    expect(res.status).toBe(204);
    expect((await fakeStats(s)).revocations).toBe(before + 1);
    expect(await connectionRow(s, s.victorId, oauth.id)).toBeUndefined();
    expect((await s.su.query("select 1 from app.secrets where id = $1", [secretId])).rowCount).toBe(0);
    const audits = await auditRows(s, s.orgA, ["connector.disconnected"]);
    expect(audits.at(-1)).toMatchObject({ metadata: { serverId: oauth.id, revoked: true } });
    expect(await rowFor(oauth.id)).toMatchObject({ status: "not_connected" });
    await fails(
      s.victor.request("DELETE", `/api/v1/connectors/${oauth.id}/connection`),
      404,
      "not_connected",
    );
  });

  it("with the provider down the connection is still deleted (revoked false)", async () => {
    await reconnect();
    s.setDown(true);
    expect((await s.victor.request("DELETE", `/api/v1/connectors/${oauth.id}/connection`)).status).toBe(204);
    expect(await connectionRow(s, s.victorId, oauth.id)).toBeUndefined();
    const audits = await auditRows(s, s.orgA, ["connector.disconnected"]);
    expect(audits.at(-1)).toMatchObject({ metadata: { serverId: oauth.id, revoked: false } });
  });

  it("a confidential client's secret is sent with the refresh and the revocation", async () => {
    const conf = await registerConnector(s, {
      oauthClient: {
        issuer: `${s.fakeBase}/mcp-oauth`,
        clientId: "ocw-test-confidential",
        clientSecret: "CONFIDENTIAL-CLIENT-SECRET-CANARY",
      },
    });
    expect((await connectOAuth(s, s.victor, conf.id)).status).toBe(302);
    const b = await bundleOf(s, s.orgA, s.victorId, conf.id);
    expect(b?.authMethod).toMatch(/^client_secret_(basic|post)$/u);
    const before = await fakeStats(s);
    // The fake refuses a refresh or a revocation without the client's secret (invalid_client).
    const forced = await forceRefresh(s.stack.built.core, key(s.victorId, conf.id));
    expect(forced).toMatchObject({ ok: true });
    expect((await fakeStats(s)).tokenRequests.refresh_token).toBe(before.tokenRequests.refresh_token + 1);
    expect((await s.victor.request("DELETE", `/api/v1/connectors/${conf.id}/connection`)).status).toBe(204);
    expect((await auditRows(s, s.orgA, ["connector.disconnected"])).at(-1)).toMatchObject({
      metadata: { serverId: conf.id, revoked: true },
    });
    expect(s.logs.join("\n")).not.toContain("CONFIDENTIAL-CLIENT-SECRET-CANARY");
  });

  it("a terminal failure whose confidential client is no longer known drops the credential and sends nothing (#193)", async () => {
    const conf = await registerConnector(s, {
      oauthClient: {
        issuer: `${s.fakeBase}/mcp-oauth`,
        clientId: "ocw-test-confidential",
        clientSecret: "CONFIDENTIAL-CLIENT-SECRET-CANARY",
      },
    });
    expect((await connectOAuth(s, s.victor, conf.id)).status).toBe(302);
    await s.su.query("delete from app.connector_oauth_clients where server_id = $1", [conf.id]);
    const revoked = await revocations();
    await markNeedsReconnect(s.stack.built.core, {
      ...key(s.victorId, conf.id),
      code: "upstream_unauthorized",
    });
    expect(await revocations()).toBe(revoked);
    expect(await connectionRow(s, s.victorId, conf.id)).toMatchObject({
      status: "needs_reconnect",
      secret_id: null,
    });
    expect((await auditRows(s, s.orgA, ["connector.needs_reconnect"])).at(-1)).toMatchObject({
      metadata: { serverId: conf.id, code: "upstream_unauthorized", revokeAtIssuer: false },
    });
  });
});

describe("member and tenant isolation", () => {
  it("Sam never gets or deletes Víctor's connection; a sealed bundle swapped onto Sam's row fails closed", async () => {
    await reconnect();
    await reconnect(s.sam);
    const victorRow = await connectionRow(s, s.victorId, oauth.id);
    const samRow = await connectionRow(s, s.samId, oauth.id);
    const v = await accessTokenFor(s.stack.built.core, key(s.victorId, oauth.id));
    const sam = await accessTokenFor(s.stack.built.core, key(s.samId, oauth.id));
    if (!v.ok || !sam.ok) throw new Error("expected tokens");
    expect(sam.headerValue).not.toBe(v.headerValue);

    // AAD: Víctor's secret on Sam's row does not open for Sam.
    await s.su.query("update app.connector_accounts set secret_id = $1 where id = $2", [
      victorRow?.secret_id,
      samRow?.id,
    ]);
    expect(await accessTokenFor(s.stack.built.core, key(s.samId, oauth.id))).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    // Víctor's credential was not destroyed by Sam's failed open.
    expect(
      (await s.su.query("select 1 from app.secrets where id = $1", [victorRow?.secret_id])).rowCount,
    ).toBe(1);
    await s.su.query("update app.connector_accounts set secret_id = $1 where id = $2", [
      samRow?.secret_id,
      samRow?.id,
    ]);

    // Sam's DELETE only ever touches Sam's row.
    expect((await s.sam.request("DELETE", `/api/v1/connectors/${oauth.id}/connection`)).status).toBe(204);
    await fails(s.sam.request("DELETE", `/api/v1/connectors/${oauth.id}/connection`), 404, "not_connected");
    expect(await connectionRow(s, s.victorId, oauth.id)).toMatchObject({
      id: victorRow?.id,
      status: "connected",
    });
    expect(await rowFor(oauth.id, s.sam)).toMatchObject({ status: "not_connected" });
  });

  it("owner-only RLS (#170): as the app role an admin reads, changes and forges no other member's connection", async () => {
    await reconnect(s.sam);
    const samRow = await connectionRow(s, s.samId, oauth.id);
    const asUser = async <T>(userId: string | null, fn: () => Promise<T>) => {
      await s.appRole.query("begin");
      try {
        await s.appRole.query("select set_config('app.organization_id', $1, true)", [s.orgA]);
        await s.appRole.query("select set_config('app.user_id', $1, true)", [userId ?? ""]);
        return await fn();
      } finally {
        await s.appRole.query("rollback");
      }
    };
    await asUser(s.victorId, async () => {
      const rows = (
        await s.appRole.query("select owner_user_id from app.connector_accounts where custody = 'member'")
      ).rows;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.owner_user_id === s.victorId)).toBe(true);
      expect(
        (await s.appRole.query("select * from app.connector_accounts where id = $1", [samRow?.id])).rowCount,
      ).toBe(0);
      expect(
        (
          await s.appRole.query(
            "update app.connector_accounts set status = 'needs_reconnect' where id = $1",
            [samRow?.id],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (await s.appRole.query("delete from app.connector_accounts where id = $1", [samRow?.id])).rowCount,
      ).toBe(0);
    });
    await asUser(null, async () => {
      expect(
        (
          await s.appRole.query(
            "select count(*)::int as n from app.connector_accounts where custody = 'member'",
          )
        ).rows[0].n,
      ).toBe(0);
    });
    await expect(
      asUser(s.victorId, () =>
        insertConnectorAccount(s.appRole, {
          organization_id: s.orgA,
          server_id: oauth.id,
          custody: "member",
          owner_user_id: s.alexId,
          created_by: s.victorId,
        }),
      ),
    ).rejects.toThrow(/row-level security/u);
    expect(await connectionRow(s, s.samId, oauth.id)).toMatchObject({ status: "connected" });
  });

  it("the admin count and the clearing still reach every member's connection (#170 / #186)", async () => {
    const svc = await registerConnector(s);
    await connectOAuth(s, s.victor, svc.id);
    await connectOAuth(s, s.sam, svc.id);
    await connectOAuth(s, s.alex, svc.id);
    expect((await ok(s.victor.request("GET", `/api/v1/mcp-servers/${svc.id}`))).memberConnections).toBe(3);
    const listed = (await ok(s.victor.request("GET", "/api/v1/mcp-servers"))).servers.find(
      (x: Json) => x.id === svc.id,
    );
    expect(listed.memberConnections).toBe(3);
    // Neither the count nor any admin route exposes a member's credential.
    const all = JSON.stringify(await ok(s.victor.request("GET", `/api/v1/mcp-servers/${svc.id}`)));
    for (const u of [s.samId, s.alexId]) {
      const b = await bundleOf(s, s.orgA, u, svc.id);
      expect(all).not.toContain(b?.accessToken);
      expect(all).not.toContain(b?.refreshToken);
    }
    const secrets = (
      await s.su.query(
        "select secret_id from app.connector_accounts where server_id = $1 and custody = 'member'",
        [svc.id],
      )
    ).rows.map((r) => r.secret_id);
    await fails(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, { authMode: "org_secret" }),
      409,
      "connections_exist",
    );
    await ok(
      s.victor.request("PATCH", `/api/v1/mcp-servers/${svc.id}`, {
        authMode: "org_secret",
        clearConnections: true,
      }),
    );
    expect(
      (
        await s.su.query("select count(*)::int as n from app.connector_accounts where server_id = $1", [
          svc.id,
        ])
      ).rows[0].n,
    ).toBe(0);
    expect(
      (await s.su.query("select count(*)::int as n from app.secrets where id = any($1)", [secrets])).rows[0]
        .n,
    ).toBe(0);
    expect((await auditRows(s, s.orgA, ["connector.connections_cleared"])).at(-1)).toMatchObject({
      metadata: { serverId: svc.id, count: 3, reason: "mode_changed" },
    });

    const del = await registerConnector(s);
    await connectOAuth(s, s.sam, del.id);
    await connectOAuth(s, s.alex, del.id);
    await fails(s.victor.request("DELETE", `/api/v1/mcp-servers/${del.id}`), 409, "connections_exist");
    await ok(s.victor.request("DELETE", `/api/v1/mcp-servers/${del.id}?clearConnections=true`));
    expect(
      (
        await s.su.query("select count(*)::int as n from app.connector_accounts where server_id = $1", [
          del.id,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("org B: lists nothing of org A, and a row of org B pointing at org A's server is never read, refreshed or used (#169)", async () => {
    expect(await listOf(s.eve)).toEqual([]);
    const { core } = s.stack.built;
    const canary = "ORG-B-FORGED-TOKEN";
    const secretId = await core.db.withTenant({ organizationId: s.orgB, userId: s.eveId }, (tx) =>
      core.secrets.putSealed(tx, {
        name: "forged",
        kind: "connector_credential",
        value: JSON.stringify({ kind: "secret", value: canary }),
        aad: connectionAad(s.orgB, s.eveId, oauth.id),
      }),
    );
    // The account model refuses the forged row itself: an account's server is always one of its own organization's.
    await expect(
      insertConnectorAccount(s.su, {
        organization_id: s.orgB,
        server_id: oauth.id,
        custody: "member",
        owner_user_id: s.eveId,
        aad_form: 1,
        secret_id: secretId,
      }),
    ).rejects.toThrow(/connector_accounts_mcp_server_fk/u);
    const eve = key(s.eveId, oauth.id, s.orgB);
    expect(await accessTokenFor(core, eve)).toEqual({ ok: false, reason: "not_connected" });
    expect(await forceRefresh(core, eve)).toEqual({ ok: false, reason: "not_connected" });
    expect(await listOf(s.eve)).toEqual([]);
    await fails(s.eve.request("DELETE", `/api/v1/connectors/${oauth.id}/connection`), 404);
    await fails(s.eve.request("POST", `/api/v1/connectors/${oauth.id}/connect`), 404);
    await fails(s.eve.request("PUT", `/api/v1/connectors/${oauth.id}/secret`, { value: "x" }), 404);
    await fails(s.eve.request("POST", `/api/v1/connectors/${oauth.id}/probe`), 404);
    // Org A never counts or lists it either.
    const a = await ok(s.victor.request("GET", `/api/v1/mcp-servers/${oauth.id}`));
    const counted = (
      await s.su.query(
        "select count(*)::int as n from app.connector_accounts where server_id = $1 and organization_id = $2 and custody = 'member'",
        [oauth.id, s.orgA],
      )
    ).rows[0].n;
    expect(a.memberConnections).toBe(counted);
    expect(JSON.stringify(await listOf())).not.toContain(canary);
    await s.su.query("delete from app.connector_accounts where organization_id = $1", [s.orgB]);
  });

  it("a member denied connector.connect gets 403 on the connect routes, still lists and disconnects their own connections (#196)", async () => {
    await ok(s.alex.request("PUT", `/api/v1/connectors/${keyServer.id}/secret`, { value: "alex-key" }));
    const full = await ok(s.alex.request("GET", "/api/v1/connectors"));
    expect(full.canConnect).toBe(true);
    expect((full.connectors as Json[]).map((c) => c.serverId)).toEqual(
      expect.arrayContaining([oauth.id, keyServer.id]),
    );
    const rule = await ok(
      s.victor.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: s.alexId,
        permission: "connector.connect",
        effect: "deny",
      }),
    );
    try {
      // The withdrawal view: only the member's own connections, and the web offers Disconnect only.
      const own = await ok(s.alex.request("GET", "/api/v1/connectors"));
      expect(own.canConnect).toBe(false);
      expect((own.connectors as Json[]).map((c) => [c.serverId, c.status])).toEqual([
        [keyServer.id, "connected"],
      ]);
      await fails(s.alex.request("POST", `/api/v1/connectors/${oauth.id}/connect`), 403);
      await fails(s.alex.request("PUT", `/api/v1/connectors/${keyServer.id}/secret`, { value: "k" }), 403);
      // Withdrawing is always allowed: a denied member can still delete their own connection.
      await fails(
        s.alex.request("DELETE", `/api/v1/connectors/${oauth.id}/connection`),
        404,
        "not_connected",
      );
      expect((await s.alex.request("DELETE", `/api/v1/connectors/${keyServer.id}/connection`)).status).toBe(
        204,
      );
      expect((await ok(s.alex.request("GET", "/api/v1/connectors"))).connectors).toEqual([]);
    } finally {
      await ok(s.victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
    }
  });
});

// ---------------------------------------------------------------- 07.14-07 Task 3: the organization's credential

describe("organization custody (07.14)", () => {
  let org: Json;
  const orgKey = (serverId = org.id, organizationId = s.orgA, actingUserId: string | null = s.victorId) => ({
    organizationId,
    serverId,
    principal: "organization" as const,
    actingUserId,
  });
  const orgRow = (serverId = org.id) => orgConnectionRow(s, s.orgA, serverId);
  async function connectOrg(serverId = org.id) {
    expect((await connectOrgOAuth(s, s.victor, serverId)).status).toBe(302);
  }

  beforeAll(async () => {
    org = await registerOrgConnector(s);
  });

  it("two racing callers on an expiring organization token make one refresh; two forced refreshes make one; no reuse", async () => {
    s.fake.setScenario({ expires_in: 2 });
    await connectOrg();
    s.fake.setScenario({});
    // Past the first half of its 2 s life: it is refreshed before use (WR-04).
    await new Promise((r) => setTimeout(r, 1_100));
    const before = await fakeStats(s);
    const [a, b] = await Promise.all([
      accessTokenFor(s.stack.built.core, orgKey()),
      accessTokenFor(s.stack.built.core, orgKey(org.id, s.orgA, s.samId)),
    ]);
    if (!a.ok || !b.ok) throw new Error("expected tokens");
    expect(a.headerValue).toBe(b.headerValue);
    expect(await refreshes()).toBe(before.tokenRequests.refresh_token + 1);
    expect((await fakeStats(s)).accessTokenHashes).toContain(sha(a.headerValue.slice(7)));
    expect(Date.parse((await orgRow())?.access_expires_at)).toBeGreaterThan(Date.now() + 3_000_000);

    // A fresh grant: the refresh above is still inside the lock window (which would be reused).
    await connectOrg();
    const mid = await refreshes();
    const old = await accessTokenFor(s.stack.built.core, orgKey());
    const [c, d] = await Promise.all([
      forceRefresh(s.stack.built.core, orgKey()),
      forceRefresh(s.stack.built.core, orgKey(org.id, s.orgA, null)),
    ]);
    if (!c.ok || !d.ok || !old.ok) throw new Error("expected tokens");
    expect(c.headerValue).toBe(d.headerValue);
    expect(c.headerValue).not.toBe(old.headerValue);
    expect(await refreshes()).toBe(mid + 1);
    expect((await fakeStats(s)).refreshReuse).toBe(before.refreshReuse);
  });

  it("an issuer change → needs_reconnect (provider_changed): no token request at either issuer, revoked at the old one", async () => {
    await connectOrg();
    const before = (await fakeStats(s)).tokenRequests;
    const revoked = await revocations();
    s.fake.setScenario({ different_issuer: true });
    expect(await forceRefresh(s.stack.built.core, orgKey())).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    expect((await fakeStats(s)).tokenRequests).toEqual(before);
    expect(await revocations()).toBe(revoked + 1);
    expect(await orgRow()).toMatchObject({
      status: "needs_reconnect",
      last_error: "issuer_changed",
      secret_id: null,
    });
    s.fake.setScenario({});
    expect((await ok(s.victor.request("GET", `/api/v1/mcp-servers/${org.id}`))).orgConnection).toMatchObject({
      status: "needs_reconnect",
      reconnectReason: "provider_changed",
      hasSecret: false,
    });
  });

  it("a refused refresh → needs_reconnect (revoked), audited connector.org_needs_reconnect; markNeedsReconnect does the same", async () => {
    await connectOrg();
    s.fake.setScenario({ revoke_all: true });
    expect(await forceRefresh(s.stack.built.core, orgKey())).toEqual({
      ok: false,
      reason: "needs_reconnect",
    });
    s.fake.setScenario({});
    expect((await ok(s.victor.request("GET", `/api/v1/mcp-servers/${org.id}`))).orgConnection).toMatchObject({
      status: "needs_reconnect",
      reconnectReason: "revoked",
    });
    const refusedAudit = (await auditRows(s, s.orgA, ["connector.org_needs_reconnect"])).at(-1);
    expect(refusedAudit).toMatchObject({
      user_id: s.victorId,
      metadata: { serverId: org.id, code: "invalid_grant", revokeAtIssuer: true },
    });
    // The member audit name is never used for the organization's credential.
    expect(
      (await auditRows(s, s.orgA, ["connector.needs_reconnect"])).some((r) => r.metadata.serverId === org.id),
    ).toBe(false);

    await connectOrg();
    const b = await orgBundleOf(s, s.orgA, org.id);
    const revoked = await revocations();
    await markNeedsReconnect(s.stack.built.core, { ...orgKey(), code: "upstream_unauthorized" });
    expect(await orgRow()).toMatchObject({ status: "needs_reconnect", last_error: "upstream_unauthorized" });
    expect(await revocations()).toBe(revoked + 1);
    expect(await refreshStatus(b)).toBe(400);
    expect((await auditRows(s, s.orgA, ["connector.org_needs_reconnect"])).at(-1)).toMatchObject({
      metadata: { serverId: org.id, code: "upstream_unauthorized", revokeAtIssuer: true },
    });
  });

  it("Disconnect revokes at the provider, then deletes the row and its secret; a second one is 404 and sends nothing", async () => {
    await connectOrg();
    const secretId = (await orgRow())?.secret_id;
    const before = await revocations();
    expect((await s.victor.request("DELETE", `/api/v1/connectors/${org.id}/org-connection`)).status).toBe(
      204,
    );
    expect(await revocations()).toBe(before + 1);
    expect(await orgRow()).toBeUndefined();
    expect((await s.su.query("select 1 from app.secrets where id = $1", [secretId])).rowCount).toBe(0);
    expect((await auditRows(s, s.orgA, ["connector.org_disconnected"])).at(-1)).toMatchObject({
      user_id: s.victorId,
      metadata: { serverId: org.id, method: "oauth", revoked: true, reason: "admin" },
    });
    expect((await ok(s.victor.request("GET", `/api/v1/mcp-servers/${org.id}`))).orgConnection).toBeNull();
    await fails(
      s.victor.request("DELETE", `/api/v1/connectors/${org.id}/org-connection`),
      404,
      "not_connected",
    );
    expect(await revocations()).toBe(before + 1);
    // Only an admin disconnects the organization's account.
    await connectOrg();
    await fails(s.sam.request("DELETE", `/api/v1/connectors/${org.id}/org-connection`), 403);
    expect((await orgRow())?.status).toBe("connected");
  });

  it("with the provider down Disconnect still deletes (revoked false)", async () => {
    await connectOrg();
    s.setDown(true);
    expect((await s.victor.request("DELETE", `/api/v1/connectors/${org.id}/org-connection`)).status).toBe(
      204,
    );
    s.setDown(false);
    expect(await orgRow()).toBeUndefined();
    expect((await auditRows(s, s.orgA, ["connector.org_disconnected"])).at(-1)).toMatchObject({
      metadata: { serverId: org.id, revoked: false, reason: "admin" },
    });
  });

  it("Re-probe lists tools with the organization's token for an org server; a member server keeps the admin's own", async () => {
    const notConnected = await fails(
      s.victor.request("POST", `/api/v1/connectors/${org.id}/probe`),
      409,
      "not_connected",
    );
    // IN-01: the organization's copy, never the member's "You aren't connected".
    expect(notConnected.error.message).toBe(
      `The organization hasn't connected ${org.name} yet. An admin can connect it in Settings › MCP servers.`,
    );
    await connectOrg();
    await s.su.query("delete from app.mcp_server_tools where server_id = $1", [org.id]);
    // Víctor has no member connection to it: only the organization's token can list these tools.
    expect(await connectionRow(s, s.victorId, org.id)).toBeUndefined();
    const dto = await ok(s.victor.request("POST", `/api/v1/connectors/${org.id}/probe`));
    expect(dto.tools.map((t: Json) => t.name).sort()).toEqual(["create_record", "echo_auth", "whoami"]);
    expect(dto.status).toBe("ready");
    await fails(s.sam.request("POST", `/api/v1/connectors/${org.id}/probe`), 403);
    const member = await registerConnector(s);
    const own = await fails(
      s.victor.request("POST", `/api/v1/connectors/${member.id}/probe`),
      409,
      "not_connected",
    );
    expect(own.error.message).toBe("You aren't connected to this connector.");
  });

  it("a bundle swapped between the organization row and a member row of the same server fails closed both ways", async () => {
    await connectOrg();
    const { core } = s.stack.built;
    const orgSecret = (await orgRow())?.secret_id;
    // A member credential on the same server (seeded below the API: the routes never make one for an org mode).
    await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeConnection(tx, core, {
        userId: s.victorId,
        serverId: org.id,
        bundle: { kind: "secret", value: "X" },
      }),
    );
    const memberSecret = (await connectionRow(s, s.victorId, org.id))?.secret_id;
    const before = (await fakeStats(s)).tokenRequests;
    try {
      // The credentials live in the account model (07.40-17): the swap is made there.
      await s.su.query(
        "update app.connector_accounts set secret_id = $1 where server_id = $2 and custody = 'org' and aad_form = 3",
        [memberSecret, org.id],
      );
      expect(await accessTokenFor(core, orgKey())).toEqual({ ok: false, reason: "needs_reconnect" });
      // The member's key path, with the org secret on the member row and the server read as a member one.
      await s.su.query(
        "update app.connector_accounts set secret_id = $1 where server_id = $2 and custody = 'org' and aad_form = 3",
        [orgSecret, org.id],
      );
      await s.su.query(
        "update app.connector_accounts set secret_id = $1 where custody = 'member' and owner_user_id = $2 and server_id = $3",
        [orgSecret, s.victorId, org.id],
      );
      await s.su.query("update app.mcp_servers set auth_mode = 'per_member_oauth' where id = $1", [org.id]);
      expect(await accessTokenFor(core, key(s.victorId, org.id))).toEqual({
        ok: false,
        reason: "needs_reconnect",
      });
    } finally {
      await s.su.query("update app.mcp_servers set auth_mode = 'org_oauth' where id = $1", [org.id]);
      await s.su.query(
        "delete from app.connector_accounts where custody = 'member' and owner_user_id = $1 and server_id = $2",
        [s.victorId, org.id],
      );
      await s.su.query("delete from app.secrets where id = $1", [memberSecret]);
    }
    expect((await fakeStats(s)).tokenRequests).toEqual(before);
    // Neither failed open destroyed the organization's credential.
    expect((await s.su.query("select 1 from app.secrets where id = $1", [orgSecret])).rowCount).toBe(1);
    expect(await accessTokenFor(core, orgKey())).toMatchObject({ ok: true });
  });

  it("org B can neither read, connect, disconnect, probe nor use org A's organization connection", async () => {
    await connectOrg();
    const { core } = s.stack.built;
    await fails(s.eve.request("DELETE", `/api/v1/connectors/${org.id}/org-connection`), 404);
    await fails(s.eve.request("POST", `/api/v1/connectors/${org.id}/org-connection/connect`), 404);
    await fails(s.eve.request("POST", `/api/v1/connectors/${org.id}/probe`), 404);
    await fails(s.eve.request("GET", `/api/v1/mcp-servers/${org.id}`), 404);
    expect(await accessTokenFor(core, orgKey(org.id, s.orgB, s.eveId))).toEqual({
      ok: false,
      reason: "not_connected",
    });
    expect(
      await core.db.withTenant({ organizationId: s.orgB, userId: s.eveId }, (tx) =>
        credentialStatusFor(tx, orgKey(org.id, s.orgB, s.eveId)),
      ),
    ).toBe("not_connected");
    expect(await orgRow()).toMatchObject({ status: "connected" });
  });

  it("credentialStatusFor / touchCredential read and stamp the organization row, and the member row for a member key", async () => {
    await connectOrg();
    const { core } = s.stack.built;
    const inA = <T>(fn: (tx: Parameters<Parameters<typeof core.db.withTenant>[1]>[0]) => Promise<T>) =>
      core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, fn);
    expect(await inA((tx) => credentialStatusFor(tx, orgKey()))).toBe("connected");
    expect((await orgRow())?.last_used_at).toBeNull();
    await inA((tx) => touchCredential(tx, orgKey()));
    expect((await orgRow())?.last_used_at).not.toBeNull();

    await reconnect();
    expect(await inA((tx) => credentialStatusFor(tx, key(s.victorId, oauth.id)))).toBe("connected");
    const unused = await registerConnector(s);
    expect(await inA((tx) => credentialStatusFor(tx, key(s.victorId, unused.id)))).toBe("not_connected");
    await inA((tx) => touchCredential(tx, key(s.victorId, oauth.id)));
    expect((await connectionRow(s, s.victorId, oauth.id))?.last_used_at).not.toBeNull();
    // A member key never reads the organization row, and the organization key never reads a member's.
    expect(await inA((tx) => credentialStatusFor(tx, key(s.victorId, org.id)))).toBe("not_connected");
    expect(await inA((tx) => credentialStatusFor(tx, orgKey(oauth.id)))).toBe("not_connected");
  });
});

// ---------------------------------------------------------------- 07.40-06: every custody reads connector_accounts

describe("legacy-sealed credentials open from connector_accounts (07.40 D-05)", () => {
  /** The account key of a `connector_accounts` row: the same credential named by its account id. */
  const byAccount = (row: Json, custody: AccountKey["custody"], actingUserId: string | null): AccountKey => ({
    principal: "account",
    accountId: row.id,
    custody,
    organizationId: row.organization_id,
    serverId: row.server_id,
    actingUserId,
  });
  /** The refresh locks (Redis `SET NX`) a call takes, by key name. */
  async function locksTakenBy(fn: () => Promise<unknown>): Promise<string[]> {
    const set = vi.spyOn(s.stack.built.core.bus.pub, "set");
    try {
      await fn();
      return [
        ...new Set(set.mock.calls.map((c) => String(c[0])).filter((k) => k.startsWith("ocw:conn:refresh:"))),
      ];
    } finally {
      set.mockRestore();
    }
  }
  /** Both keys open the same seal, and a forced refresh through either takes the one legacy lock. */
  async function sameCredential(legacy: CredentialKey, account: AccountKey, lock: string) {
    const { core } = s.stack.built;
    const a = await accessTokenFor(core, legacy);
    const b = await accessTokenFor(core, account);
    if (!a.ok || !b.ok) throw new Error("expected tokens");
    expect(b.headerValue).toBe(a.headerValue);
    expect(await locksTakenBy(() => forceRefresh(core, account))).toEqual([lock]);
    expect(await locksTakenBy(() => forceRefresh(core, legacy))).toEqual([lock]);
    const after = await accessTokenFor(core, legacy);
    const again = await accessTokenFor(core, account);
    if (!after.ok || !again.ok) throw new Error("expected tokens after the refresh");
    expect(again.headerValue).toBe(after.headerValue);
  }
  /**
   * The legacy key answers from the account row: a state written to `connector_accounts` alone (the mirror is one-way,
   * so the earlier table still says `connected`) is what the earlier key sees; then it is put back.
   */
  async function readsTheAccountRow(legacy: CredentialKey, accountId: string) {
    const { core } = s.stack.built;
    await s.su.query("update app.connector_accounts set status = 'needs_reconnect' where id = $1", [
      accountId,
    ]);
    try {
      expect(await accessTokenFor(core, legacy)).toEqual({ ok: false, reason: "needs_reconnect" });
      expect(
        await core.db.withTenant(
          { organizationId: legacy.organizationId, userId: "userId" in legacy ? legacy.userId : s.victorId },
          (tx) => credentialStatusFor(tx, legacy),
        ),
      ).toBe("needs_reconnect");
    } finally {
      await s.su.query("update app.connector_accounts set status = 'connected' where id = $1", [accountId]);
    }
    expect(await accessTokenFor(core, legacy)).toMatchObject({ ok: true });
  }

  it("a member account made by the real connect flow (form 2) opens by account id, locks per connection", async () => {
    const server = await registerConnector(s);
    expect((await connectOAuth(s, s.victor, server.id)).status).toBe(302);
    const row = await connectionRow(s, s.victorId, server.id);
    expect(row).toMatchObject({ custody: "member", audience_kind: "owner", aad_form: 2, method: "oauth" });
    const legacy = key(s.victorId, server.id);
    await sameCredential(legacy, byAccount(row as Json, "member", s.victorId), `ocw:conn:refresh:${row?.id}`);
    await readsTheAccountRow(legacy, row?.id);
  });

  it("a member account still sealed with the form without its id (form 1) opens, refreshes and stays form 1", async () => {
    const server = await registerConnector(s);
    expect((await connectOAuth(s, s.sam, server.id)).status).toBe(302);
    const row = (await connectionRow(s, s.samId, server.id)) as Json;
    const { core } = s.stack.built;
    // Seeded as a credential sealed before 07.4 multi-account: the AAD without the connection id.
    await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, async (tx) => {
      const value = await core.secrets.revealSealed(
        tx,
        row.secret_id,
        connectionAad(s.orgA, s.samId, server.id, row.id),
      );
      await core.secrets.replaceSealed(tx, row.secret_id, value, connectionAad(s.orgA, s.samId, server.id));
    });
    await s.su.query("update app.connector_accounts set aad_form = 1 where id = $1", [row.id]);
    expect(await connectionRow(s, s.samId, server.id)).toMatchObject({
      aad_form: 1,
      secret_id: row.secret_id,
    });
    const legacy = key(s.samId, server.id);
    await sameCredential(legacy, byAccount(row, "member", s.samId), `ocw:conn:refresh:${row.id}`);
    // The refreshed bundle was sealed in place with the same form: nothing moved to another AAD.
    const after = (await connectionRow(s, s.samId, server.id)) as Json;
    expect(after).toMatchObject({ aad_form: 1, secret_id: row.secret_id });
    expect(await accountBundleOf(s, after)).toMatchObject({ kind: "oauth" });
    await readsTheAccountRow(legacy, row.id);
  });

  it("the organization's account (form 3) opens by account id and keeps the per-server lock", async () => {
    const org = await registerOrgConnector(s);
    expect((await connectOrgOAuth(s, s.victor, org.id)).status).toBe(302);
    const row = (await orgConnectionRow(s, s.orgA, org.id)) as Json;
    expect(row).toMatchObject({ custody: "org", audience_kind: "company", aad_form: 3, method: "oauth" });
    const legacy = {
      organizationId: s.orgA,
      serverId: org.id,
      principal: "organization" as const,
      actingUserId: s.samId,
    };
    await sameCredential(legacy, byAccount(row, "org", s.samId), `ocw:conn:refresh:org:${org.id}`);
    await readsTheAccountRow(legacy, row.id);
  });

  it("a bot's fixed account (form 5) opens by account id and keeps the per-row bot lock", async () => {
    const server = await registerConnector(s);
    expect((await connectOAuth(s, s.alex, server.id)).status).toBe(302);
    // A live grant for the bot: the fake's refresh tokens work for whoever presents them with the client.
    const grant = await bundleOf(s, s.orgA, s.alexId, server.id);
    await s.su.query(
      "delete from app.connector_accounts where custody = 'member' and owner_user_id = $1 and server_id = $2",
      [s.alexId, server.id],
    );
    const agentId = (
      await s.su.query(
        `insert into app.agents (organization_id, name, username, instructions, model_provider, model_id, status, scope)
         values ($1, 'Ledger', $2, 'Help', 'mock', 'mock-1', 'ready', 'team') returning id`,
        [s.orgA, `ledger-${server.id.slice(0, 6)}`],
      )
    ).rows[0].id as string;
    const { core } = s.stack.built;
    await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, async (tx) => {
      await storeBotConnection(tx, core, {
        agentId,
        serverId: server.id,
        // biome-ignore lint/suspicious/noExplicitAny: the sealed bundle read back above, stored as-is
        bundle: grant as any,
        connectedBy: s.victorId,
        connectedAs: null,
      });
    });
    const row = (
      await s.su.query(
        "select * from app.connector_accounts where custody = 'bot' and agent_id = $1 and server_id = $2",
        [agentId, server.id],
      )
    ).rows[0] as Json;
    expect(row).toMatchObject({ audience_kind: "bot", aad_form: 5, method: "oauth", owner_user_id: null });
    const legacy = {
      organizationId: s.orgA,
      agentId,
      serverId: server.id,
      principal: "bot" as const,
      actingUserId: s.samId,
    };
    await sameCredential(legacy, byAccount(row, "bot", s.samId), `ocw:conn:refresh:bot:${row.id}`);
    await readsTheAccountRow(legacy, row.id);
  });
});
