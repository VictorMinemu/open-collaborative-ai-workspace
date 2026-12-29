import { randomBytes, randomUUID } from "node:crypto";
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
 * ADR-0116: a member connects a per-member OAuth connector from the installed desktop app. The system browser that
 * finishes the provider's sign-in has no desktop session cookie. The callback parks the code under the flow id and
 * sends that browser to the starting machine's own loopback listener with a one-time release; only the session that
 * started the flow, holding that release, redeems the code (`POST /connectors/oauth/complete`). A browser on another
 * machine (a victim phished with the authorize URL) reaches its own 127.0.0.1, so the release never reaches the
 * attacker. Real PostgreSQL + Redis and the in-process fake OAuth-protected MCP server.
 */

let s: ConnectorsStack;
const INSTALLED = "ocw-app://workspace";
const EXPIRED = "This sign-in expired. Return to Tandem and try again.";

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

type Loopback = { port: number; flowToken: string };
const loopback = (): Loopback => ({
  port: 20_000 + Math.floor(Math.random() * 40_000),
  flowToken: randomBytes(32).toString("base64url"),
});

const complete = (client: TestClient, flowId: string, release?: string) =>
  asInstalled(client, "POST", "/api/v1/connectors/oauth/complete", {
    flowId,
    ...(release === undefined ? {} : { release }),
  });

/** A browser on the callback with no OCW cookie at all (the system browser, or a victim's). */
async function browserCallback(location: string) {
  const target = new URL(location);
  const res = await fetch(`${s.stack.baseUrl}${target.pathname}${target.search}`, { redirect: "manual" });
  return {
    status: res.status,
    headers: res.headers,
    location: res.headers.get("location") ?? "",
    text: await res.text(),
  };
}

/** The release the callback sent to `lb`'s listener; fails unless the redirect is exactly that loopback. */
function releaseFor(location: string, lb: Loopback): string {
  const url = new URL(location);
  expect(`${url.protocol}//${url.host}${url.pathname}`).toBe(
    `http://127.0.0.1:${lb.port}/ocw/connector/${lb.flowToken}`,
  );
  expect([...url.searchParams.keys()]).toEqual(["release"]);
  const release = url.searchParams.get("release") ?? "";
  expect(release).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  return release;
}

const installedKey = (flowId: string) => `ocw:conn:oauth:installed:${flowId}`;
const redis = () => s.stack.built.core.bus.pub;

async function startInstalled(client: TestClient, path: string, body: Json = {}) {
  const lb = loopback();
  const start = await ok(asInstalled(client, "POST", path, { ...body, loopback: lb }));
  expect(start.flowId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/u));
  return { ...(start as { authorizeUrl: string; flowId: string }), lb };
}

/** Start → the provider → the browser's callback; returns the start and the release the loopback got. */
async function signedIn(client: TestClient, path: string, body: Json = {}) {
  const start = await startInstalled(client, path, body);
  const page = await browserCallback(await authorize(s, start.authorizeUrl));
  expect(page.status).toBe(303);
  return { ...start, release: releaseFor(page.location, start.lb) };
}

async function secondSession(email: string, password: string): Promise<TestClient> {
  const c = new TestClient(s.stack.baseUrl);
  const res = await c.request("POST", "/api/auth/sign-in/email", { email, password });
  expect(res.status).toBe(200);
  return c;
}

const failedAudits = async () => auditRows(s, s.orgA, ["connector.connect_failed"]);

describe("installed connector sign-in with a loopback release", () => {
  let server: Json;
  const connect = () => `/api/v1/connectors/${server.id}/connect`;

  beforeAll(async () => {
    server = await registerConnector(s);
  });

  it("only an installed start with a loopback gets a flow id", async () => {
    const web = await ok(s.victor.request("POST", connect()));
    expect(Object.keys(web)).toEqual(["authorizeUrl"]);
    // Installed, but an older desktop without a loopback: the ordinary cookie-bound flow.
    expect(Object.keys(await ok(asInstalled(s.victor, "POST", connect())))).toEqual(["authorizeUrl"]);
    const start = await startInstalled(s.victor, connect());
    expect(new URL(start.authorizeUrl).origin).toBe(s.fakeBase);
    // The loopback never appears in what the provider or the consenting browser sees before the callback.
    expect(start.authorizeUrl).not.toContain(start.lb.flowToken);
    expect(start.authorizeUrl).not.toContain(String(start.lb.port));
  });

  it("a web-origin start never gets installed completion, spoofed headers or not", async () => {
    // The installed markers copied onto a web-origin request (with or without the viewer): the app hooks refuse it.
    const headers = await installed(s.victor);
    const spoofs: Record<string, string>[] = [
      { "x-ocw-workspace": headers["x-ocw-workspace"]!, "x-ocw-viewer": headers["x-ocw-viewer"]! },
      { "x-ocw-workspace": headers["x-ocw-workspace"]! },
    ];
    for (const spoof of spoofs) {
      const res = await s.victor.request("POST", connect(), { loopback: loopback() }, { headers: spoof });
      expect(res.status).toBe(403);
    }
    // A loopback body from the web origin is ignored: the ordinary cookie-bound flow.
    const start = await ok(s.victor.request("POST", connect(), { loopback: loopback() }));
    expect(Object.keys(start)).toEqual(["authorizeUrl"]);
    // Completed in a browser without the member's cookie: the session check refuses it.
    const page = await browserCallback(await authorize(s, start.authorizeUrl));
    expect(page.status).toBe(302);
    expect(page.location).toContain("error=session_mismatch");
    expect(page.location).not.toContain("127.0.0.1");
  });

  it("happy path: the callback parks the code and sends the browser to the starting loopback", async () => {
    const before = (await auditRows(s, s.orgA, ["connector.connected"])).length;
    const start = await startInstalled(s.victor, connect());
    const ttl = await redis().ttl(installedKey(start.flowId));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(600);

    const location = await authorize(s, start.authorizeUrl);
    const page = await browserCallback(location);
    expect(page.status).toBe(303);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const release = releaseFor(page.location, start.lb);
    const code = new URL(location).searchParams.get("code") ?? "";
    expect(page.location).not.toContain(code);
    // The release is stored hashed only.
    const parked = (await redis().get(installedKey(start.flowId))) ?? "";
    expect(parked).not.toContain(release);
    const parkedTtl = await redis().ttl(installedKey(start.flowId));
    expect(parkedTtl).toBeGreaterThan(0);
    expect(parkedTtl).toBeLessThanOrEqual(ttl);
    // Nothing is stored until the session completes with the release.
    expect((await auditRows(s, s.orgA, ["connector.connected"])).length).toBe(before);

    const done = await ok(complete(s.victor, start.flowId, release));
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
    expect(await ok(complete(s.victor, start.flowId, release))).toEqual({
      status: "failed",
      code: "flow_expired",
    });
  });

  it("code injection: a victim consents to the attacker's flow elsewhere; without the release nothing redeems", async () => {
    // Sam (the attacker) starts from his installed app and sends the authorize URL to someone else.
    const start = await startInstalled(s.sam, connect());
    const failedBefore = (await failedAudits()).length;
    // The victim consents in their own browser; the callback sends that browser to ITS 127.0.0.1, not Sam's.
    const page = await browserCallback(await authorize(s, start.authorizeUrl));
    expect(page.status).toBe(303);
    expect(new URL(page.location).hostname).toBe("127.0.0.1");
    // Sam's session cannot complete without the release, and a guess deletes the parked code.
    expect((await complete(s.sam, start.flowId)).status).toBe(400);
    expect(await ok(complete(s.sam, start.flowId, randomBytes(32).toString("base64url")))).toEqual({
      status: "failed",
      code: "session_mismatch",
    });
    expect(await redis().get(installedKey(start.flowId))).toBeNull();
    // Even the real release (had it leaked later) no longer redeems anything.
    expect(await ok(complete(s.sam, start.flowId, releaseFor(page.location, start.lb)))).toEqual({
      status: "failed",
      code: "flow_expired",
    });
    expect(await connectionRow(s, s.samId, server.id)).toBeUndefined();
    const failed = await failedAudits();
    expect(failed.length).toBe(failedBefore + 1);
    expect(failed.at(-1)?.metadata).toEqual({ serverId: server.id, code: "session_mismatch" });
  });

  it("another session of the same user, another member or organization gets 404 and does not consume it", async () => {
    const start = await signedIn(s.sam, connect());
    const other = await secondSession("sam@example.test", "another-long-password");
    for (const client of [other, s.alex, s.eve])
      expect((await complete(client, start.flowId, start.release)).status).toBe(404);
    expect(await ok(complete(s.sam, start.flowId, start.release))).toMatchObject({
      status: "connected",
      serverId: server.id,
    });
  });

  it("a release before the callback is refused and ends the sign-in", async () => {
    const start = await startInstalled(s.victor, connect());
    const failedBefore = (await failedAudits()).length;
    expect(await ok(complete(s.victor, start.flowId, randomBytes(32).toString("base64url")))).toEqual({
      status: "failed",
      code: "session_mismatch",
    });
    expect(await redis().get(installedKey(start.flowId))).toBeNull();
    expect((await failedAudits()).length).toBe(failedBefore + 1);
    // The browser that finishes later finds nothing to park.
    const page = await browserCallback(await authorize(s, start.authorizeUrl));
    expect(page.status).toBe(200);
    expect(page.text).toContain(EXPIRED);
  });

  it("an expired sign-in renders the expired page without redirecting, and completion answers flow_expired", async () => {
    const start = await startInstalled(s.victor, connect());
    const location = await authorize(s, start.authorizeUrl);
    await redis().del(installedKey(start.flowId));
    const page = await browserCallback(location);
    expect(page.status).toBe(200);
    expect(page.location).toBe("");
    expect(page.text).toContain(EXPIRED);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const release = randomBytes(32).toString("base64url");
    expect(await ok(complete(s.victor, start.flowId, release))).toEqual({
      status: "failed",
      code: "flow_expired",
    });
    expect(await ok(complete(s.victor, randomUUID(), release))).toEqual({
      status: "failed",
      code: "flow_expired",
    });
  });

  it("a denied consent and an issuer mismatch reach the loopback and fail with their codes, audited once", async () => {
    for (const [scenario, code] of [
      [{ deny: true }, "access_denied"],
      [{ wrong_iss: true }, "issuer_mismatch"],
    ] as const) {
      const before = (await failedAudits()).length;
      s.fake.setScenario(scenario);
      const start = await signedIn(s.victor, connect());
      expect(await ok(complete(s.victor, start.flowId, start.release))).toEqual({ status: "failed", code });
      const failed = await failedAudits();
      expect(failed.length).toBe(before + 1);
      expect(failed.at(-1)?.metadata).toEqual({ serverId: server.id, code });
      expect(await ok(complete(s.victor, start.flowId, start.release))).toEqual({
        status: "failed",
        code: "flow_expired",
      });
    }
  });

  it("a new account and a reconnect from the installed client complete the same way", async () => {
    const accounts = await registerConnector(s);
    const start = await signedIn(s.alex, `/api/v1/connectors/${accounts.id}/accounts`, { label: "Work" });
    const created = await ok(complete(s.alex, start.flowId, start.release));
    expect(created).toMatchObject({ status: "connected", serverId: accounts.id });
    const rows = (
      await s.su.query(
        "select id, label from app.connector_accounts where server_id = $1 and custody = 'member' and owner_user_id = $2",
        [accounts.id, s.alexId],
      )
    ).rows;
    expect(rows).toEqual([{ id: created.accountId, label: "Work" }]);

    const again = await signedIn(
      s.alex,
      `/api/v1/connectors/${accounts.id}/accounts/${created.accountId}/reconnect`,
    );
    expect(await ok(complete(s.alex, again.flowId, again.release))).toMatchObject({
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
