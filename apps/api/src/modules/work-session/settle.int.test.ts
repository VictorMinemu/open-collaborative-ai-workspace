import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, WorkSession, WS_AUTH_PROTOCOL_PREFIX, WS_PROTOCOL } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "../../testing";
import { eventually, FakeDevice, sleep } from "../../testing-device";
import { grantSessionActions } from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  createTeamProject,
  invite,
  linkRepo,
  pairDevice,
  startSession,
} from "../../testing-workzone";
import { createPermissionService } from "../organization";
import { submitWorkPrompt } from "./controller";
import type { WorkSessionService } from "./service";

/**
 * Phase 07.13.1.1.2-02 (D-01, D-03, D-04, ADR-0049): people settle a session (its work is done) and move it back to
 * active through `POST /work-sessions/:id/settle` and `/unsettle`, decided with `work_session.configure` like the
 * rename. Settled is one session-level state, live for every viewer; settling never stops a turn, cancels a prompt or
 * archives; new work (a queued prompt, a queued prompt that starts) reopens the session without an audit. Real
 * PostgreSQL and Redis.
 *
 * Organization A: Víctor (admin). Pia (developer) owns "Pia's Mac" with `atlas`, linked to team project Atlas (Pia,
 * Olga). Olga (developer) reads Atlas's sessions but a deny rule takes `work_session.configure` from her. Ana
 * (developer) is in nothing. Organization B: Eve (admin).
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Res = { status: number; body: Record<string, unknown> | null };

let stack: TestStack;
let su: pg.Client;
let orgId: string;
let admin: TestClient;
let adminId: string;
let pia: TestClient;
let piaId: string;
let olga: TestClient;
let ana: TestClient;
let eve: TestClient;
let device: FakeDevice;
let projectId: string;

async function ok(res: Promise<Res>): Promise<Json> {
  const r = await res;
  if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function fails(res: Promise<Res>, status: number) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return (r.body as { error: { code: string; message: string } }).error;
}

const settle = (as: TestClient, id: string) => as.request("POST", `/api/v1/work-sessions/${id}/settle`);
const unsettle = (as: TestClient, id: string) => as.request("POST", `/api/v1/work-sessions/${id}/unsettle`);

const audits = async (action: string, id: string) =>
  (
    await su.query(
      "select user_id, actor_kind, metadata from app.audit_events where action = $1 and resource_id = $2 order by occurred_at, id",
      [action, id],
    )
  ).rows as Array<{ user_id: string; actor_kind: string; metadata: Json }>;

const sessionRow = async (id: string) =>
  (
    await su.query(
      "select status, settled_at::text as settled_at, updated_at::text as updated_at from app.work_sessions where id = $1",
      [id],
    )
  ).rows[0] as { status: string; settled_at: string | null; updated_at: string };

/** The last `work_session.updated` snapshot on the session's shared `ws:` stream. */
const lastWs = async (id: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'work_session.updated' order by seq desc limit 1",
      [`ws:${id}`],
    )
  ).rows[0]?.payload as Json;

const listRow = async (as: TestClient, id: string) =>
  ((await ok(as.request("GET", "/api/v1/work-sessions"))).sessions as Json[]).find((s) => s.id === id);
const detailOf = async (as: TestClient, id: string) =>
  (await ok(as.request("GET", `/api/v1/work-sessions/${id}`))).session as Json;

const promptStatus = async (id: string) =>
  ((await su.query("select status from app.work_prompts where id = $1", [id])).rows[0] as Json)
    .status as string;

async function openSocket(as: TestClient) {
  const socket = new WebSocket(
    `${stack.baseUrl.replace("http", "ws")}/ws`,
    [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${await as.token()}`],
    { headers: { origin: WEB_ORIGIN } },
  );
  const frames: Json[] = [];
  socket.on("message", (m) => frames.push(JSON.parse(String(m)) as Json));
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const sub = async (topic: string) => {
    socket.send(JSON.stringify({ op: "sub", topic }));
    return eventually(async () =>
      frames.find((f) => (f.op === "subscribed" || f.op === "err") && f.topic === topic),
    );
  };
  return { socket, frames, sub };
}

/** Organization B: Eve leaves A and becomes the admin of her own organization (the 07.5 / 07.9 matrix pattern). */
async function moveToOrgB(userId: string) {
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `o-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [userId]);
  await su.query("delete from app.org_members where user_id = $1", [userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [orgB, userId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, userId]);
}

/** Pia sends a prompt to her session and the device acks it: answers the prompt id (`dispatched`). */
async function dispatched(id: string, body = "go on"): Promise<string> {
  const promptId = (await ok(pia.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body })))
    .id as string;
  const cmd = await device.command("prompt", id);
  expect(cmd.payload.promptId).toBe(promptId);
  device.ack(cmd.id);
  await eventually(async () => (await promptStatus(promptId)) === "dispatched");
  return promptId;
}

function complete(id: string, promptId: string) {
  device.event(id, { type: "prompt.started", promptId });
  device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
  return eventually(async () => (await promptStatus(promptId)) === "completed");
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN, orgName: "Autofy Labs" }),
  );
  orgId = setup.organization.id;
  adminId = setup.user.id;
  ({ client: pia, userId: piaId } = await invite(stack, admin, "pia@example.test", "Pia Paz", "developer"));
  const olgaInvite = await invite(stack, admin, "olga@example.test", "Olga Ortiz", "developer");
  olga = olgaInvite.client;
  ({ client: ana } = await invite(stack, admin, "ana@example.test", "Ana Alvarez", "developer"));
  const invited = await invite(stack, admin, "eve@example.test", "Eve", "developer");
  eve = invited.client;
  await moveToOrgB(invited.userId);

  const paired = await pairDevice(stack, pia, "Pia's Mac");
  device = await FakeDevice.connect(stack.baseUrl, paired.token);
  device.send({
    type: "projects.sync",
    projects: [{ localId: "lp_atlas", name: "atlas", gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG]);
  await eventually(async () => {
    const r = await su.query("select runtime_catalog from app.devices where id = $1", [paired.deviceId]);
    return (r.rows[0].runtime_catalog as unknown[]).length === 2;
  });
  projectId = (await su.query("select id from app.projects where device_id = $1", [paired.deviceId])).rows[0]
    .id as string;
  await grantSessionActions(admin, piaId, [G.QUEUE, G.CANCEL]);
  const atlas = await createTeamProject(stack, admin, {
    name: "Atlas",
    members: [{ userId: piaId }, { userId: olgaInvite.userId }],
  });
  await linkRepo(stack, {
    organizationId: orgId,
    unitId: atlas.unitId,
    projectId,
    deviceId: paired.deviceId,
    linkedBy: adminId,
  });
  await ok(
    admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: olgaInvite.userId,
      permission: "work_session.configure",
      effect: "deny",
    }),
  );
}, 240_000);

afterAll(async () => {
  try {
    await device?.close().catch(() => {});
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

describe("a person settles a session and moves it back to active (D-01, D-04)", () => {
  it("settle: settledAt on the answer, the row, ws:, the user: frame, the list and the detail; one audit", async () => {
    const id = await startSession(pia, device, projectId, { title: "Settle me" });
    const before = await sessionRow(id);
    expect(before.settled_at).toBeNull();
    expect((await detailOf(pia, id)).settledAt).toBeNull();

    const sock = await openSocket(pia);
    try {
      expect((await sock.sub(`user:${piaId}`)).op).toBe("subscribed");
      const res = WorkSession.parse(await ok(settle(pia, id)));
      expect(res.id).toBe(id);
      expect(res.settledAt).toEqual(expect.any(String));
      expect(new Date(res.settledAt!).toISOString()).toBe(res.settledAt);

      const row = await sessionRow(id);
      expect(row.settled_at).not.toBeNull();
      expect(row.updated_at).not.toBe(before.updated_at);
      expect(row.status).toBe("idle");

      const rows = await audits("work_session.settled", id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.user_id).toBe(piaId);
      expect(rows[0]!.actor_kind).toBe("user");
      expect(rows[0]!.metadata).toEqual({ by: "user" });

      expect((await lastWs(id)).settledAt).toBe(res.settledAt);
      await eventually(
        async () =>
          sock.frames.some(
            (f) =>
              f.topic === `user:${piaId}` &&
              f.type === "work_session.updated" &&
              f.data?.id === id &&
              f.data?.settledAt === res.settledAt,
          ),
        3000,
      );
      expect((await listRow(pia, id))?.settledAt).toBe(res.settledAt);
      expect((await detailOf(pia, id)).settledAt).toBe(res.settledAt);
    } finally {
      sock.socket.close();
    }
  });

  it("is idempotent both ways: a second settle or unsettle writes and audits nothing", async () => {
    const id = await startSession(pia, device, projectId, { title: "Twice" });
    const first = await ok(settle(pia, id));
    const settledRow = await sessionRow(id);
    await sleep(20);
    const again = await ok(settle(pia, id));
    expect(again.settledAt).toBe(first.settledAt);
    expect(await sessionRow(id)).toEqual(settledRow);
    expect(await audits("work_session.settled", id)).toHaveLength(1);

    const back = WorkSession.parse(await ok(unsettle(pia, id)));
    expect(back.settledAt).toBeNull();
    const unsettledRow = await sessionRow(id);
    expect(unsettledRow.settled_at).toBeNull();
    expect(unsettledRow.updated_at).not.toBe(settledRow.updated_at);
    const rows = await audits("work_session.unsettled", id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_id).toBe(piaId);
    expect(rows[0]!.metadata).toEqual({ by: "user" });
    expect((await lastWs(id)).settledAt).toBeNull();

    await sleep(20);
    expect((await ok(unsettle(pia, id))).settledAt).toBeNull();
    expect(await sessionRow(id)).toEqual(unsettledRow);
    expect(await audits("work_session.unsettled", id)).toHaveLength(1);
  });

  it("never stops work: a turn in flight and a queued prompt are untouched, no interrupt or stop is sent", async () => {
    const id = await startSession(pia, device, projectId, { title: "Busy" });
    const inFlight = await dispatched(id);
    const queued = (
      await ok(pia.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "then this" }))
    ).id as string;
    expect(await promptStatus(queued)).toBe("queued");
    const status = (await sessionRow(id)).status;
    const commandsBefore = (
      await su.query("select count(*)::int as n from app.device_commands where work_session_id = $1", [id])
    ).rows[0].n as number;

    const res = await ok(settle(pia, id));
    expect(res.settledAt).toEqual(expect.any(String));
    expect(await promptStatus(inFlight)).toBe("dispatched");
    expect(await promptStatus(queued)).toBe("queued");
    expect((await sessionRow(id)).status).toBe(status);
    const stops = await su.query(
      "select count(*)::int as n from app.device_commands where work_session_id = $1 and kind in ('interrupt', 'session.stop')",
      [id],
    );
    expect(stops.rows[0].n).toBe(0);
    const commandsAfter = (
      await su.query("select count(*)::int as n from app.device_commands where work_session_id = $1", [id])
    ).rows[0].n as number;
    expect(commandsAfter).toBe(commandsBefore);
  });

  it("refuses an archived session (409), an outsider and another organization (404), a reader without configure", async () => {
    const id = await startSession(pia, device, projectId, { title: "Guarded" });
    // Olga reads Atlas's sessions; her deny rule makes the rename PATCH answer 403, and settle answers the same.
    const renameStatus = (await olga.request("PATCH", `/api/v1/work-sessions/${id}`, { title: "Mine" }))
      .status;
    expect(renameStatus).toBe(403);
    await fails(settle(olga, id), renameStatus);
    await fails(unsettle(olga, id), renameStatus);

    const missing = (await ana.request("POST", `/api/v1/work-sessions/${randomUUID()}/settle`)).body;
    expect((await ana.request("POST", `/api/v1/work-sessions/${id}/settle`)).body).toEqual(missing);
    await fails(settle(ana, id), 404);
    await fails(unsettle(ana, id), 404);
    await fails(settle(eve, id), 404);
    await fails(unsettle(eve, id), 404);
    expect((await sessionRow(id)).settled_at).toBeNull();

    await ok(pia.request("POST", `/api/v1/work-sessions/${id}/archive`));
    const archivedRow = await sessionRow(id);
    expect((await fails(settle(pia, id), 409)).code).toBe("session_archived");
    expect((await fails(unsettle(pia, id), 409)).code).toBe("session_archived");
    expect(await sessionRow(id)).toEqual(archivedRow);
    expect(await audits("work_session.settled", id)).toEqual([]);
    expect(await audits("work_session.unsettled", id)).toEqual([]);
  });

  it("refuses a failed or completed session (409 session_ended): it sits in Settled either way (review WR-02)", async () => {
    for (const status of ["failed", "completed"]) {
      const id = await startSession(pia, device, projectId, { title: `Ended ${status}` });
      await su.query("update app.work_sessions set status = $2 where id = $1", [id, status]);
      expect((await fails(settle(pia, id), 409)).code).toBe("session_ended");
      expect((await sessionRow(id)).settled_at).toBeNull();
      // Settled while idle, then it ended (a revoked device, a runtime that stopped): Move back to active moves nothing.
      await su.query("update app.work_sessions set settled_at = now() where id = $1", [id]);
      const before = await sessionRow(id);
      expect((await fails(unsettle(pia, id), 409)).code).toBe("session_ended");
      expect(await sessionRow(id)).toEqual(before);
      expect(await audits("work_session.settled", id)).toEqual([]);
      expect(await audits("work_session.unsettled", id)).toEqual([]);
    }
  });
});

describe("reopen: new work brings a settled session back, with no audit (D-03)", () => {
  const svc = () => stack.built.deviceHub.sessionHandler as unknown as WorkSessionService;

  it("a person's prompt clears settled_at; the session frame of the answer carries settledAt null", async () => {
    const id = await startSession(pia, device, projectId, { title: "Reopen by prompt" });
    await ok(settle(pia, id));
    const promptId = (await ok(pia.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "more" })))
      .id as string;
    expect((await sessionRow(id)).settled_at).toBeNull();
    expect((await lastWs(id)).settledAt).toBeNull();
    expect((await detailOf(pia, id)).settledAt).toBeNull();
    expect(await audits("work_session.unsettled", id)).toEqual([]);
    const cmd = await device.command("prompt", id);
    device.ack(cmd.id);
    await complete(id, promptId);
  });

  it("a bot's prompt the arbiter refuses (no Work Zone profile) leaves it settled: no work was done (review IN-07)", async () => {
    const id = await startSession(pia, device, projectId, { title: "Reopen by bot" });
    await ok(settle(pia, id));
    const botId = (
      await su.query(
        "insert into app.agents (organization_id, name, username, instructions, model_provider, model_id) values ($1, 'Scout', 'scout', 'Help', 'mock', 'mock-1') returning id",
        [orgId],
      )
    ).rows[0].id as string;
    // Permit submission while leaving the execution profile absent.
    await grantSessionActions(admin, { agentId: botId }, [G.VIEW, G.PROMPT]);
    const core = stack.built.core;
    await core.db.withTenant({ organizationId: orgId, userId: piaId }, async (tx) => {
      const s = await svc().lock(tx, id);
      if (!s) throw new Error("no session");
      await submitWorkPrompt(
        tx,
        {
          core,
          svc: svc(),
          startDeps: { core, perms: createPermissionService(core), svc: svc(), hub: stack.built.deviceHub },
        },
        { userId: piaId, organizationId: orgId, clientKind: null },
        s,
        "bot work",
        { authorAgentId: botId },
      );
    });
    const [refused] = (
      await su.query(
        "select status from app.work_prompts where work_session_id = $1 and author_agent_id = $2",
        [id, botId],
      )
    ).rows as Json[];
    expect(refused?.status).toBe("failed");
    expect((await sessionRow(id)).settled_at).not.toBeNull();
    expect((await lastWs(id)).settledAt).toEqual(expect.any(String));
    expect(await audits("work_session.unsettled", id)).toEqual([]);
  });

  it("a prompt queued behind a running turn reopens only when it is dispatched; cancelled first, it never does", async () => {
    const id = await startSession(pia, device, projectId, { title: "Queued then cancelled" });
    const first = await dispatched(id);
    const queued = (
      await ok(pia.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "maybe later" }))
    ).id as string;
    await ok(settle(pia, id));
    const later = (await ok(pia.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "or this" })))
      .id as string;
    // Queued work shows the session as active in every sidebar (D-02); `settled_at` waits for the dispatch.
    expect((await sessionRow(id)).settled_at).not.toBeNull();
    for (const p of [queued, later]) {
      expect((await pia.request("DELETE", `/api/v1/work-sessions/${id}/prompts/${p}`)).status).toBe(200);
    }
    await complete(id, first);
    await eventually(async () => (await sessionRow(id)).status === "idle");
    expect((await sessionRow(id)).settled_at).not.toBeNull();
  });

  it("a queued prompt the arbiter dispatches after the turn reopens it; the next ws: DTO says so", async () => {
    const id = await startSession(pia, device, projectId, { title: "Reopen by dispatch" });
    const first = await dispatched(id);
    const queued = (
      await ok(pia.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "after that" }))
    ).id as string;
    await ok(settle(pia, id));
    expect((await sessionRow(id)).settled_at).not.toBeNull();
    await complete(id, first);
    await eventually(async () => (await promptStatus(queued)) === "dispatched");
    expect((await sessionRow(id)).settled_at).toBeNull();
    await eventually(async () => (await lastWs(id)).settledAt === null);
    expect(await audits("work_session.unsettled", id)).toEqual([]);
    const cmd = await device.command("prompt", id);
    expect(cmd.payload.promptId).toBe(queued);
    device.ack(cmd.id);
    await complete(id, queued);
  });

  it("a turn that settled its own session leaves it settled when it ends with nothing queued", async () => {
    const id = await startSession(pia, device, projectId, { title: "Stays settled" });
    const only = await dispatched(id);
    const res = await ok(settle(pia, id));
    await complete(id, only);
    await eventually(async () => (await sessionRow(id)).status === "idle");
    await sleep(200);
    expect((await sessionRow(id)).settled_at).not.toBeNull();
    const ws = await lastWs(id);
    expect(ws.status).toBe("idle");
    expect(ws.settledAt).toBe(res.settledAt);
    expect((await detailOf(pia, id)).settledAt).toBe(res.settledAt);
  });
});
