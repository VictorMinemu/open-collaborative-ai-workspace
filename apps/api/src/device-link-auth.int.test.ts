import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { eventually, FakeDevice } from "./testing-device";
import { connectWithProject, pairDevice, pairLegacyDevice, startSession } from "./testing-workzone";

/** The Device Link requires short-lived access for a current signed pairing. */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

interface Ctx {
  stack: TestStack;
  su: pg.Client;
  admin: TestClient;
  logs: string[];
}

async function start(env: Record<string, string> = {}): Promise<Ctx> {
  const logs: string[] = [];
  const stack = await startTestStack({
    env: { LOG_LEVEL: "warn", ...env },
    logStream: { write: (line: string) => void logs.push(line) },
  });
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  return { stack, su, admin, logs };
}

async function stop(ctx: Ctx | undefined) {
  await ctx?.su.end();
  await ctx?.stack.stop();
}

describe("the shared device fixture", () => {
  it("runs a signed session and stops opening the link after revocation", async () => {
    const ctx = await start({ OCW_ACCEPT_LEGACY_DEVICE_TOKEN: "false" });
    let current: FakeDevice | undefined;
    let handle = "";
    try {
      const { deviceId, token } = await pairDevice(ctx.stack, ctx.admin, "Test Mac");
      handle = token;
      const access = await FakeDevice.exchange(ctx.stack.baseUrl, handle);
      const claims = await ctx.stack.built.core.identity.verifyDeviceAccessToken(access);
      expect(
        claims?.deviceId === deviceId && "keyId" in claims && claims.generation === 1 && !!claims.keyId,
      ).toBe(true);
      const { device, projectId } = await connectWithProject(ctx.stack, ctx.admin, handle, {
        localId: "lp_fixture",
        name: "Shared fixture",
      });
      current = device;
      const id = await startSession(ctx.admin, device, projectId);
      expect((await ctx.admin.request("GET", `/api/v1/work-sessions/${id}`)).status).toBe(200);
      expect((await ctx.admin.request("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);
      await eventually(async () => device.closed);
      await expect(openLink(ctx, access)).rejects.toThrow("HTTP 401");
      await expect(FakeDevice.exchange(ctx.stack.baseUrl, handle)).rejects.toThrow("HTTP 401");
      expect(ctx.logs.some((line) => line.includes(handle) || line.includes(access))).toBe(false);
    } finally {
      await current?.close().catch(() => {});
      await stop(ctx);
    }
    await expect(FakeDevice.exchange(ctx.stack.baseUrl, handle)).rejects.toThrow(
      "Test device is unavailable",
    );
  });
});

/** Recreate an unbound device from a previous installation for compatibility decisions. */
async function enroll(ctx: Ctx, name = "Test Mac") {
  const { deviceId, token } = await pairLegacyDevice(ctx.stack, ctx.admin, name);
  return { deviceId, deviceToken: token };
}

/** POST /api/v1/devices/token with `credential` as Bearer. */
async function exchange(ctx: Ctx, credential: string) {
  const res = await fetch(`${ctx.stack.baseUrl}/api/v1/devices/token`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}` },
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, token: body.token as string | undefined };
}

/** Open `/runtime/ws` with `credential`; resolves with the open socket, rejects with `HTTP <status>`. */
function openLink(ctx: Ctx, credential: string): Promise<WebSocket> {
  const ws = new WebSocket(`${ctx.stack.baseUrl.replace(/^http/, "ws")}/runtime/ws`, {
    headers: { authorization: `Bearer ${credential}` },
  });
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once("error", reject);
  });
}

async function legacyAuditRows(ctx: Ctx, deviceId: string) {
  const res = await ctx.su.query(
    "select actor_kind, actor_id, device_id, result from app.audit_events where action = 'device.legacy_token_used' and device_id = $1",
    [deviceId],
  );
  return res.rows as Array<{ actor_kind: string; actor_id: string; device_id: string; result: string }>;
}

describe("Device Link with a current signed pairing", () => {
  let ctx: Ctx;
  beforeAll(async () => {
    ctx = await start();
  }, 180_000);
  afterAll(() => stop(ctx));

  it("opens with a device JWT and writes no legacy audit row", async () => {
    const { deviceId, token } = await pairDevice(ctx.stack, ctx.admin, "JWT Mac");
    const device = await FakeDevice.connect(ctx.stack.baseUrl, token);
    try {
      expect(device.closed).toBe(false);
    } finally {
      await device.close();
    }
    expect(await legacyAuditRows(ctx, deviceId)).toEqual([]);
  });

  it("refuses a raw device token without recording a successful connection", async () => {
    const { deviceId, deviceToken } = await enroll(ctx, "Legacy Mac");
    await expect(openLink(ctx, deviceToken)).rejects.toThrow("HTTP 401");
    expect((await exchange(ctx, deviceToken)).status).toBe(401);
    expect(await legacyAuditRows(ctx, deviceId)).toEqual([]);
    expect(ctx.logs.some((line) => line.includes(deviceToken))).toBe(false);
  });

  it("a user access JWT never opens the Device Link, and a device JWT is not a user token", async () => {
    await expect(openLink(ctx, await ctx.admin.token())).rejects.toThrow("HTTP 401");
    const { token } = await pairDevice(ctx.stack, ctx.admin, "Audience Mac");
    const jwt = await FakeDevice.exchange(ctx.stack.baseUrl, token);
    const me = await ctx.admin.request("GET", "/api/v1/me", undefined, {
      headers: { authorization: `Bearer ${jwt}` },
      noCookies: true,
    });
    expect(me.status).toBe(401);
  });

  it("a revoked device can neither obtain a device JWT nor connect with one minted before", async () => {
    const { deviceId, token } = await pairDevice(ctx.stack, ctx.admin, "Revoked Mac");
    const before = await FakeDevice.exchange(ctx.stack.baseUrl, token);
    expect((await ctx.admin.request("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);

    await expect(FakeDevice.exchange(ctx.stack.baseUrl, token).then(() => undefined)).rejects.toThrow(
      "HTTP 401",
    );
    await expect(openLink(ctx, before)).rejects.toThrow("HTTP 401");
  });
});

describe("Device Link auth with OCW_ACCEPT_LEGACY_DEVICE_TOKEN=false", () => {
  let ctx: Ctx;
  beforeAll(async () => {
    ctx = await start({ OCW_ACCEPT_LEGACY_DEVICE_TOKEN: "false" });
  }, 180_000);
  afterAll(() => stop(ctx));

  it("requires a current pairing for an existing pre-upgrade session", async () => {
    const { deviceId } = await enroll(ctx, "Upgrade fixture");
    const row = await ctx.su.query("select organization_id from app.devices where id = $1", [deviceId]);
    const subject = { deviceId, organizationId: row.rows[0].organization_id };
    const identity = ctx.stack.built.core.identity;
    const previous = await identity.signUnboundDeviceAccessToken(subject);
    expect(await identity.verifyDeviceAccessToken(previous.token)).toEqual(subject);
    await expect(openLink(ctx, previous.token)).rejects.toThrow("HTTP 401");
    expect(await legacyAuditRows(ctx, deviceId)).toEqual([]);
  });

  it("blocks transitional exchange and socket admission while signed devices stay available", async () => {
    const { deviceId, deviceToken } = await enroll(ctx);
    const outcome = await exchange(ctx, deviceToken);
    expect(outcome.status).toBe(401);
    expect(outcome.token === undefined).toBe(true);
    await expect(openLink(ctx, deviceToken)).rejects.toThrow("HTTP 401");
    expect(await legacyAuditRows(ctx, deviceId)).toEqual([]);
    const paired = await pairDevice(ctx.stack, ctx.admin, "Paired test device");
    const current = await FakeDevice.connect(ctx.stack.baseUrl, paired.token);
    try {
      expect(current.closed).toBe(false);
    } finally {
      await current.close();
    }
  });
});
