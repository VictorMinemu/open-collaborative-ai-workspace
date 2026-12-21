import { MeResponse, workspaceViewerKey } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TestClient } from "../../testing";
import {
  assertNoGlobalFetch,
  auditRows,
  authorize,
  type ConnectorsStack,
  connectionRow,
  type Json,
  ok,
  registerConnector,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";

/**
 * ADR-0115: a member connects a per-member OAuth connector from the installed desktop app. The system browser that
 * finishes the provider's sign-in has no desktop session cookie, so the callback only parks the code under the flow
 * id and shows a fixed page; the session that started the flow redeems it with `POST /connectors/oauth/complete`.
 * Real PostgreSQL + Redis and the in-process fake OAuth-protected MCP server.
 */

let s: ConnectorsStack;
const INSTALLED = "ocw-app://workspace";
const DONE = "Done. Return to OCW.";
const FAILED = "Sign-in didn't finish. Return to OCW and try again.";
const EXPIRED = "This sign-in expired. Return to OCW and try again.";

beforeAll(async () => {
  s = await startConnectorsStack();
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(s);
  s.fake.setScenario({});
});

afterAll(async () => {
  await s?.stop();
});

/** The installed client's headers for `client`'s own session (what Electron main sends). */
async function installed(client: TestClient): Promise<Record<string, string>> {
  const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
  return {
    origin: INSTALLED,
    "x-ocw-workspace": "installed",
    "x-ocw-viewer": workspaceViewerKey({
      sessionId: me.sessionId,
      userId: me.user.id,
      organizationId: me.organization.id,
    }),
  };
}

/** A request with the installed headers and the client's own cookie (the jar is sent explicitly). */
async function asInstalled(client: TestClient, method: string, path: string, body?: unknown) {
  return client.request(method, path, body, {
    headers: { ...(await installed(client)), cookie: client.cookieHeader },
  });
}

const complete = (client: TestClient, flowId: string) =>
  asInstalled(client, "POST", "/api/v1/connectors/oauth/complete", { flowId });

/** The system browser on the callback: no cookie at all. */
async function browserCallback(location: string) {
  const target = new URL(location);
  const res = await fetch(`${s.stack.baseUrl}${target.pathname}${target.search}`, { redirect: "manual" });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

const installedKey = (flowId: string) => `ocw:conn:oauth:installed:${flowId}`;
const redis = () => s.stack.built.core.bus.pub;

async function startInstalled(client: TestClient, path: string, body?: unknown) {
  const start = await ok(asInstalled(client, "POST", path, body));
  expect(start.flowId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/u));
  return start as { authorizeUrl: string; flowId: string };
}

async function secondSession(email: string, password: string): Promise<TestClient> {
  const c = new TestClient(s.stack.baseUrl);
  const res = await c.request("POST", "/api/auth/sign-in/email", { email, password });
  expect(res.status).toBe(200);
  return c;
}

describe("installed connector sign-in", () => {
  let server: Json;

  beforeAll(async () => {
    server = await registerConnector(s);
  });

  it("the installed start answers a flow id; the web start does not, and its cookie callback is unchanged", async () => {
    const web = await ok(s.victor.request("POST", `/api/v1/connectors/${server.id}/connect`));
    expect(Object.keys(web)).toEqual(["authorizeUrl"]);
    const start = await startInstalled(s.victor, `/api/v1/connectors/${server.id}/connect`);
    expect(new URL(start.authorizeUrl).origin).toBe(s.fakeBase);
  });

  it("parks the code at the browser callback and connects only when the starting session completes", async () => {
    const before = (await auditRows(s, s.orgA, ["connector.connected"])).length;
    const start = await startInstalled(s.victor, `/api/v1/connectors/${server.id}/connect`);
    const ttl = await redis().ttl(installedKey(start.flowId));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(600);
    expect(await ok(complete(s.victor, start.flowId))).toEqual({ status: "pending" });

    const location = await authorize(s, start.authorizeUrl);
    const page = await browserCallback(location);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/^text\/html/u);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("location")).toBeNull();
    expect(page.text).toContain(DONE);
    // The parked outcome keeps the flow's lifetime.
    const parkedTtl = await redis().ttl(installedKey(start.flowId));
    expect(parkedTtl).toBeGreaterThan(0);
    expect(parkedTtl).toBeLessThanOrEqual(ttl);
    // Nothing reflected from the query.
    const code = new URL(location).searchParams.get("code") ?? "";
    expect(page.text).not.toContain(code);
    // Nothing is stored until the session completes.
    expect((await auditRows(s, s.orgA, ["connector.connected"])).length).toBe(before);

    const done = await ok(complete(s.victor, start.flowId));
    expect(done).toMatchObject({ status: "connected", serverId: server.id });
    const row = await connectionRow(s, s.victorId, server.id);
    expect(row?.status).toBe("connected");
    expect(done.accountId).toBe(row?.id);
    const audited = await auditRows(s, s.orgA, ["connector.connected"]);
    expect(audited.length).toBe(before + 1);
    expect(audited.at(-1)).toMatchObject({
      user_id: s.victorId,
      metadata: { serverId: server.id, method: "oauth", issuer: `${s.fakeBase}/mcp-oauth` },
    });
    // One use.
    expect(await ok(complete(s.victor, start.flowId))).toEqual({ status: "failed", code: "flow_expired" });
  });

  it("another session of the same user, or another member, gets 404 and does not consume the sign-in", async () => {
    const start = await startInstalled(s.sam, `/api/v1/connectors/${server.id}/connect`);
    await browserCallback(await authorize(s, start.authorizeUrl));
    const other = await secondSession("sam@example.test", "another-long-password");
    expect((await complete(other, start.flowId)).status).toBe(404);
    expect((await complete(s.alex, start.flowId)).status).toBe(404);
    expect((await complete(s.eve, start.flowId)).status).toBe(404);
    expect(await ok(complete(s.sam, start.flowId))).toMatchObject({
      status: "connected",
      serverId: server.id,
    });
  });

  it("an expired sign-in renders the expired page without redeeming, and completion answers flow_expired", async () => {
    const start = await startInstalled(s.victor, `/api/v1/connectors/${server.id}/connect`);
    const location = await authorize(s, start.authorizeUrl);
    await redis().del(installedKey(start.flowId));
    const page = await browserCallback(location);
    expect(page.status).toBe(200);
    expect(page.text).toContain(EXPIRED);
    expect(await ok(complete(s.victor, start.flowId))).toEqual({ status: "failed", code: "flow_expired" });
    // An unknown flow id is the same answer.
    expect(await ok(complete(s.victor, crypto.randomUUID()))).toEqual({
      status: "failed",
      code: "flow_expired",
    });
  });

  it("a denied consent and an issuer mismatch fail with their closed codes, audited once each", async () => {
    for (const [scenario, code] of [
      [{ deny: true }, "access_denied"],
      [{ wrong_iss: true }, "issuer_mismatch"],
    ] as const) {
      const before = (await auditRows(s, s.orgA, ["connector.connect_failed"])).length;
      s.fake.setScenario(scenario);
      const start = await startInstalled(s.victor, `/api/v1/connectors/${server.id}/connect`);
      const page = await browserCallback(await authorize(s, start.authorizeUrl));
      expect(page.status).toBe(200);
      expect(page.text).toContain(FAILED);
      expect(page.text).not.toContain("denied the request");
      expect(await ok(complete(s.victor, start.flowId))).toEqual({ status: "failed", code });
      const failed = await auditRows(s, s.orgA, ["connector.connect_failed"]);
      expect(failed.length).toBe(before + 1);
      expect(failed.at(-1)).toMatchObject({ metadata: { serverId: server.id, code } });
      expect(await ok(complete(s.victor, start.flowId))).toEqual({ status: "failed", code: "flow_expired" });
    }
  });

  it("a new account and a reconnect from the installed client complete the same way", async () => {
    const accounts = await registerConnector(s);
    const start = await startInstalled(s.alex, `/api/v1/connectors/${accounts.id}/accounts`, {
      label: "Work",
    });
    await browserCallback(await authorize(s, start.authorizeUrl));
    const created = await ok(complete(s.alex, start.flowId));
    expect(created).toMatchObject({ status: "connected", serverId: accounts.id });
    const rows = (
      await s.su.query(
        "select id, label from app.connector_connections where server_id = $1 and user_id = $2",
        [accounts.id, s.alexId],
      )
    ).rows;
    expect(rows).toEqual([{ id: created.accountId, label: "Work" }]);

    const again = await startInstalled(
      s.alex,
      `/api/v1/connectors/${accounts.id}/accounts/${created.accountId}/reconnect`,
      {},
    );
    await browserCallback(await authorize(s, again.authorizeUrl));
    expect(await ok(complete(s.alex, again.flowId))).toMatchObject({
      status: "connected",
      serverId: accounts.id,
      accountId: created.accountId,
    });
  });

  it("an organization sign-in started from the installed client gets no flow id", async () => {
    const org = await registerOrgConnector(s);
    const start = await ok(
      asInstalled(s.victor, "POST", `/api/v1/connectors/${org.id}/org-connection/connect`),
    );
    expect(Object.keys(start)).toEqual(["authorizeUrl"]);
  });
});
