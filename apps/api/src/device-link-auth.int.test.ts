import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LegacyDeviceEnrollment, StartPairingResponse } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Daemon, FakeRuntime } from "../../local-runtime/src/index";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { eventually, FakeDevice } from "./testing-device";
import { pairSignedDevice } from "./testing-device-grant";
import {
  connectWithProject,
  pairDevice,
  pairLegacyDevice,
  startSession,
  workPromptIntent,
} from "./testing-workzone";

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

  it("admits an unbound device through the token exchange only, audited (transition mode)", async () => {
    const { deviceId, deviceToken } = await enroll(ctx, "Legacy Mac");
    // The raw token never opens the socket; only its exchanged, unbound device JWT does.
    await expect(openLink(ctx, deviceToken)).rejects.toThrow("HTTP 401");
    const outcome = await exchange(ctx, deviceToken);
    expect(outcome.status).toBe(200);
    const claims = await ctx.stack.built.core.identity.verifyDeviceAccessToken(outcome.token!);
    expect(claims && !("keyId" in claims) && claims.deviceId === deviceId).toBe(true);
    const device = await FakeDevice.connect(ctx.stack.baseUrl, deviceToken, undefined, {
      controlTargets: false,
    });
    try {
      expect(device.closed).toBe(false);
      expect(device.frames.some((f) => f.type === "socket.challenge")).toBe(false);
    } finally {
      await device.close();
    }
    const rows = await legacyAuditRows(ctx, deviceId);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(
      rows.every((r) => r.actor_kind === "device" && r.actor_id === deviceId && r.result === "success"),
    ).toBe(true);
    expect(ctx.logs.some((line) => line.includes(deviceToken) || line.includes(outcome.token!))).toBe(false);
    expect(ctx.logs.some((line) => line.includes("legacy device token"))).toBe(true);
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

/** Start a v0.6.8-style device-code pairing (JSON, no key) and approve it as the admin. */
async function legacyPairing(ctx: Ctx, name: string) {
  const res = await fetch(`${ctx.stack.baseUrl}/api/v1/devices/pairings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, platform: "linux", runtimeVersion: "0.6.8" }),
  });
  expect(res.status).toBe(200);
  const start = StartPairingResponse.parse(await res.json());
  const poll = async () => {
    const r = await fetch(`${ctx.stack.baseUrl}/api/v1/devices/pairings/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: start.deviceCode }),
    });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const pending = await poll();
  expect(pending).toMatchObject({ status: 400, body: { error: { code: "authorization_pending" } } });
  const approved = await ctx.admin.request("POST", "/api/v1/devices/pairings/approve", {
    userCode: start.userCode,
    name,
  });
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  // RFC 8628 interval: the next poll must wait for it.
  await new Promise((r) => setTimeout(r, 5_100));
  return poll;
}

describe("transition mode (OCW_ACCEPT_LEGACY_DEVICE_TOKEN absent = true)", () => {
  let ctx: Ctx;
  beforeAll(async () => {
    ctx = await start();
  }, 180_000);
  afterAll(() => stop(ctx));

  it("runs an owner session on a legacy device exactly like 0.6.8", async () => {
    const { deviceToken } = await enroll(ctx, "Legacy server");
    const { device, projectId } = await connectWithProject(
      ctx.stack,
      ctx.admin,
      deviceToken,
      { localId: "lp_legacy", name: "Legacy repo" },
      { controlTargets: false, host: "service" },
    );
    try {
      const id = await startSession(ctx.admin, device, projectId);
      const intent = await workPromptIntent(ctx.admin, id, { body: "Hello from 0.7" });
      const sent = await intent.send();
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const promptId = sent.body!.id as string;
      const command = await device.command("prompt", id);
      expect(command.payload.promptId).toBe(promptId);
      device.ack(command.id);
      device.event(id, { type: "prompt.started", promptId });
      // Approvals stay signed-only: work_approvals binds a device generation > 0 (ADR-0104 limits).
      device.emitApproval(id, { approvalId: randomUUID(), tool: "Bash", paths: [] });
      device.event(id, { type: "assistant.message", messageId: randomUUID(), text: "Done" });
      device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
      await eventually(async () => {
        const d = await ctx.admin.request("GET", `/api/v1/work-sessions/${id}`);
        return (d.body?.prompts as Array<{ status: string }> | undefined)?.[0]?.status === "completed";
      });
    } finally {
      await device.close();
    }
  });

  it("connects a real 0.7 daemon that still holds its v0.6.8 token, as a service", async () => {
    const { deviceId, deviceToken } = await enroll(ctx, "Legacy 0.7 server");
    const home = mkdtempSync(join(tmpdir(), "ocw-legacy-"));
    chmodSync(home, 0o700);
    writeFileSync(join(home, "device-token"), `${deviceToken}\n`, { mode: 0o600 });
    const lines: string[] = [];
    const log = (level: string) => (msg: string, meta?: unknown) =>
      void lines.push(`${level} ${msg} ${meta ? JSON.stringify(meta) : ""}`);
    const daemon = await Daemon.create({
      home,
      env: { CODEX_HOME: join(home, "codex"), OCW_RUNTIME_HOST: "service" },
      config: { serverUrl: ctx.stack.baseUrl, deviceId },
      controlSocket: false,
      runtimes: [new FakeRuntime("claude-code")],
      logger: { info: log("info"), warn: log("warn"), debug: log("debug"), error: log("error") },
      link: { backoffMinMs: 50, backoffMaxMs: 100 },
    });
    try {
      await daemon.start();
      await eventually(async () => (daemon.isConnected ? true : undefined), 15_000).catch(() => {
        throw new Error(`never connected:\n${lines.join("\n")}\n${ctx.logs.slice(-20).join("")}`);
      });
      await new Promise((r) => setTimeout(r, 2000));
      expect(daemon.isConnected, lines.join("\n")).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("runs the Work Zone end to end on a real 0.7 daemon with a v0.6.8 token, across a restart", async () => {
    const { deviceId, deviceToken } = await enroll(ctx, "Legacy Work Zone server");
    const home = mkdtempSync(join(tmpdir(), "ocw-legacy-wz-"));
    chmodSync(home, 0o700);
    writeFileSync(join(home, "device-token"), `${deviceToken}\n`, { mode: 0o600 });
    const lines: string[] = [];
    const log = (level: string) => (msg: string, meta?: unknown) =>
      void lines.push(`${level} ${msg} ${meta ? JSON.stringify(meta) : ""}`);
    const make = () =>
      Daemon.create({
        home,
        env: { CODEX_HOME: join(home, "codex"), OCW_RUNTIME_HOST: "service" },
        config: { serverUrl: ctx.stack.baseUrl, deviceId },
        controlSocket: false,
        runtimes: [new FakeRuntime("claude-code", 20)],
        logger: { info: log("info"), warn: log("warn"), debug: log("debug"), error: log("error") },
        link: { backoffMinMs: 50, backoffMaxMs: 100 },
      });
    const dump = () => `${lines.join("\n")}\n--- api ---\n${ctx.logs.slice(-30).join("")}`;
    const session = async (id: string) =>
      (await ctx.admin.request("GET", `/api/v1/work-sessions/${id}`)).body as {
        session: { status: string; deviceOnline: boolean };
        prompts: Array<{ id: string; status: string }>;
      };
    const prompt = async (id: string, body: string) => {
      const sent = await (await workPromptIntent(ctx.admin, id, { body })).send();
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const promptId = sent.body!.id as string;
      await eventually(async () =>
        (await session(id)).prompts.find((p) => p.id === promptId)?.status === "completed" ? true : undefined,
      ).catch(async () => {
        throw new Error(`prompt never completed ${JSON.stringify(await session(id))}\n${dump()}`);
      });
    };
    let daemon = await make();
    try {
      const tree = join(home, "repo");
      mkdirSync(tree);
      const local = await daemon.registry.add(tree);
      mkdirSync(join(home, "second"));
      const second = await daemon.registry.add(join(home, "second"));
      await daemon.start();
      const projectId = await eventually(async () => {
        const res = await ctx.admin.request("GET", "/api/v1/projects");
        const projects = res.body?.projects as Array<{ id: string; name: string; deviceOnline?: boolean }>;
        return projects.find((p) => p.name === local.name)?.id;
      }).catch(() => {
        throw new Error(`project never synced\n${dump()}`);
      });
      const started = await ctx.admin.request("POST", "/api/v1/work-sessions", {
        projectId,
        permissionMode: "acceptEdits",
      });
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      const id = started.body!.id as string;
      await eventually(async () => ((await session(id)).session.status === "idle" ? true : undefined)).catch(
        async () => {
          throw new Error(`session never idle ${JSON.stringify(await session(id))}\n${dump()}`);
        },
      );
      expect((await session(id)).session.deviceOnline).toBe(true);
      await prompt(id, "First turn");

      // The service restarts (self-update, reboot): the same session comes back and takes a prompt.
      await daemon.stop();
      await eventually(
        async () => ((await session(id)).session.deviceOnline === false ? true : undefined),
        20_000,
      ).catch(async () => {
        throw new Error(`device never offline ${JSON.stringify((await session(id)).session)}\n${dump()}`);
      });
      daemon = await make();
      await daemon.start();
      await eventually(async () => {
        const s = (await session(id)).session;
        return s.deviceOnline && s.status !== "host_offline" && s.status !== "provisioning"
          ? true
          : undefined;
      }).catch(async () => {
        throw new Error(`session stayed parked ${JSON.stringify((await session(id)).session)}\n${dump()}`);
      });
      await prompt(id, "Second turn after restart");

      // A new session after the restart, in the default mode: the owner answers its approval.
      const secondId = await eventually(async () => {
        const res = await ctx.admin.request("GET", "/api/v1/projects");
        const projects = (res.body?.projects ?? []) as Array<{ id: string; name: string }>;
        return projects.find((p) => p.name === second.name)?.id;
      });
      const again = await ctx.admin.request("POST", "/api/v1/work-sessions", { projectId: secondId });
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      const fresh = again.body!.id as string;
      await eventually(async () =>
        (await session(fresh)).session.status === "idle" ? true : undefined,
      ).catch(async () => {
        const rows = await ctx.su.query(
          "select kind, status, created_at from app.device_commands where work_session_id = $1 order by created_at",
          [fresh],
        );
        throw new Error(
          `fresh session never idle ${JSON.stringify((await session(fresh)).session)}\n${JSON.stringify(rows.rows)}\n${dump()}`,
        );
      });
      const sent = await (await workPromptIntent(ctx.admin, fresh, { body: "Write a file" })).send();
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const approvalId = await eventually(async () => {
        const detail = await session(fresh);
        const pending = (
          detail as unknown as { approvals: Array<{ id: string; status: string }> }
        ).approvals.find((a) => a.status === "pending");
        return pending?.id;
      }).catch(async () => {
        throw new Error(`approval never shown ${JSON.stringify(await session(fresh))}\n${dump()}`);
      });
      expect((await session(fresh)).session.status).toBe("waiting_approval");
      const decided = await ctx.admin.request(
        "POST",
        `/api/v1/work-sessions/${fresh}/approvals/${approvalId}`,
        { decision: "session" },
      );
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      // ADR-0108: generation 0 cannot retire a cached grant, so "for this session" answers this call only.
      const stored = await ctx.su.query(
        `select a.decision, a.device_generation, (select count(*)::int from app.work_session_allowances g
           where g.approval_id = a.id) as allowances from app.work_approvals a where a.id = $1`,
        [approvalId],
      );
      expect(stored.rows).toEqual([{ decision: "once", device_generation: 0, allowances: 0 }]);
      await eventually(async () =>
        (await session(fresh)).prompts.find((p) => p.id === sent.body!.id)?.status === "completed"
          ? true
          : undefined,
      ).catch(async () => {
        throw new Error(`approved turn never completed ${JSON.stringify(await session(fresh))}\n${dump()}`);
      });
    } finally {
      await daemon.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps a legacy device online when a session holds a v0.6.8 session approval", async () => {
    const { deviceId, deviceToken } = await enroll(ctx, "Legacy approvals server");
    const first = await connectWithProject(
      ctx.stack,
      ctx.admin,
      deviceToken,
      { localId: "lp_legacy_approvals", name: "Legacy approvals repo" },
      { controlTargets: false, host: "service" },
    );
    const id = await startSession(ctx.admin, first.device, first.projectId);
    await first.device.close();
    // A v0.6.8 "Allow for this session" decision: no attempt, no generation.
    await ctx.su.query(
      `insert into app.work_approvals (organization_id, work_session_id, request, status, decision, decided_at)
       select organization_id, id, '{"tool":"Bash","summary":"ls","paths":[]}'::jsonb, 'approved', 'session', now()
         from app.work_sessions where id = $1`,
      [id],
    );
    const device = await FakeDevice.connect(ctx.stack.baseUrl, deviceToken, [id], {
      controlTargets: false,
      host: "service",
    });
    try {
      await new Promise((r) => setTimeout(r, 1500));
      expect(device.closed).toBe(false);
      expect(ctx.logs.some((line) => line.includes("Missing approval generation"))).toBe(false);
      const { rows } = await ctx.su.query("select status from app.devices where id = $1", [deviceId]);
      expect(rows[0]?.status).toBe("online");
    } finally {
      await device.close();
    }
  });

  it("never admits a bound device by its former token or an unbound JWT minted before the upgrade", async () => {
    const { deviceId, deviceToken } = await enroll(ctx, "Upgraded Mac");
    const before = await exchange(ctx, deviceToken);
    expect(before.status).toBe(200);
    const signer = await pairSignedDevice(ctx.stack, ctx.admin, { intent: "upgrade", deviceId });
    expect(signer.claims.deviceId).toBe(deviceId);
    expect((await exchange(ctx, deviceToken)).status).toBe(401);
    await expect(openLink(ctx, before.token!)).rejects.toThrow("HTTP 401");
    const row = await ctx.su.query("select organization_id from app.devices where id = $1", [deviceId]);
    const forged = await ctx.stack.built.core.identity.signUnboundDeviceAccessToken({
      deviceId,
      organizationId: row.rows[0].organization_id,
    });
    await expect(openLink(ctx, forged.token)).rejects.toThrow("HTTP 401");
    expect((await runtimeFile(ctx, forged.token)).status).toBe(401);
  });

  it("refuses a revoked legacy device and an unbound JWT naming another tenant", async () => {
    const { deviceId, deviceToken } = await enroll(ctx, "Revoked legacy");
    const minted = await exchange(ctx, deviceToken);
    expect(minted.status).toBe(200);
    expect((await runtimeFile(ctx, minted.token!)).status).not.toBe(401);
    const orgB = randomUUID();
    await ctx.su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      orgB,
      `o-${orgB}`,
    ]);
    const crossTenant = await ctx.stack.built.core.identity.signUnboundDeviceAccessToken({
      deviceId,
      organizationId: orgB,
    });
    await expect(openLink(ctx, crossTenant.token)).rejects.toThrow("HTTP 401");
    expect((await runtimeFile(ctx, crossTenant.token)).status).toBe(401);
    expect((await ctx.admin.request("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);
    expect((await exchange(ctx, deviceToken)).status).toBe(401);
    await expect(openLink(ctx, minted.token!)).rejects.toThrow("HTTP 401");
    expect((await runtimeFile(ctx, minted.token!)).status).toBe(401);
  });

  it("pairs a new keyless device with an approved device code, once, audited", async () => {
    const poll = await legacyPairing(ctx, "Headless server");
    const done = await poll();
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const enrolled = LegacyDeviceEnrollment.parse(done.body);
    expect((await poll()).body).toMatchObject({ error: { code: "expired_token" } });
    const rows = await ctx.su.query(
      `select d.identity_state, d.key_generation, d.name, a.metadata->>'legacy' as legacy
         from app.devices d join app.audit_events a on a.device_id = d.id and a.action = 'device.enrolled'
        where d.id = $1`,
      [enrolled.deviceId],
    );
    expect(rows.rows).toEqual([
      { identity_state: "unbound", key_generation: 0, name: "Headless server", legacy: "true" },
    ]);
    const device = await FakeDevice.connect(ctx.stack.baseUrl, enrolled.deviceToken, undefined, {
      controlTargets: false,
    });
    try {
      expect(device.closed).toBe(false);
    } finally {
      await device.close();
    }
    expect(ctx.logs.some((line) => line.includes(enrolled.deviceToken))).toBe(false);
  }, 30_000);
});

describe("legacy pairing with OCW_ACCEPT_LEGACY_DEVICE_TOKEN=false", () => {
  let ctx: Ctx;
  beforeAll(async () => {
    ctx = await start({ OCW_ACCEPT_LEGACY_DEVICE_TOKEN: "false" });
  }, 180_000);
  afterAll(() => stop(ctx));

  it("never creates a keyless device from an approved device code", async () => {
    const before = await ctx.su.query("select count(*)::int as n from app.devices");
    const poll = await legacyPairing(ctx, "Refused server");
    expect(await poll()).toMatchObject({ status: 400, body: { error: { code: "expired_token" } } });
    const after = await ctx.su.query("select count(*)::int as n from app.devices");
    expect(after.rows[0].n).toBe(before.rows[0].n);
  }, 30_000);
});

/** A runtime file route with `access` as Bearer: 401 when the device is not admitted. */
async function runtimeFile(ctx: Ctx, access: string) {
  const res = await fetch(`${ctx.stack.baseUrl}/api/v1/runtime/files/${randomUUID()}`, {
    headers: { authorization: `Bearer ${access}` },
  });
  await res.body?.cancel();
  return { status: res.status };
}
