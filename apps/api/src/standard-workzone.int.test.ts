import { randomUUID } from "node:crypto";
import { DEFAULT_WORK_ZONE_USER_PREFERENCES, WS_AUTH_PROTOCOL_PREFIX, WS_PROTOCOL } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "./testing";
import { eventually, type FakeDevice, sleep } from "./testing-device";
import {
  CLAUDE_CATALOG,
  connectWithProject,
  grantWorkHost,
  invite,
  pairDevice,
  startSession,
} from "./testing-workzone";

/**
 * Phase 07.22 (D-02, Pitfall 2; ADR-0058, ADR-0024): Work Zone is on for the standard role. On real PostgreSQL and
 * Redis: a standard member on a device shared with the organization lists devices and projects, starts a session,
 * prompts, interrupts, changes its settings and follows it live; pairing a machine stays developer and up; demoting a
 * developer to standard no longer revokes anything; a `work_zone` module deny on the member's unit is the only off
 * switch and drops the live stream; another organization's standard member never reaches the session (404).
 *
 * Cast: Víctor (admin, owns the shared device), Sia (standard, department Support), Dex (developer, demoted in a case),
 * Bo (standard, moved to organization B).
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sia: TestClient;
let siaId: string;
let dex: TestClient;
let dexId: string;
let bo: TestClient;
let orgId: string;
let supportId: string;
let device: FakeDevice;
let deviceId: string;
let projectId: string;
const sockets: WebSocket[] = [];

type Json = Record<string, unknown>;
type Frame = Json & { op: string; topic?: string; type?: string };

const errorOf = (res: { body: Json | null }) =>
  (res.body?.error ?? {}) as { code?: string; details?: Record<string, unknown> };

/** A live socket for `client`; every frame it receives is kept in `frames`. */
async function live(client: TestClient) {
  const ws = new WebSocket(
    `${stack.baseUrl.replace(/^http/, "ws")}/ws`,
    [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${await client.token()}`],
    { headers: { origin: WEB_ORIGIN } },
  );
  sockets.push(ws);
  const frames: Frame[] = [];
  ws.on("message", (d) => frames.push(JSON.parse(d.toString()) as Frame));
  await new Promise((r) => ws.once("open", r));
  /** The gateway's first answer for `topic` after this request (earlier answers on the socket are ignored). */
  const subscribe = async (topic: string) => {
    const from = frames.length;
    ws.send(JSON.stringify({ op: "sub", topic }));
    return eventually(async () =>
      frames.slice(from).find((f) => f.topic === topic && (f.op === "subscribed" || f.op === "err")),
    );
  };
  return { ws, frames, subscribe };
}

/** Work Zone on or off for the department Support through module access (ADR-0024), the per-unit switch (D-02). */
async function workZoneForSupport(enabled: boolean) {
  const res = await admin.request("PUT", "/api/v1/module-access", {
    module: "work_zone",
    scopeUnitId: supportId,
    subject: { kind: "everyone" },
    enabled,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  orgId = (setup.body!.organization as { id: string }).id;
  ({ client: sia, userId: siaId } = await invite(stack, admin, "sia@example.test", "Sia", "standard"));
  ({ client: dex, userId: dexId } = await invite(stack, admin, "dex@example.test", "Dex", "developer"));
  ({ client: bo } = await invite(stack, admin, "bo@example.test", "Bo", "standard"));

  const support = await admin.request("POST", "/api/v1/units", {
    kind: "department",
    name: "Support",
    parentId: null,
  });
  expect(support.status, JSON.stringify(support.body)).toBe(200);
  supportId = support.body!.id as string;
  const joined = await admin.request("POST", `/api/v1/units/${supportId}/members`, { userId: siaId });
  expect(joined.status, JSON.stringify(joined.body)).toBe(200);

  // Víctor's machine, shared with the organization, with one repository and a runtime catalog.
  const paired = await pairDevice(stack, admin, "Víctor's MacBook");
  deviceId = paired.deviceId;
  ({ device, projectId } = await connectWithProject(stack, admin, paired.token, {
    localId: "lp_demo",
    name: "ocw",
  }));
  device.capabilities([CLAUDE_CATALOG], false);
  await eventually(async () => {
    const r = await su.query("select runtime_catalog from app.devices where id = $1", [deviceId]);
    return (r.rows[0]?.runtime_catalog as unknown[] | null)?.length === 1;
  });
  const shared = await admin.request("PATCH", `/api/v1/devices/${deviceId}`, { shared: true });
  expect(shared.status, JSON.stringify(shared.body)).toBe(200);
  // Sharing lets members use the device. The owner also authorizes launches on this repository.
  await grantWorkHost(stack, admin, { deviceId, projectId, runtime: "claude-code", maxMode: "default" });
}, 180_000);

afterAll(async () => {
  for (const ws of sockets) ws.close();
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

describe("a standard member has Work Zone by default (D-02)", () => {
  let sessionId: string;

  it("holds the Work Zone grains but not device.pair, and lists devices and projects", async () => {
    const held = (await sia.request("GET", "/api/v1/me/permissions")).body!.permissions as string[];
    expect(held).toEqual(
      expect.arrayContaining([
        "device.read",
        "work_session.read",
        "work_session.create",
        "work_session.prompt",
        "work_session.interrupt",
        "work_session.configure",
      ]),
    );
    expect(held).not.toContain("device.pair");

    const devices = await sia.request("GET", "/api/v1/devices");
    expect(devices.status, JSON.stringify(devices.body)).toBe(200);
    const list = devices.body!.devices as Array<{ id: string; viewerCan?: string[] }>;
    expect(list.map((d) => d.id)).toEqual([deviceId]);
    // A grantee of the shared device: use, never update, revoke or maintain (owner's relations).
    expect(list[0]!.viewerCan).toEqual(["device.use"]);

    const projects = await sia.request("GET", "/api/v1/projects");
    expect(projects.status, JSON.stringify(projects.body)).toBe(200);
    expect((projects.body!.projects as Array<{ id: string }>).map((p) => p.id)).toEqual([projectId]);

    const index = await sia.request("GET", "/api/v1/work-projects");
    expect(index.status, JSON.stringify(index.body)).toBe(200);
  });

  it("starts a session, follows it live, prompts, interrupts and changes its settings", async () => {
    sessionId = await startSession(sia, device, projectId, { title: "Standard session" });
    const s = await live(sia);
    expect(await s.subscribe(`ws:${sessionId}`)).toMatchObject({ op: "subscribed" });

    const prompt = await sia.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, { body: "go" });
    expect(prompt.status, JSON.stringify(prompt.body)).toBe(200);
    const cmd = await device.command("prompt", sessionId);
    device.ack(cmd.id);
    device.event(sessionId, { type: "prompt.started", promptId: cmd.payload.promptId });
    device.event(sessionId, { type: "assistant.message", messageId: "m-1", text: "working on it" });
    await eventually(async () => s.frames.find((f) => f.op === "ev" && f.topic === `ws:${sessionId}`));

    const interrupt = await sia.request("POST", `/api/v1/work-sessions/${sessionId}/interrupt`);
    expect(interrupt.status, JSON.stringify(interrupt.body)).toBe(200);
    const stop = await device.command("interrupt", sessionId);
    device.ack(stop.id);
    device.event(sessionId, {
      type: "prompt.completed",
      promptId: cmd.payload.promptId,
      usage: { inputTokens: 0, outputTokens: 0 },
      interrupted: true,
    });
    device.event(sessionId, { type: "session.state", status: "idle" });
    await eventually(async () => {
      const d = await sia.request("GET", `/api/v1/work-sessions/${sessionId}`);
      return (d.body?.session as { status?: string } | undefined)?.status === "idle";
    });

    const settings = await sia.request("PATCH", `/api/v1/work-sessions/${sessionId}/settings`, {
      model: "sonnet",
    });
    expect(settings.status, JSON.stringify(settings.body)).toBe(200);
    const configure = await device.command("session.configure", sessionId);
    expect(configure.payload).toMatchObject({ settings: { model: "sonnet" }, reason: "user" });
    device.ack(configure.id);
    const audit = await su.query(
      "select user_id from app.audit_events where action = 'work_session.settings_changed' and session_id = $1",
      [sessionId],
    );
    expect(audit.rows.map((r) => r.user_id)).toEqual([siaId]);

    const prefs = await sia.request("GET", "/api/v1/me/work-zone-preferences");
    expect(prefs.status, JSON.stringify(prefs.body)).toBe(200);
    expect(prefs.body).toEqual(DEFAULT_WORK_ZONE_USER_PREFERENCES);
  });

  it("cannot pair a machine: device.pair stays developer and up (D-02 locked default)", async () => {
    const enroll = await sia.request("POST", "/api/v1/devices/enrollments");
    expect(enroll.status, JSON.stringify(enroll.body)).toBe(403);
    expect(errorOf(enroll).details).toMatchObject({ permission: "device.pair", layer: "role" });
    // A developer still pairs.
    expect((await dex.request("POST", "/api/v1/devices/enrollments")).status).toBe(200);
  });

  it("a developer demoted to standard keeps following their session and keeps device.use (Pitfall 2)", async () => {
    const id = await startSession(dex, device, projectId, { title: "Dex's session" });
    const s = await live(dex);
    expect(await s.subscribe(`ws:${id}`)).toMatchObject({ op: "subscribed" });
    const demoted = await admin.request("PATCH", `/api/v1/members/${dexId}/role`, { role: "standard" });
    expect(demoted.status, JSON.stringify(demoted.body)).toBe(200);
    try {
      // The live re-decision runs and keeps the stream: no revocation, and new events still arrive.
      await sleep(1500);
      expect(s.frames.filter((f) => f.op === "revoked")).toEqual([]);
      const before = s.frames.length;
      device.event(id, { type: "assistant.message", messageId: "d-1", text: "still here" });
      await eventually(async () =>
        s.frames.slice(before).find((f) => f.op === "ev" && f.topic === `ws:${id}`),
      );
      expect((await dex.request("GET", `/api/v1/work-sessions/${id}`)).status).toBe(200);
      const devices = (await dex.request("GET", "/api/v1/devices")).body!.devices as Array<{
        id: string;
        viewerCan?: string[];
      }>;
      expect(devices.find((d) => d.id === deviceId)?.viewerCan).toEqual(["device.use"]);
      const held = (await dex.request("GET", "/api/v1/me/permissions")).body!.permissions as string[];
      expect(held).toContain("work_session.create");
      expect(held).not.toContain("device.pair");
    } finally {
      const back = await admin.request("PATCH", `/api/v1/members/${dexId}/role`, { role: "developer" });
      expect(back.status, JSON.stringify(back.body)).toBe(200);
    }
  });

  it("a work_zone module deny on Sia's unit refuses every Work Zone route and drops her live stream", async () => {
    const s = await live(sia);
    const topic = `ws:${sessionId}`;
    expect(await s.subscribe(topic)).toMatchObject({ op: "subscribed" });
    await workZoneForSupport(false);
    try {
      const revoked = await eventually(
        async () => s.frames.find((f) => f.op === "revoked" && f.topic === topic),
        1000,
      );
      expect(revoked).toMatchObject({ reason: "forbidden" });

      const create = await sia.request("POST", "/api/v1/work-sessions", { projectId });
      expect(create.status).toBe(403);
      expect(errorOf(create).details).toMatchObject({
        permission: "work_session.create",
        layer: "unit",
        reason: "denied_by_rule",
        unitId: supportId,
      });
      for (const [method, path, body] of [
        ["GET", "/api/v1/work-sessions", undefined],
        ["GET", "/api/v1/work-projects", undefined],
        ["GET", "/api/v1/me/work-zone-preferences", undefined],
        ["PUT", "/api/v1/me/work-zone-preferences", { defaultPermissionMode: "auto" }],
      ] as const) {
        const res = await sia.request(method, path, body);
        expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(403);
      }
      // Her own session: no longer readable (404), and every action is refused on its grain by the unit's rows.
      const read = await sia.request("GET", `/api/v1/work-sessions/${sessionId}`);
      expect(read.status, JSON.stringify(read.body)).toBe(404);
      for (const [path, body, permission] of [
        [`/api/v1/work-sessions/${sessionId}/prompts`, { body: "again" }, "work_session.prompt"],
        [`/api/v1/work-sessions/${sessionId}/interrupt`, undefined, "work_session.interrupt"],
        [`/api/v1/work-sessions/${sessionId}/settings`, { model: "opus" }, "work_session.configure"],
      ] as const) {
        const res = await sia.request(path.endsWith("/settings") ? "PATCH" : "POST", path, body);
        expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(403);
        expect(errorOf(res).details).toMatchObject({
          permission,
          layer: "unit",
          reason: "denied_by_rule",
          unitId: supportId,
        });
      }
      // Nothing reached the device: the only commands are the ones queued before the switch.
      const queued = await su.query(
        "select kind from app.device_commands where work_session_id = $1 and kind in ('prompt', 'interrupt', 'session.configure')",
        [sessionId],
      );
      expect(queued.rows.map((r) => r.kind).sort()).toEqual(["interrupt", "prompt", "session.configure"]);
      expect(await s.subscribe(topic)).toMatchObject({ op: "err", code: "forbidden" });
      const held = (await sia.request("GET", "/api/v1/me/permissions")).body!.permissions as string[];
      expect(held.filter((p) => p.startsWith("work_session."))).toEqual([]);
      // Device hygiene is not part of the module (ADR-0024): listing devices stays.
      expect((await sia.request("GET", "/api/v1/devices")).status).toBe(200);
      // The switch is per unit: Dex, outside Support, keeps Work Zone.
      expect((await dex.request("GET", "/api/v1/work-sessions")).status).toBe(200);
    } finally {
      await workZoneForSupport(true);
    }
    expect((await sia.request("GET", `/api/v1/work-sessions/${sessionId}`)).status).toBe(200);
    expect(await (await live(sia)).subscribe(topic)).toMatchObject({ op: "subscribed" });
  });

  it("another organization's standard member gets 404 on the session, never its contents", async () => {
    const boId = (await su.query("select id from auth.user where email = 'bo@example.test'")).rows[0]
      .id as string;
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      orgB,
      `o-${orgB}`,
    ]);
    await su.query("delete from auth.member where user_id = $1", [boId]);
    await su.query("delete from app.org_members where user_id = $1", [boId]);
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'member')", [
      orgB,
      boId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Bo', 'standard')",
      [orgB, boId],
    );
    await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, boId]);
    // Bo now has Work Zone in his own organization (the standard role holds it)…
    const own = await bo.request("GET", "/api/v1/work-sessions");
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(JSON.stringify(own.body)).not.toContain(sessionId);
    // …and organization A's session does not exist for him.
    for (const [method, path, body] of [
      ["GET", `/api/v1/work-sessions/${sessionId}`, undefined],
      ["POST", `/api/v1/work-sessions/${sessionId}/prompts`, { body: "hi" }],
      ["POST", `/api/v1/work-sessions/${sessionId}/interrupt`, undefined],
      ["PATCH", `/api/v1/work-sessions/${sessionId}/settings`, { model: "opus" }],
    ] as const) {
      const res = await bo.request(method, path, body);
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain("Standard session");
    }
    const devices = (await bo.request("GET", "/api/v1/devices")).body!.devices as Array<{ id: string }>;
    expect(devices.map((d) => d.id)).not.toContain(deviceId);
    expect(
      (await su.query("select 1 from app.work_sessions where organization_id = $1", [orgB])).rowCount,
    ).toBe(0);
    expect(orgId).not.toBe(orgB);
  });
});
