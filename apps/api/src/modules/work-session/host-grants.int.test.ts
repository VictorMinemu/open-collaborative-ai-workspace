import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { setupAdmin } from "../../testing-dictation";
import { deviceBarrier, grantSessionActions, workSessionCore } from "../../testing-work-session-core";
import { errorCode, grantWorkHost, invite, settled, shareDevice } from "../../testing-workzone";

let stack: TestStack;
let core: Awaited<ReturnType<typeof workSessionCore>>;
let admin: TestClient;
let owner: TestClient;
let su: pg.Client;
let teamId: string;
let otherProject: string;
let generation: number;
const base = () => `/api/v1/devices/${core.deviceId}/work-host-grants`;
const start = (permissionMode = "default") =>
  core.requester.client.request("POST", "/api/v1/work-sessions", {
    projectId: core.projectId,
    operationId: randomUUID(),
    permissionMode,
    runtime: "claude-code",
    visibility: { kind: "project" },
    title: randomUUID(),
  });
const project = () => ({ kind: "project", projectId: core.projectId });
const team = () => ({ kind: "team", projectId: core.projectId, teamId });
const issue = (scope: object = project(), maxMode = "default") => ({
  scope,
  runtime: "claude-code",
  maxMode,
  keyGeneration: generation,
  expectedRevision: 0,
});
const remove = (id: string, expectedRevision = 1) =>
  owner.request("DELETE", `${base()}/${id}`, { keyGeneration: generation, expectedRevision });
async function grant(scope: object = project(), maxMode = "default") {
  const response = await owner.request("POST", base(), issue(scope, maxMode));
  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    id: expect.any(String),
    keyGeneration: generation,
    revision: 1,
    deviceId: core.deviceId,
    scope,
    maxMode,
    runtime: "claude-code",
  });
  return String(response.body!.id);
}
async function pending() {
  const result = await start();
  expect(result.status).toBe(202);
  expect(result.body).toMatchObject({ state: "pending" });
  const id = String(result.body!.sessionId);
  await deviceBarrier(core.device);
  expect(core.device.frames.some((f) => f.type === "command" && f.sessionId === id)).toBe(false);
  expect((await su.query("select id from app.work_sessions where id=$1", [id])).rows).toHaveLength(0);
  return result.body!;
}

beforeAll(async () => {
  stack = await startTestStack();
  admin = (await setupAdmin(stack)).client;
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  owner = (await invite(stack, admin, "host@example.test", "Fixture host", "developer")).client;
  core = await workSessionCore(stack, admin, su, owner);
  expect((await owner.request("PATCH", `/api/v1/devices/${core.deviceId}`, { shared: true })).status).toBe(
    200,
  );
  const {
    rows: [dev],
  } = await su.query("select key_generation from app.devices where id=$1", [core.deviceId]);
  generation = dev.key_generation;
  const {
    rows: [repo],
  } = await su.query('select local_id as "localId",name from app.projects where id=$1', [core.projectId]);
  const other = { localId: randomUUID(), name: "Other" };
  core.device.send({
    type: "projects.sync",
    projects: [repo, other].map((p) => ({ ...p, gitRemote: null, defaultBranch: "main" })),
  });
  await core.device.next((f) => f.type === "projects.ack");
  otherProject = (
    await su.query("select id from app.projects where device_id=$1 and local_id=$2", [
      core.deviceId,
      other.localId,
    ])
  ).rows[0].id;
  const dept = await admin.request("POST", "/api/v1/units", {
    kind: "department",
    name: "Test department",
    parentId: null,
  });
  const made = await admin.request("POST", "/api/v1/units", {
    kind: "team",
    name: "Team",
    parentId: dept.body!.id,
  });
  expect(made.status).toBe(200);
  teamId = String(made.body!.id);
  await settled(stack, core.organizationId);
}, 180_000);
afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

it("a project grant works once membership matches and stops on revoke", async () => {
  await pending();
  const other = await grant({ kind: "project", projectId: otherProject });
  await pending();
  expect((await owner.request("POST", base(), issue(team()))).status).toBe(404);
  await su.query(
    "insert into app.work_project_teams (organization_id, project_unit_id, team_unit_id, assigned_by) values ($1,$2,$3,$4)",
    [core.organizationId, core.unitId, teamId, core.host.userId],
  );
  const scoped = await grant(team());
  await pending();
  expect(
    (
      await admin.request("POST", `/api/v1/units/${teamId}/members`, {
        userId: core.requester.userId,
        role: "member",
      })
    ).status,
  ).toBe(200);
  const response = await start();
  expect(response.status).toBe(200);
  const id = String(response.body!.id);
  const launch = await core.device.command("session.start", id);
  core.device.ack(launch.id);
  await deviceBarrier(core.device);
  const { rows } = await su.query(
    "select grant_id,grant_revision,requester_id from app.work_session_admissions where session_id=$1",
    [id],
  );
  expect(rows).toEqual([{ grant_id: scoped, grant_revision: 1, requester_id: core.requester.userId }]);
  expect((await remove(scoped, 2)).status).toBe(409);
  expect((await remove(scoped)).status).toBe(200);
  await pending();
  const listed = await owner.request("GET", base());
  expect(listed.status).toBe(200);
  expect(listed.body).toEqual({
    keyGeneration: generation,
    grants: [expect.objectContaining({ id: other })],
  });
  expect((await remove(other)).status).toBe(200);
  const audit = await su.query(
    "select action,actor_id,device_id from app.audit_events where resource_id=$1 order by occurred_at",
    [scoped],
  );
  expect(audit.rows).toEqual(
    ["work_host_grant.created", "work_host_grant.revoked"].map((action) => ({
      action,
      actor_id: core.host.userId,
      device_id: core.deviceId,
    })),
  );
});

it("requires a verified current owner, precise scope and immutable revision", async () => {
  const id = await grant(project(), "plan");
  await pending();
  for (const user of [admin, core.requester.client, core.teammate.client, core.outsider.client]) {
    expect((await user.request("GET", base())).status).toBe(404);
    expect((await user.request("POST", base(), issue())).status).toBe(404);
    expect(
      (await user.request("DELETE", `${base()}/${id}`, { expectedRevision: 1, keyGeneration: generation }))
        .status,
    ).toBe(404);
  }
  for (const wrong of [
    { ...issue(), scope: { ...project(), teamId } },
    { ...issue(), scope: { kind: "team", teamId } },
    { ...issue(), ownerUserId: core.host.userId },
    { ...issue(), expectedRevision: 1 },
    { ...issue(), grantId: id },
    { ...issue(), keyGeneration: undefined },
  ])
    expect((await owner.request("POST", base(), wrong)).status).toBe(400);
  expect((await owner.request("POST", base(), issue())).status).toBe(409);
  expect((await owner.request("POST", base(), { ...issue(), keyGeneration: generation + 1 })).status).toBe(
    409,
  );
  expect(
    (await owner.request("DELETE", `${base()}/${id}`, { keyGeneration: generation + 1, expectedRevision: 1 }))
      .status,
  ).toBe(409);
  const results = await Promise.all([remove(id), remove(id)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
  expect(
    (
      await su.query(
        "select id from app.audit_events where action='work_host_grant.revoked' and resource_id=$1",
        [id],
      )
    ).rowCount,
  ).toBe(1);
});

it("keeps a prior generation out of current owner controls", async () => {
  const id = await grant();
  await deviceBarrier(core.device);
  await core.device.close();
  await su.query("update app.devices set key_generation=key_generation+1 where id=$1", [core.deviceId]);
  try {
    const fresh = await owner.request("GET", base());
    expect(fresh.status).toBe(200);
    expect(fresh.body).toEqual({ keyGeneration: generation + 1, grants: [] });
    expect((await owner.request("POST", base(), issue())).status).toBe(409);
    expect((await remove(id)).status).toBe(409);
  } finally {
    await su.query("update app.devices set key_generation=$2 where id=$1", [core.deviceId, generation]);
    core.device = await FakeDevice.connect(stack.baseUrl, core.token, undefined, { steer: 1 });
  }
  expect((await remove(id)).status).toBe(200);
});

it("replacing a grant expires approvals and never revives the old session", async () => {
  const id = await grant();
  const response = await start();
  expect(response.status).toBe(200);
  const sessionId = String(response.body!.id);
  const peer = core.device;
  const launch = await peer.command("session.start", sessionId);
  peer.ack(launch.id);
  peer.event(sessionId, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  peer.event(sessionId, { type: "session.state", status: "idle" });
  await deviceBarrier(peer);
  const user = core.requester.client;
  const submit = await user.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
    body: "Needs review",
  });
  expect(submit.status).toBe(200);
  const cmd = await peer.command("prompt", sessionId);
  peer.ack(cmd.id);
  peer.event(sessionId, { type: "prompt.started", promptId: String(cmd.payload.promptId) });
  const approvalId = randomUUID();
  peer.event(sessionId, { type: "approval.requested", approvalId, tool: "Edit", summary: "Edit", paths: [] });
  peer.event(sessionId, { type: "session.state", status: "waiting_approval" });
  await deviceBarrier(peer);
  const state = async () =>
    (await su.query("select status from app.work_approvals where id=$1", [approvalId])).rows[0]?.status;
  expect(await state()).toBe("pending");
  const update = { ...issue(project(), "plan"), grantId: id, expectedRevision: 1 };
  const replacement = await owner.request("POST", base(), update);
  expect(replacement.status).toBe(200);
  expect(replacement.body!.id).not.toBe(id);
  expect(await state()).toBe("expired");
  expect((await owner.request("POST", base(), update)).status).toBe(404);
  const stop = await peer.command("session.stop", sessionId);
  peer.ack(stop.id);
  await deviceBarrier(peer);
  expect((await user.request("GET", `/api/v1/work-sessions/${sessionId}`)).status).toBe(200);
  await pending();
  expect((await remove(String(replacement.body!.id))).status).toBe(200);
});

it("revocation during private preparation wins without a host write", async () => {
  const row = await grantWorkHost(stack, owner, {
    deviceId: core.deviceId,
    projectId: core.projectId,
    runtime: "claude-code",
    maxMode: "default",
  });
  const handler = stack.built.deviceHub.sessionHandler!;
  const hydrate = handler.hydrateCommand!.bind(handler);
  const hold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const spy = vi.spyOn(handler, "hydrateCommand").mockImplementation(async (...args) => {
    const result = await hydrate(...args);
    if (args[1].kind === "session.start") {
      entered.resolve();
      await hold.promise;
    }
    return result;
  });
  try {
    const response = start();
    await entered.promise;
    const removed = remove(row.id);
    await eventually(
      async () =>
        (await su.query("select revoked_at from app.work_host_grants where id=$1", [row.id])).rows[0]
          ?.revoked_at,
    );
    hold.resolve();
    const sessionId = String((await response).body!.id);
    expect((await removed).status).toBe(200);
    await deviceBarrier(core.device);
    expect(
      core.device.frames.some(
        (f) => f.type === "command" && f.kind === "session.start" && f.sessionId === sessionId,
      ),
    ).toBe(false);
    const { rows } = await su.query(
      "select status,sent_at from app.device_commands where kind='session.start' and work_session_id=$1",
      [sessionId],
    );
    expect(rows).toEqual([{ status: "failed", sent_at: null }]);
  } finally {
    hold.resolve();
    spy.mockRestore();
  }
});

async function liveRemote(resumable = false) {
  if (resumable) await reattach([], true);
  const response = await start();
  expect(response.status).toBe(200);
  const id = String(response.body!.id);
  const cmd = await core.device.command("session.start", id);
  core.device.ack(cmd.id);
  core.device.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    ...(resumable ? { startCommandId: cmd.id, checkout: { kind: "commit", baseSha: "a".repeat(40) } } : {}),
  });
  core.device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(core.device);
  return id;
}

async function reattach(alive: string[], recovery = false) {
  await core.device.close();
  core.device = await FakeDevice.connect(stack.baseUrl, core.token, alive, { steer: 1, recovery });
  await deviceBarrier(core.device);
}

it("old remote history is readable while a fresh launch waits", async () => {
  const prior = await grant();
  // Host approval alone cannot restore a provider thread. The signed peer also
  // needs the original checkout observation and current resume capability.
  // The rest of this suite models a legacy peer without checkout claims.
  onTestFinished(() => reattach([]));
  const id = await liveRemote(true);
  const user = core.requester.client;
  const path = `/api/v1/work-sessions/${id}`;
  // This session represents a durable row from before host admission existed.
  await su.query("delete from app.work_session_admissions where session_id=$1", [id]);
  expect((await remove(prior)).status).toBe(200);
  const launches = async () =>
    (
      await su.query("select id from app.device_commands where kind='session.start' and work_session_id=$1", [
        id,
      ])
    ).rows;
  const receipts = async () =>
    (
      await su.query(
        "select id,state,revision,grant_id from app.work_session_admissions where session_id=$1",
        [id],
      )
    ).rows;
  expect(await receipts()).toEqual([]);
  expect((await user.request("GET", path)).status).toBe(200);
  expect(await receipts()).toEqual([]);
  await reattach([], true);
  expect((await user.request("GET", path)).status).toBe(200);
  expect(await launches()).toHaveLength(1);
  expect(core.device.frames.some((f) => f.type === "command" && f.sessionId === id)).toBe(false);
  expect(await receipts()).toEqual([
    { id: expect.any(String), state: "pending", revision: 1, grant_id: null },
  ]);
  const [request] = await receipts();
  expect((await user.request("POST", `${path}/prompts`, { body: "Wait for review" })).status).toBe(409);
  expect((await su.query("select id from app.work_prompts where work_session_id=$1", [id])).rows).toEqual([]);
  const reviews = await owner.request("GET", "/api/v1/work-admissions");
  expect(reviews.body!.requests).toContainEqual(
    expect.objectContaining({
      requestId: request.id,
      projectId: core.projectId,
      deviceId: core.deviceId,
      requesterId: core.requester.userId,
    }),
  );
  expect(JSON.stringify(reviews.body)).not.toContain(id);
  const accept = () =>
    owner.request("POST", `/api/v1/work-admissions/${request.id}/decision`, {
      decision: "accept",
      expectedRevision: 1,
    });
  expect((await accept()).status).toBe(200);
  expect(await receipts()).toEqual([{ id: request.id, state: "activated", revision: 4, grant_id: null }]);
  const restarted = await core.device.command("session.start", id);
  expect(restarted.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
  core.device.ack(restarted.id);
  await deviceBarrier(core.device);
  expect((await accept()).status).toBe(200);
  expect(await launches()).toHaveLength(2);
  await reattach([], true);
  const valid = await core.device.command("session.start", id);
  expect(valid.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
  expect(valid.id).not.toBe(restarted.id);
  core.device.ack(valid.id);
  await deviceBarrier(core.device);
  expect(await launches()).toHaveLength(3);
  expect(await receipts()).toEqual([{ id: request.id, state: "activated", revision: 4, grant_id: null }]);
});

it("revocation keeps history readable and a replacement never authorizes the old session", async () => {
  const original = await grant();
  const id = await liveRemote();
  expect((await remove(original)).status).toBe(200);
  const replacement = await grant();
  try {
    const path = `/api/v1/work-sessions/${id}`;
    const user = core.requester.client;
    expect((await user.request("GET", path)).status).toBe(200);
    expect((await user.request("POST", `${path}/prompts`, { body: "Try again" })).status).toBe(409);
    expect((await su.query("select id from app.work_prompts where work_session_id=$1", [id])).rows).toEqual(
      [],
    );
    await reattach([]);
    expect(
      core.device.frames.some((f) => f.type === "command" && f.sessionId === id && f.kind !== "session.stop"),
    ).toBe(false);
    expect(
      (await su.query("select grant_id from app.work_session_admissions where session_id=$1", [id])).rows,
    ).toEqual([{ grant_id: original }]);
  } finally {
    expect((await remove(replacement)).status).toBe(200);
  }
});

it("the host's mode ceiling survives reconfiguration and a different authorized human can still prompt", async () => {
  await shareDevice(owner, core.deviceId, core.requester.userId, "acceptEdits");
  const permitted = await grant();
  const id = await liveRemote();
  const path = `/api/v1/work-sessions/${id}`;
  try {
    const higher = await core.requester.client.request("PATCH", `${path}/settings`, {
      permissionMode: "acceptEdits",
    });
    expect(higher.status).toBe(409);
    expect(errorCode(higher)).toBe("host_admission_required");
    expect((await su.query("select permission_mode from app.work_sessions where id=$1", [id])).rows).toEqual([
      { permission_mode: "default" },
    ]);
    await su.query(
      "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
      [core.organizationId, core.requester.userId],
    );
    const later = await core.teammate.client.request("POST", `${path}/prompts`, {
      body: "Check remaining work",
    });
    expect(later.status).toBe(200);
    const prompt = await core.device.command("prompt", id);
    expect(prompt.payload.promptId).toBe(later.body!.id);
    core.device.ack(prompt.id);
    await deviceBarrier(core.device);
  } finally {
    await su.query("update app.org_members set deactivated_at=null where organization_id=$1 and user_id=$2", [
      core.organizationId,
      core.requester.userId,
    ]);
    expect((await remove(permitted)).status).toBe(200);
  }
});

it("a terminal legacy session requests owner review without storing an attempted instruction", async () => {
  const prior = await grant();
  const id = await liveRemote();
  await su.query("update app.work_sessions set status='completed' where id=$1", [id]);
  await su.query("delete from app.work_session_admissions where session_id=$1", [id]);
  expect((await remove(prior)).status).toBe(200);
  for (const [organizationId, userId] of [
    [core.foreignOrg, core.outsider.userId],
    [core.organizationId, core.denied.userId],
  ] as const) {
    await stack.built.core.db.withTenant({ organizationId, userId }, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`select * from app.work_session_consent(${id}::uuid,${core.requester.userId}::uuid)`,
          )
        ).rows,
      ).toEqual([]);
      expect((await tx.execute(sql`select * from app.request_work_reattachment(${id}::uuid)`)).rows).toEqual(
        [],
      );
      expect(
        (
          await tx.execute(
            sql`select * from app.work_revoked_grant_sessions(${core.deviceId}::uuid,${prior}::uuid,1)`,
          )
        ).rows,
      ).toEqual([]);
    });
  }
  const user = core.requester.client;
  const path = `/api/v1/work-sessions/${id}/prompts`;
  const tryPrompt = () => user.request("POST", path, { body: "No queue before review" });
  for (const response of await Promise.all([tryPrompt(), tryPrompt()])) expect(response.status).toBe(409);
  const { rows } = await su.query(
    "select id,state,intent,first_prompt_id from app.work_session_admissions where session_id=$1",
    [id],
  );
  expect(rows).toEqual([
    { id: expect.any(String), state: "pending", intent: { _reattach: true }, first_prompt_id: null },
  ]);
  expect((await su.query("select id from app.work_prompts where work_session_id=$1", [id])).rows).toEqual([]);
  expect(
    (
      await owner.request("POST", `/api/v1/work-admissions/${rows[0].id}/decision`, {
        decision: "reject",
        expectedRevision: 1,
      })
    ).status,
  ).toBe(200);
  expect((await tryPrompt()).status).toBe(409);
  expect(
    (await su.query("select state,intent from app.work_session_admissions where session_id=$1", [id])).rows,
  ).toEqual([{ state: "rejected", intent: null }]);
});

it("keeps one late real receipt on a legacy turn without redelivery", async () => {
  const prior = await grant();
  const id = await liveRemote();
  const user = core.requester.client;
  expect(
    (await user.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "In flight" })).status,
  ).toBe(200);
  const issued = await core.device.command("prompt", id);
  await deviceBarrier(core.device);
  await su.query("delete from app.work_session_admissions where session_id=$1", [id]);
  expect((await remove(prior)).status).toBe(200);
  await reattach([id]);
  const actual = async () =>
    (await su.query("select status,error from app.device_commands where id=$1", [issued.id])).rows;
  expect(await actual()).toEqual([{ status: "sent", error: "access_revoked" }]);
  expect(
    core.device.frames.some((f) => f.type === "command" && f.sessionId === id && f.kind === "prompt"),
  ).toBe(false);
  core.device.ack(issued.id);
  core.device.ack(issued.id, false, "duplicate");
  await deviceBarrier(core.device);
  expect(await actual()).toEqual([{ status: "acked", error: null }]);
});

it("a scope withdrawn before a settings write blocks it and still allows the stop", async () => {
  const prior = await grant();
  const id = await liveRemote();
  const hub = stack.built.deviceHub;
  const write = hub.withCurrentSocket.bind(hub);
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const spy = vi.spyOn(hub, "withCurrentSocket").mockImplementation(async (...args) => {
    if (args[3]?.workSessionId === id && args[3].kind === "session.configure") {
      entered.resolve();
      await held.promise;
    }
    return write(...args);
  });
  try {
    const setting = core.requester.client.request("PATCH", `/api/v1/work-sessions/${id}/settings`, {
      permissionMode: "plan",
    });
    await entered.promise;
    const removed = remove(prior);
    await eventually(
      async () =>
        (await su.query("select revoked_at from app.work_host_grants where id=$1", [prior])).rows[0]
          ?.revoked_at,
    );
    held.resolve();
    expect((await setting).status).toBe(200);
    expect((await removed).status).toBe(200);
    const stop = await core.device.command("session.stop", id);
    core.device.ack(stop.id);
    await deviceBarrier(core.device);
    expect(
      core.device.frames.some(
        (f) => f.type === "command" && f.sessionId === id && f.kind === "session.configure",
      ),
    ).toBe(false);
    expect(
      (
        await su.query(
          "select status,error,sent_at from app.device_commands where work_session_id=$1 and kind='session.configure'",
          [id],
        )
      ).rows,
    ).toEqual([{ status: "failed", error: "access_revoked", sent_at: null }]);
  } finally {
    held.resolve();
    spy.mockRestore();
  }
});

it("refuses a queued author who left and releases the next eligible human", async () => {
  const scoped = await grant();
  const id = await liveRemote();
  const send = (as: TestClient) =>
    as.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: randomUUID() });
  try {
    const first = await send(core.teammate.client);
    expect(first.status).toBe(200);
    const cmd = await core.device.command("prompt", id);
    core.device.ack(cmd.id);
    await deviceBarrier(core.device);
    await grantSessionActions(admin, core.requester.userId, [G.QUEUE], core.unitId);
    const departed = await send(core.requester.client);
    const last = await send(core.teammate.client);
    expect([departed.status, last.status]).toEqual([200, 200]);
    await su.query(
      "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
      [core.organizationId, core.requester.userId],
    );
    core.device.emitTurn(id, { promptId: String(cmd.payload.promptId), text: "Completed" });
    await deviceBarrier(core.device);
    expect(
      (await su.query("select status from app.work_prompts where id=$1", [departed.body!.id])).rows,
    ).toEqual([{ status: "failed" }]);
    const next = await core.device.command("prompt", id);
    expect(next.payload.promptId).toBe(last.body!.id);
    core.device.ack(next.id);
    await deviceBarrier(core.device);
  } finally {
    await su.query("update app.org_members set deactivated_at=null where organization_id=$1 and user_id=$2", [
      core.organizationId,
      core.requester.userId,
    ]);
    expect((await remove(scoped)).status).toBe(200);
  }
});

it.each(["alive", "omitted"] as const)(
  "a newer %s inventory never inherits a missing-runtime launch",
  async (inventory) => {
    const prior = await grant();
    const id = await liveRemote();
    await su.query("delete from app.work_session_admissions where session_id=$1", [id]);
    expect((await remove(prior)).status).toBe(200);
    await reattach([]);
    const [request] = (await su.query("select id from app.work_session_admissions where session_id=$1", [id]))
      .rows;
    await core.device.close();
    core.device = await FakeDevice.connect(
      stack.baseUrl,
      core.token,
      inventory === "alive" ? [id] : undefined,
      { steer: 1 },
    );
    await deviceBarrier(core.device);
    expect(
      (
        await owner.request("POST", `/api/v1/work-admissions/${request.id}/decision`, {
          decision: "accept",
          expectedRevision: 1,
        })
      ).status,
    ).toBe(200);
    await deviceBarrier(core.device);
    expect(
      (await su.query("select state from app.work_session_admissions where session_id=$1", [id])).rows,
    ).toEqual([{ state: "activated" }]);
    expect(
      (
        await su.query(
          "select id from app.device_commands where work_session_id=$1 and kind='session.start'",
          [id],
        )
      ).rows,
    ).toHaveLength(1);
    if (inventory === "alive") {
      const sent = await core.requester.client.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
        body: "Continue safely",
      });
      expect(sent.status).toBe(200);
      const prompt = await core.device.command("prompt", id);
      expect(prompt.payload.promptId).toBe(sent.body!.id);
      core.device.ack(prompt.id);
      await deviceBarrier(core.device);
    }
  },
);
