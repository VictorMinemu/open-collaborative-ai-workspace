import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, isExposed, type RuntimeCatalog } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, type Frame, sentAgain, sleep } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { grantSessionActions } from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  createTeamProject,
  grantWorkHost,
  invite,
  linkRepo,
  pairDevice,
  settled,
  startSession,
  workPromptIntent,
} from "../../testing-workzone";
import { loadDeviceAccess } from "../device";
import type { WorkSessionService } from "./service";

/**
 * Every turn is re-checked and audited (Phase 03.2 Plan 04 Task 3, D-02, D-03, D-04, P-07; ADR-0012): the mode of
 * each dispatched turn is min(session mode, the author's cap), grantees below the floor and revoked principals,
 * downgrades when the policy, the device opt-in or a member's access tightens, the server-side fail-closed check of
 * an unauthorized Full access report, and the cross-tenant cases.
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };
const DEVICE_NAME = "Víctor's MacBook";

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let deliveryOwner: TestClient;
let deliveryOwnerId: string;
let sam: TestClient;
let dana: TestClient;
let adminId: string;
let samId: string;
let danaId: string;
let orgId: string;
let mac: FakeDevice;
let macId: string;
let macProject: string;
let server: FakeDevice;
let serverId: string;
let serverProject: string;
let s1: string; // owner, Full access, on the Mac
let s2: string; // owner, acceptEdits, on the Mac
let s3: string; // owner, Full access, on the server

type Cmd = Frame & { id: string; payload: Record<string, unknown>; sessionId: string };

/** The owner's highest mode under the default listed modes (Auto only once the inventory confirms it). */
const OWNER_TOP = isExposed("claude-code", "mode.auto") ? "auto" : "acceptEdits";

const svc = () => stack.built.deviceHub.sessionHandler as unknown as WorkSessionService;

async function prompt(as: TestClient, sessionId: string, body: string): Promise<string> {
  const res = await (await workPromptIntent(as, sessionId, { body })).send();
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body!.id as string;
}

/** Ack a dispatched prompt and complete its turn on the device. */
function finish(device: FakeDevice, cmd: Cmd) {
  device.ack(cmd.id);
  const promptId = cmd.payload.promptId as string;
  device.event(cmd.sessionId, { type: "prompt.started", promptId });
  device.event(cmd.sessionId, {
    type: "prompt.completed",
    promptId,
    usage: { inputTokens: 1, outputTokens: 1 },
  });
}

async function sessionRow(id: string) {
  return (
    await su.query(
      "select status, permission_mode, last_error, settings_pending, effective_settings from app.work_sessions where id = $1",
      [id],
    )
  ).rows[0] as {
    status: string;
    permission_mode: string;
    last_error: string | null;
    settings_pending: boolean;
    effective_settings: Record<string, unknown> | null;
  };
}

const idle = (id: string) => eventually(async () => (await sessionRow(id)).status === "idle");

async function auditOf(action: string, where: { promptId?: string; sessionId?: string }) {
  const rows = await su.query(
    `select result, metadata, user_id, device_id, session_id from app.audit_events where action = $1
       and ($2::text is null or metadata->>'promptId' = $2) and ($3::text is null or session_id = $3)
     order by occurred_at`,
    [action, where.promptId ?? null, where.sessionId ?? null],
  );
  return rows.rows as Array<{
    result: string;
    metadata: Record<string, unknown>;
    user_id: string | null;
    device_id: string | null;
    session_id: string | null;
  }>;
}

const grant = (principalId: string, maxMode: string, revoked = false) =>
  su.query(
    `insert into app.device_grants (organization_id, device_id, principal_kind, principal_id, max_mode, revoked_at)
     values ($1, $2, 'user', $3, $4, ${revoked ? "now()" : "null"})
     on conflict (device_id, principal_kind, principal_id)
     do update set max_mode = excluded.max_mode, revoked_at = excluded.revoked_at`,
    [orgId, macId, principalId, maxMode],
  );

const FULL: RuntimeCatalog[] = [
  CLAUDE_CATALOG,
  { ...CODEX_CATALOG, permissionModes: ["default", "acceptEdits", "plan", "fullAccess"] },
];

async function optIn(device: FakeDevice, deviceId: string, on: boolean) {
  device.capabilities(FULL, on);
  await eventually(async () => {
    const r = await su.query("select full_access_opt_in, runtime_catalog from app.devices where id = $1", [
      deviceId,
    ]);
    return r.rows[0].full_access_opt_in === on && (r.rows[0].runtime_catalog as unknown[]).length === 2;
  });
}

async function putPolicy(body: Record<string, unknown>) {
  const res = await admin.request("PUT", "/api/v1/work-zone-policy", body);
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
  expect(setup.status).toBe(200);
  orgId = (setup.body!.organization as { id: string }).id;
  adminId = (setup.body!.user as { id: string }).id;
  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam", "developer"));
  ({ client: dana, userId: danaId } = await invite(stack, admin, "dana@example.test", "Dana", "developer"));

  // Split the eight signed approvals across two owners within the live per-person review limit.
  ({ client: deliveryOwner, userId: deliveryOwnerId } = await invite(
    stack,
    admin,
    "delivery@example.test",
    "Delivery owner",
    "admin",
  ));

  const pairedMac = await pairDevice(stack, admin, DEVICE_NAME);
  macId = pairedMac.deviceId;
  ({ device: mac, projectId: macProject } = await connectWithProject(stack, admin, pairedMac.token, {
    localId: "lp_mac",
    name: "ocw",
  }));
  const pairedServer = await pairDevice(stack, admin, "Build server");
  serverId = pairedServer.deviceId;
  ({ device: server, projectId: serverProject } = await connectWithProject(stack, admin, pairedServer.token, {
    localId: "lp_srv",
    name: "infra",
  }));
  // Explicit access (07.9-03, D-06): Sam (a grantee, as each case sets it) and Dana (no relation to the device) prompt
  // the owner's sessions on the Mac as fellow members of a team project its repo is linked to. The device grants stay
  // exactly as each case writes them, so the turn's mode is still min(session mode, the author's cap).
  const { unitId } = await createTeamProject(stack, admin, {
    name: "Tandem",
    members: [{ userId: adminId }, { userId: samId }, { userId: danaId }],
  });
  await linkRepo(stack, {
    organizationId: orgId,
    unitId,
    projectId: macProject,
    deviceId: macId,
    linkedBy: adminId,
  });
  await grantSessionActions(admin, adminId, [G.QUEUE], unitId);
  await grantSessionActions(admin, samId, [G.QUEUE], unitId);
  await optIn(mac, macId, true);
  await optIn(server, serverId, true);
  await putPolicy({ allowFullAccess: true });
  s1 = await startSession(admin, mac, macProject, { title: "S1", permissionMode: "fullAccess" });
  s2 = await startSession(admin, mac, macProject, { title: "S2", permissionMode: "acceptEdits" });
}, 180_000);

afterAll(async () => {
  await mac?.close().catch(() => {});
  await server?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

describe("per-turn mode (P-07)", () => {
  it("the owner's turn in a Full access session runs in Full access, recorded and audited", async () => {
    const id = await prompt(admin, s1, "one");
    const cmd = (await mac.command("prompt", s1)) as Cmd;
    expect(cmd.payload).toMatchObject({ promptId: id, permissionMode: "fullAccess" });
    const row = await su.query("select permission_mode from app.work_prompts where id = $1", [id]);
    expect(row.rows[0].permission_mode).toBe("fullAccess");
    const [audit] = await auditOf("work_prompt.dispatched", { promptId: id });
    expect(audit).toMatchObject({ result: "success", device_id: macId, session_id: s1 });
    expect(audit!.metadata).toMatchObject({
      promptId: id,
      authorUserId: adminId,
      requestedMode: "fullAccess",
      effectiveMode: "fullAccess",
      capped: false,
      fullAccess: true,
    });
    finish(mac, cmd);
    await idle(s1);
  });

  it("a grantee capped at acceptEdits runs at acceptEdits in the same session (capped)", async () => {
    await grant(samId, "acceptEdits");
    const id = await prompt(sam, s1, "two");
    const cmd = (await mac.command("prompt", s1)) as Cmd;
    expect(cmd.payload).toMatchObject({ promptId: id, permissionMode: "acceptEdits" });
    const [audit] = await auditOf("work_prompt.dispatched", { promptId: id });
    expect(audit!.metadata).toMatchObject({
      authorUserId: samId,
      requestedMode: "fullAccess",
      effectiveMode: "acceptEdits",
      capped: true,
    });
    finish(mac, cmd);
    await idle(s1);
  });

  it("a controller with no relation to the device runs at the floor, never Full access", async () => {
    const id = await prompt(dana, s1, "three");
    const cmd = (await mac.command("prompt", s1)) as Cmd;
    expect(cmd.payload).toMatchObject({ promptId: id, permissionMode: "acceptEdits" });
    expect((await auditOf("work_prompt.dispatched", { promptId: id }))[0]!.metadata).toMatchObject({
      authorUserId: danaId,
      capped: true,
    });
    finish(mac, cmd);
    await idle(s1);
  });

  it("(a) a grantee below the floor lowers it: the unlisted member never gets more than the grantee", async () => {
    await grant(samId, "default");
    const samPrompt = await prompt(sam, s2, "sam");
    let cmd = (await mac.command("prompt", s2)) as Cmd;
    expect(cmd.payload).toMatchObject({ promptId: samPrompt, permissionMode: "default" });
    finish(mac, cmd);
    await idle(s2);
    const danaPrompt = await prompt(dana, s2, "dana");
    cmd = (await mac.command("prompt", s2)) as Cmd;
    expect(cmd.payload).toMatchObject({ promptId: danaPrompt, permissionMode: "default" });
    finish(mac, cmd);
    await idle(s2);
    // The owner lowers the everyone-share cap: the floor follows.
    await su.query("update app.devices set share_max_mode = 'plan' where id = $1", [macId]);
    const low = await prompt(dana, s2, "dana again");
    cmd = (await mac.command("prompt", s2)) as Cmd;
    expect(cmd.payload).toMatchObject({ promptId: low, permissionMode: "plan" });
    finish(mac, cmd);
    await idle(s2);
    await su.query("update app.devices set share_max_mode = 'acceptEdits' where id = $1", [macId]);
  });

  it("(b) a revoked grantee's turn is refused (never the floor) and the next queued prompt still runs", async () => {
    const first = await prompt(admin, s2, "owner first");
    const running = (await mac.command("prompt", s2)) as Cmd;
    expect(running.payload.promptId).toBe(first);
    const refused = await prompt(sam, s2, "sam queued");
    const next = await prompt(admin, s2, "owner next");
    await grant(samId, "default", true); // revoked_at set
    finish(mac, running);
    const cmd = (await mac.command("prompt", s2)) as Cmd;
    expect(cmd.payload).toMatchObject({ promptId: next, permissionMode: "acceptEdits" });
    const p = await su.query("select status, permission_mode from app.work_prompts where id = $1", [refused]);
    expect(p.rows[0]).toEqual({ status: "failed", permission_mode: null });
    const [audit] = await auditOf("work_prompt.refused", { promptId: refused });
    expect(audit).toMatchObject({ result: "denied", session_id: s2 });
    expect(audit!.metadata).toMatchObject({
      promptId: refused,
      authorUserId: samId,
      reason: "access_revoked",
    });
    finish(mac, cmd);
    await idle(s2);
  });

  it("a policy whose only allowed mode is above the author's cap refuses that author's turn", async () => {
    await grant(samId, "default"); // current again
    await putPolicy({ allowedPermissionModes: ["acceptEdits"] });
    const first = await prompt(admin, s2, "owner");
    const running = (await mac.command("prompt", s2)) as Cmd;
    expect(running.payload).toMatchObject({ promptId: first, permissionMode: "acceptEdits" });
    const refused = await prompt(sam, s2, "sam");
    const next = await prompt(admin, s2, "owner again");
    finish(mac, running);
    const cmd = (await mac.command("prompt", s2)) as Cmd;
    expect(cmd.payload.promptId).toBe(next);
    expect((await auditOf("work_prompt.refused", { promptId: refused }))[0]).toMatchObject({
      result: "denied",
      metadata: expect.objectContaining({ reason: "mode_not_allowed" }),
    });
    finish(mac, cmd);
    await idle(s2);
    await putPolicy({ allowedPermissionModes: ["plan", "default", "acceptEdits", "auto"] });
  });
});

describe("live delivery authorization", () => {
  it.each(["claude-code", "codex"] as const)(
    "intersects %s capabilities with the catalog at selection and dispatch",
    async (runtime) => {
      const paired = await pairDevice(stack, admin, `Restricted ${runtime}`);
      const { device, projectId } = await connectWithProject(stack, admin, paired.token, {
        localId: `lp_restricted_${runtime}`,
        name: `Restricted ${runtime}`,
      });
      const { unitId } = await createTeamProject(stack, admin, {
        name: `Limits ${runtime}`,
        members: [{ userId: adminId }],
      });
      await linkRepo(stack, {
        organizationId: orgId,
        unitId,
        projectId,
        deviceId: paired.deviceId,
        linkedBy: adminId,
      });
      await grantSessionActions(admin, adminId, [G.QUEUE], unitId);
      async function restrict(modes: string[]) {
        device.send({
          type: "capabilities",
          catalogs: FULL,
          fullAccessOptIn: true,
          runtimeInfo: [
            {
              id: runtime,
              installed: true,
              version: "9.9.9",
              loggedIn: true,
              capabilities: {
                supportsImages: true,
                supportsSteer: false,
                supportsResume: true,
                supportsPermissionModes: modes,
              },
            },
          ],
        });
        const requestId = randomUUID();
        device.send({ type: "drain", requestId });
        await device.next((f) => f.type === "drain.ack" && f.requestId === requestId);
      }
      try {
        await restrict(["plan", "default", "acceptEdits"]);
        const s = await startSession(admin, device, projectId, { runtime, permissionMode: "default" });
        const first = await prompt(admin, s, "Running");
        const running = await device.command("prompt", s);
        expect(running.payload).toMatchObject({ promptId: first, permissionMode: "default" });
        const patch = await admin.request("PATCH", `/api/v1/work-sessions/${s}/settings`, {
          permissionMode: "acceptEdits",
        });
        expect(patch.status).toBe(200);
        device.ack((await device.command("session.configure", s)).id);
        const queued = await prompt(admin, s, "Wait for the previous turn");
        await restrict(["plan"]);
        const controls = await admin.request("GET", `/api/v1/work-sessions/${s}/controls`);
        const slash = await admin.request("POST", `/api/v1/work-sessions/${s}/commands`, {
          text: "/permissions default",
        });
        const edit = await admin.request("PATCH", `/api/v1/work-sessions/${s}/settings`, {
          permissionMode: "default",
        });
        finish(device, running);
        const command = await device.command("prompt", s);
        expect(command.payload).toMatchObject({ promptId: queued, permissionMode: "plan" });
        expect(controls.body!.permissionModes).toContainEqual(
          expect.objectContaining({ value: "default", available: false, reason: "runtime" }),
        );
        for (const response of [slash, edit]) {
          expect(response.status).toBe(403);
          expect(response.body).toMatchObject({ error: { code: "runtime" } });
        }
        expect(
          (await auditOf("work_prompt.dispatched", { promptId: queued })).at(-1)?.metadata,
        ).toMatchObject({
          requestedMode: "acceptEdits",
          effectiveMode: "plan",
          capped: true,
        });
        finish(device, command);
        await idle(s);
        await restrict([]);
        const denied = await prompt(admin, s, "No supported mode");
        await eventually(async () => (await auditOf("work_prompt.refused", { promptId: denied })).length > 0);
        expect(device.pending("prompt")).toEqual([]);
        const start = await admin.request("POST", "/api/v1/work-sessions", {
          projectId,
          runtime,
          permissionMode: "plan",
        });
        expect(start.status).toBe(403);
      } finally {
        await device.close();
      }
    },
  );

  it("rechecks the queued author's prompt permission and then serves the next eligible prompt", async () => {
    await grant(samId, "acceptEdits");
    await prompt(admin, s2, "First turn");
    const first = await mac.command("prompt", s2);
    const queued = await prompt(sam, s2, "Queued before the deny");
    const next = await prompt(admin, s2, "After the deny");
    const deny = randomUUID();
    await su.query(
      `insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect)
       values($1,$2,'user',$3,'work_session.prompt','deny')`,
      [deny, orgId, samId],
    );
    try {
      finish(mac, first);
      const cmd = await mac.command("prompt", s2);
      finish(mac, cmd);
      if (cmd.payload.promptId === queued) finish(mac, await mac.command("prompt", s2));
      await idle(s2);
      expect(cmd.payload.promptId).toBe(next);
      expect((await auditOf("work_prompt.refused", { promptId: queued }))[0]).toMatchObject({
        result: "denied",
        user_id: samId,
        device_id: macId,
        session_id: s2,
        metadata: { reason: "access_revoked" },
      });
    } finally {
      await su.query("delete from app.permission_rules where id=$1", [deny]);
    }
  });

  it("narrows an unacknowledged command on reconnect without changing its id or author", async () => {
    const paired = await pairDevice(stack, deliveryOwner, "Replay");
    const { device, projectId } = await connectWithProject(stack, deliveryOwner, paired.token, {
      localId: "lp_replay",
      name: "Replay grants",
    });
    let replay: FakeDevice | undefined;
    try {
      await optIn(device, paired.deviceId, true);
      await su.query(
        `insert into app.device_grants (organization_id,device_id,principal_kind,principal_id,max_mode)
        values ($1,$2,'user',$3,'acceptEdits')`,
        [orgId, paired.deviceId, samId],
      );
      const s = await startSession(deliveryOwner, device, projectId, { permissionMode: "acceptEdits" });
      const id = await prompt(sam, s, "Unacknowledged");
      const original = await device.command("prompt", s);
      expect(original.payload).toMatchObject({ promptId: id, permissionMode: "acceptEdits" });
      await device.close();
      await su.query("update app.device_grants set max_mode='plan' where device_id=$1 and principal_id=$2", [
        paired.deviceId,
        samId,
      ]);
      replay = await FakeDevice.connect(stack.baseUrl, paired.token, [s]);
      const again = await replay.command("prompt", s);
      expect(again.id).toBe(original.id);
      expect(again.payload).toMatchObject({ promptId: id, permissionMode: "plan" });
      expect((await auditOf("work_prompt.mode_lowered", { promptId: id }))[0]).toMatchObject({
        user_id: samId,
        device_id: paired.deviceId,
        session_id: s,
        metadata: { authorUserId: samId, requestedMode: "acceptEdits", effectiveMode: "plan" },
      });
      finish(replay, again);
      await idle(s);
    } finally {
      await replay?.close();
      await device.close();
    }
  });

  it("keeps the settings author private and rechecks the same actor on replay", async () => {
    const paired = await pairDevice(stack, deliveryOwner, "Settings replay");
    const { device, projectId } = await connectWithProject(stack, deliveryOwner, paired.token, {
      localId: "lp_replay_settings",
      name: "Settings replay grants",
    });
    let replay: FakeDevice | undefined;
    try {
      await optIn(device, paired.deviceId, true);
      await su.query(
        `insert into app.device_grants (organization_id,device_id,principal_kind,principal_id,max_mode)
        values ($1,$2,'user',$3,'acceptEdits')`,
        [orgId, paired.deviceId, samId],
      );
      const s = await startSession(deliveryOwner, device, projectId);
      const response = await sam.request("POST", `/api/v1/work-sessions/${s}/commands`, {
        text: "/permissions auto-accept",
      });
      expect(response.status).toBe(200);
      const original = await device.command("session.configure", s);
      expect(original.payload).toEqual({
        settings: { permissionMode: "acceptEdits" },
        reason: "slash_command",
      });
      await device.close();
      await su.query("update app.device_grants set max_mode='plan' where device_id=$1 and principal_id=$2", [
        paired.deviceId,
        samId,
      ]);
      replay = await FakeDevice.connect(stack.baseUrl, paired.token, [s]);
      const again = await replay.command("session.configure", s);
      expect(again.id).toBe(original.id);
      expect(again.payload).toEqual({ settings: { permissionMode: "plan" }, reason: "slash_command" });
      expect((await auditOf("work_session.mode_lowered", { sessionId: s }))[0]).toMatchObject({
        user_id: samId,
        device_id: paired.deviceId,
        metadata: { requestedMode: "acceptEdits", effectiveMode: "plan" },
      });
      replay.ack(again.id);
    } finally {
      await replay?.close();
      await device.close();
    }
  });

  it("retains the lower authorization of a retried turn when a grant grows", async () => {
    await grant(samId, "plan");
    const id = await prompt(sam, s2, "Retry across lost runtime");
    const original = await mac.command("prompt", s2);
    expect(original.payload).toMatchObject({ promptId: id, permissionMode: "plan" });
    await grant(samId, "acceptEdits");
    mac.ack(original.id, false, "session not active");
    const restart = await mac.command("session.start", s2);
    mac.ack(restart.id);
    const retry = await mac.command("prompt", s2);
    finish(mac, retry);
    await idle(s2);
    expect(retry.payload).toMatchObject({ promptId: sentAgain(id), permissionMode: "plan" });
  });
});

describe("downgrades (ADR-0012)", () => {
  it("turning Full access off in the policy downgrades every Full access session of the org", async () => {
    s3 = await startSession(admin, server, serverProject, { title: "S3", permissionMode: "fullAccess" });
    await putPolicy({ allowFullAccess: false });
    for (const [device, id] of [
      [mac, s1],
      [server, s3],
    ] as const) {
      const cmd = (await device.command("session.configure", id)) as Cmd;
      expect(cmd.payload).toEqual({ settings: { permissionMode: OWNER_TOP }, reason: "policy" });
      device.ack(cmd.id);
      const row = await sessionRow(id);
      expect(row).toMatchObject({ permission_mode: OWNER_TOP, settings_pending: true });
      const [down] = await auditOf("work_session.settings_downgraded", { sessionId: id });
      expect(down!.metadata).toMatchObject({
        reason: "policy",
        changed: ["permissionMode"],
        from: { permissionMode: "fullAccess" },
        to: { permissionMode: OWNER_TOP },
      });
      // 07.9 fan-out: the sweep runs in the background queue, still attributed to the admin who saved the policy.
      expect(down!.user_id).toBe(adminId);
      expect(await auditOf("work_session.full_access_left", { sessionId: id })).toHaveLength(1);
      const emitted = await su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'work_session.updated' order by seq desc limit 1",
        [`ws:${id}`],
      );
      // The badge stays until the device reports the lower mode (the effective value still says Full access).
      expect(emitted.rows[0].payload).toMatchObject({
        permissionMode: OWNER_TOP,
        settings: { pending: true, requested: { permissionMode: OWNER_TOP } },
      });
    }
    // s2 (acceptEdits) was within the new policy: untouched (the whole sweep has run, 07.9 fan-out).
    await settled(stack, orgId);
    expect(mac.pending("session.configure").filter((f) => f.sessionId === s2)).toHaveLength(0);
    await putPolicy({ allowFullAccess: true });
    for (const [device, id] of [
      [mac, s1],
      [server, s3],
    ] as const) {
      const res = await admin.request("PATCH", `/api/v1/work-sessions/${id}/settings`, {
        permissionMode: "fullAccess",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      device.ack(((await device.command("session.configure", id)) as Cmd).id);
    }
  });

  it("a device that turns its opt-in off downgrades its own sessions only and interrupts a Full access turn", async () => {
    const id = await prompt(admin, s1, "long full access task");
    const turn = (await mac.command("prompt", s1)) as Cmd;
    expect(turn.payload).toMatchObject({ promptId: id, permissionMode: "fullAccess" });
    mac.ack(turn.id);
    mac.event(s1, { type: "prompt.started", promptId: id });
    await eventually(async () => (await sessionRow(s1)).status === "running");
    await optIn(mac, macId, false);
    const cmd = (await mac.command("session.configure", s1)) as Cmd;
    expect(cmd.payload).toEqual({ settings: { permissionMode: OWNER_TOP }, reason: "device_opt_out" });
    mac.ack(cmd.id);
    // The Full access turn in flight does not keep running at a mode nobody may use any more.
    const interrupt = (await mac.command("interrupt", s1)) as Cmd;
    // ADR-0200: should the computer restart now, this turn stays ended.
    const { rows: noted } = await su.query("select pause from app.work_prompts where id=$1", [id]);
    expect(noted[0].pause).toMatchObject({ stopped: true });
    mac.ack(interrupt.id);
    mac.event(s1, {
      type: "prompt.completed",
      promptId: id,
      interrupted: true,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    await idle(s1);
    const downs = await auditOf("work_session.settings_downgraded", { sessionId: s1 });
    expect(downs.at(-1)!.metadata).toMatchObject({ reason: "device_opt_out" });
    expect((await sessionRow(s1)).permission_mode).toBe(OWNER_TOP);
    await sleep(200);
    expect((await sessionRow(s3)).permission_mode).toBe("fullAccess");
    expect(server.pending("session.configure")).toHaveLength(0);
    await optIn(mac, macId, true);
  });

  it("a member whose access to the device ends has their sessions stopped; the owner's keep running", async () => {
    await grant(samId, "acceptEdits");
    await grantWorkHost(stack, admin, {
      deviceId: macId,
      projectId: macProject,
      runtime: "claude-code",
      maxMode: "default",
    });
    const s4 = await startSession(sam, mac, macProject, { title: "Sam's", permissionMode: "default" });
    await su.query("delete from app.device_grants where device_id = $1 and principal_id = $2", [
      macId,
      samId,
    ]);
    await stack.built.deviceHub.sessionHandler!.onAccessChanged(
      { deviceId: macId, organizationId: orgId },
      "access_changed",
    );
    const stop = (await mac.command("session.stop", s4)) as Cmd;
    mac.ack(stop.id);
    expect(await sessionRow(s4)).toMatchObject({
      status: "failed",
      last_error: `Access to ${DEVICE_NAME} was revoked`,
    });
    const [audit] = await auditOf("work_session.access_revoked", { sessionId: s4 });
    expect(audit).toMatchObject({ device_id: macId });
    expect(audit!.metadata).toMatchObject({ reason: "access_changed", createdBy: samId });
    expect((await sessionRow(s2)).status).toBe("idle");
    expect(mac.pending("session.stop").filter((f) => f.sessionId === s2)).toHaveLength(0);
  });
});

describe("server-side fail-closed (D-03)", () => {
  it("an unauthorized Full access report stops the session and is audited", async () => {
    mac.event(s2, { type: "session.settings", permissionMode: "bypassPermissions" });
    const interrupt = (await mac.command("interrupt", s2)) as Cmd;
    const stop = (await mac.command("session.stop", s2)) as Cmd;
    mac.ack(interrupt.id);
    mac.ack(stop.id);
    const row = await eventually(async () => {
      const r = await sessionRow(s2);
      return r.status === "failed" ? r : undefined;
    });
    expect(row.last_error).toBe(
      "The device reported Full access without authorization; the session was stopped",
    );
    expect((row.effective_settings as { permissionMode?: string } | null)?.permissionMode).not.toBe(
      "bypassPermissions",
    );
    const [audit] = await auditOf("work_session.unauthorized_mode", { sessionId: s2 });
    expect(audit).toMatchObject({ result: "denied", device_id: macId });
    expect(audit!.metadata).toMatchObject({ reported: "bypassPermissions", authorizedMode: "acceptEdits" });
  });

  it("the same report during an authorized Full access turn is stored as effective", async () => {
    const id = await prompt(admin, s3, "full");
    const cmd = (await server.command("prompt", s3)) as Cmd;
    expect(cmd.payload).toMatchObject({ promptId: id, permissionMode: "fullAccess" });
    server.ack(cmd.id);
    server.event(s3, { type: "prompt.started", promptId: id });
    server.event(s3, { type: "session.settings", permissionMode: "bypassPermissions" });
    const row = await eventually(async () => {
      const r = await sessionRow(s3);
      return (r.effective_settings as { permissionMode?: string } | null)?.permissionMode ===
        "bypassPermissions"
        ? r
        : undefined;
    });
    expect(row.status).toBe("running");
    expect(await auditOf("work_session.unauthorized_mode", { sessionId: s3 })).toHaveLength(0);
    server.event(s3, { type: "prompt.completed", promptId: id, usage: { inputTokens: 1, outputTokens: 1 } });
    await idle(s3);
  });
});

describe("server-side fail-closed at start (D-03)", () => {
  it("a session.started that reports a bypass mode for a session not in Full access stops it", async () => {
    const res = await admin.request("POST", "/api/v1/work-sessions", {
      projectId: macProject,
      title: "S5",
      permissionMode: "default",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const s5 = res.body!.id as string;
    mac.ack(((await mac.command("session.start", s5)) as Cmd).id);
    mac.event(s5, { type: "session.started", runtime: "claude-code", permissionMode: "bypassPermissions" });
    mac.ack(((await mac.command("session.stop", s5)) as Cmd).id);
    const row = await eventually(async () => {
      const r = await sessionRow(s5);
      return r.status === "failed" ? r : undefined;
    });
    expect(row.last_error).toMatch(/without authorization/);
    expect(await auditOf("work_session.unauthorized_mode", { sessionId: s5 })).toHaveLength(1);
  });
});

describe("tenant isolation", () => {
  it("another organization's policy change and device opt-out never touch this org's sessions", async () => {
    const { client: ownerB, userId: userB } = await invite(
      stack,
      admin,
      "secondary-owner@example.test",
      "Eve",
      "developer",
    );
    const orgB = await moveToNewOrganization(su, userB, "admin");
    const { deviceId: devB, token: tokenB } = await pairDevice(stack, ownerB, "B mac");
    await su.query(
      "insert into app.work_zone_policies (organization_id, allowed_permission_modes, allow_full_access) values ($1, '{plan}', false)",
      [orgB],
    );
    const before = await sessionRow(s3);
    expect(before.permission_mode).toBe("fullAccess");

    // Org B's policy reauthorization runs in org B's tenant: org A's Full access session is invisible to it.
    await stack.built.core.db.withTenant({ organizationId: orgB, userId: userB }, (tx) =>
      svc().reauthorizeOrg(tx, "policy"),
    );
    // Org B's device opts out: only its own sessions could be downgraded.
    const intruder = await FakeDevice.connect(stack.baseUrl, tokenB);
    try {
      await optIn(intruder, devB, true);
      intruder.capabilities(FULL, false);
      await eventually(async () => {
        const r = await su.query("select full_access_opt_in from app.devices where id = $1", [devB]);
        return r.rows[0].full_access_opt_in === false;
      });
      // Org B's hub handler call for org A's device id is scoped to org B's tenant: nothing happens either.
      await stack.built.deviceHub.sessionHandler!.onAccessChanged(
        { deviceId: serverId, organizationId: orgB },
        "access_changed",
      );
      // Both sweeps run in the background queue (07.9 fan-out): wait for them, so the checks below are not vacuous.
      await settled(stack);
      expect((await sessionRow(s3)).permission_mode).toBe("fullAccess");
      expect((await sessionRow(s3)).status).toBe("idle");
      expect(server.pending("session.configure")).toHaveLength(0);
      expect(server.pending("session.stop")).toHaveLength(0);
      expect(await auditOf("work_session.settings_downgraded", { sessionId: s3 })).toHaveLength(1); // the policy test
    } finally {
      await intruder.close();
    }

    // Device grants are tenant-scoped: org B's tenant sees none of org A's (not vacuous: org A sees it).
    await grant(samId, "acceptEdits");
    const macRow = {
      id: macId,
      ownerUserId: adminId,
      shared: false,
      shareMaxMode: "acceptEdits" as const,
      revokedAt: null,
    };
    const capIn = (organizationId: string) =>
      stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) =>
        (await loadDeviceAccess(tx, samId)).capOf(macRow),
      );
    expect(await capIn(orgId)).toBe("acceptEdits");
    expect(await capIn(orgB)).toBeNull();
  });
});

describe("the last send after workspace authorization", () => {
  it.each(["lower", "deny"] as const)(
    "rechecks a changed cap after awaiting the workspace grant (%s)",
    async (change) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let hold = true;
      // Only sockets opened by this final test use this relay. Approval is held after command hydration.
      stack.built.deviceHub.setWorkspaceMcp(() => ({
        offer: () => null,
        capabilities() {},
        close() {},
        dispatchWorkspaceMcp() {},
        retire() {},
        async grant(cmd) {
          if (cmd.kind === "prompt" && hold) {
            hold = false;
            entered.resolve();
            await release.promise;
          }
          return undefined;
        },
      }));
      const paired = await pairDevice(stack, deliveryOwner, `Held ${change}`);
      const { device, projectId } = await connectWithProject(stack, deliveryOwner, paired.token, {
        localId: `lp_held_${change}`,
        name: `Held ${change}`,
      });
      try {
        await optIn(device, paired.deviceId, true);
        const s = await startSession(deliveryOwner, device, projectId, { permissionMode: "acceptEdits" });
        const request = prompt(deliveryOwner, s, "Recheck after grant");
        await entered.promise;
        const row = await su.query(
          "select id from app.work_prompts where work_session_id=$1 and status='dispatched'",
          [s],
        );
        const id = row.rows[0].id as string;
        await su.query(`update app.devices set runtime_info = $2::jsonb where id=$1`, [
          paired.deviceId,
          JSON.stringify([
            {
              id: "claude-code",
              installed: true,
              version: "9.9.9",
              loggedIn: true,
              capabilities: {
                supportsImages: true,
                supportsResume: true,
                supportsSteer: false,
                supportsPermissionModes: change === "lower" ? ["plan"] : [],
              },
            },
          ]),
        ]);
        release.resolve();
        expect(await request).toBe(id);
        if (change === "deny") {
          await eventually(
            async () =>
              device.pending("prompt").length > 0 ||
              (await auditOf("work_prompt.refused", { promptId: id })).length > 0,
          );
          expect(device.pending("prompt")).toEqual([]);
          await idle(s);
          expect((await auditOf("work_prompt.refused", { promptId: id }))[0]).toMatchObject({
            result: "denied",
            user_id: deliveryOwnerId,
            device_id: paired.deviceId,
            session_id: s,
            metadata: { reason: "mode_not_allowed" },
          });
          await su.query("update app.devices set runtime_info='[]' where id=$1", [paired.deviceId]);
          const next = await prompt(deliveryOwner, s, "Next eligible");
          const cmd = await device.command("prompt", s);
          expect(cmd.payload.promptId).toBe(next);
          finish(device, cmd);
        } else {
          const cmd = await device.command("prompt", s);
          expect(cmd.payload).toMatchObject({ promptId: id, permissionMode: "plan" });
          const saved = await su.query(
            `select p.permission_mode,c.payload->>'permissionMode' as queued_mode from app.work_prompts p
              join app.device_commands c on c.payload->>'promptId'=p.id::text where p.id=$1 and c.id=$2`,
            [id, cmd.id],
          );
          expect(saved.rows[0]).toEqual({ permission_mode: "plan", queued_mode: "plan" });
          expect((await auditOf("work_prompt.mode_lowered", { promptId: id }))[0]).toMatchObject({
            user_id: deliveryOwnerId,
            device_id: paired.deviceId,
            session_id: s,
            metadata: { requestedMode: "acceptEdits", effectiveMode: "plan" },
          });
          finish(device, cmd);
        }
        await idle(s);
      } finally {
        release.resolve();
        await device.close();
      }
    },
  );
});
