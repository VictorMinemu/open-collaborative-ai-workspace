import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, MeResponse } from "@ocw/contracts";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { grantSessionActions } from "../../testing-work-session-core";
import { connectWithProject, invite, pairDevice, startSession } from "../../testing-workzone";

let stack: TestStack;
let sql: pg.Client;
let admin: TestClient;
let owner: TestClient;
let ownerId: string;
let organizationId: string;
let handle: string;
let device: FakeDevice;
let projectId: string;

beforeAll(async () => {
  stack = await startTestStack();
  sql = new pg.Client({ connectionString: stack.db.superuserUrl });
  await sql.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Administrator",
    email: "admin@example.test",
    password: "a-test-only-password",
    orgName: "Authority fixtures",
  });
  expect(setup.status).toBe(200);
  ({ client: owner, userId: ownerId } = await invite(
    stack,
    admin,
    "owner@example.test",
    "Owner",
    "developer",
  ));
  organizationId = MeResponse.parse((await owner.request("GET", "/api/v1/me")).body).organization.id;
  await grantSessionActions(admin, ownerId, [G.QUEUE]);
  const paired = await pairDevice(stack, owner, "Fixture");
  handle = paired.token;
  ({ device, projectId } = await connectWithProject(
    stack,
    owner,
    paired.token,
    { localId: "lp_events", name: "Events" },
    { codexLoggedIn: true },
  ));
}, 180_000);

afterAll(async () => {
  await device?.close();
  await sql?.end();
  await stack?.stop();
});

async function applied(peer = device) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}

// A session that one case leaves comes back with the next connection (ADR-0210), and its start, which nobody answers
// here, would hold one of the computer's places.
afterEach(async () => {
  await sql.query(
    "update app.work_sessions set status='completed' where status not in ('failed','archived')",
  );
});

async function reopen(sessions?: string[]) {
  const seq = device.seq;
  await device.close();
  device = await FakeDevice.connect(stack.baseUrl, handle, sessions, { codexLoggedIn: true });
  device.seq = seq;
  await applied();
}

async function prompt(id: string, queue = false) {
  const sent = await owner.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
    operationId: randomUUID(),
    body: "Synthetic turn",
    ...(queue ? { requestedMode: "queue" } : {}),
  });
  expect(sent.status).toBe(200);
  if (queue) return;
  const cmd = await device.command("prompt", id);
  device.ack(cmd.id);
  device.event(id, { type: "prompt.started", promptId: cmd.payload.promptId });
  await applied();
  return String(cmd.payload.promptId);
}

async function ask(id: string, tool = "Edit", browser?: Record<string, unknown>) {
  const approvalId = randomUUID();
  device.event(id, {
    type: "approval.requested",
    approvalId,
    tool,
    summary: "Synthetic operation",
    paths: [],
    ...(browser ? { browser } : {}),
  });
  await applied();
  return approvalId;
}
async function request() {
  const id = await startSession(owner, device, projectId);
  const promptId = await prompt(id);
  const approvalId = await ask(id);
  expect(await approval(approvalId)).toMatchObject({ status: "pending", device_generation: 1 });
  return { id, promptId, approvalId };
}
async function approval(approvalId: string) {
  return (
    await sql.query(
      "select status, decision, decided_by, decision_command_id,device_generation from app.work_approvals where id=$1",
      [approvalId],
    )
  ).rows[0];
}
async function decide(id: string, approvalId: string, decision = "session") {
  return (await owner.request("POST", `/api/v1/work-sessions/${id}/approvals/${approvalId}`, { decision }))
    .status;
}
async function answer(id: string, approvalId: string) {
  const c = await device.command("approval.resolve", id);
  expect(c.payload).toMatchObject({ approvalId, decision: "once" });
  device.ack(c.id);
  device.event(id, { type: "approval.resolved", approvalId, decision: "once" });
  await applied();
  return c;
}
async function grant() {
  const r = await request();
  expect(await decide(r.id, r.approvalId)).toBe(200);
  const c = await answer(r.id, r.approvalId);
  expect(await approval(r.approvalId)).toMatchObject({
    decision: "session",
    decided_by: ownerId,
    decision_command_id: c.id,
  });
  return r;
}
async function passDeadline(approvalId: string) {
  await sql.query(
    "update app.work_approvals set deadline=clock_timestamp()-interval '1 second' where id=$1",
    [approvalId],
  );
}
async function sweep() {
  const { db, jobs } = stack.built.core;
  await db.withTenant({ organizationId, userId: null }, (tx) =>
    jobs.sendInTx(tx, "work_session.approval_scan", {}),
  );
  expect(await jobs.drain("work_session.approval_scan")).toBeGreaterThan(0);
}
async function retirements(id: string) {
  return (
    await sql.query(
      "select command_id,device_generation,confirmed_at from app.work_session_retirements where work_session_id=$1",
      [id],
    )
  ).rows;
}
async function commandCount(id: string, kind: string) {
  return (
    await sql.query(
      "select count(*)::int as n from app.device_commands where work_session_id=$1 and kind=$2",
      [id, kind],
    )
  ).rows[0].n;
}
async function session(id: string) {
  const r = await owner.request("GET", `/api/v1/work-sessions/${id}`);
  expect(r.status).toBe(200);
  return r.body!.session as { status: string };
}

it("approving after deadline fails even if the timeout frame is lost", async () => {
  const { id, approvalId } = await request();
  await passDeadline(approvalId);
  expect(await decide(id, approvalId)).toBe(409);
  expect(await approval(approvalId)).toMatchObject({
    status: "expired",
    decision: "expired",
    decided_by: null,
  });
  expect(await commandCount(id, "approval.resolve")).toBe(0);
  expect((await session(id)).status).toBe("running");
  device.event(id, { type: "approval.resolved", approvalId, decision: "once" });
  await applied();
  expect(
    (
      await sql.query(
        "select count(*)::int n from app.stream_events where stream_id=$1 and payload->'event'->>'approvalId'=$2 and payload->'event'->>'type'='approval.resolved'",
        [`ws:${id}`, approvalId],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("sweeps untouched deadlines once and preserves a still-live decision on the same attempt", async () => {
  const { id, approvalId } = await request();
  const other = await ask(id, "Read");
  await passDeadline(approvalId);
  await sweep();
  await sweep();
  expect(await approval(approvalId)).toMatchObject({ status: "expired" });
  expect(await approval(other)).toMatchObject({ status: "pending" });
  expect((await session(id)).status).toBe("waiting_approval");
  expect(await decide(id, other, "once")).toBe(200);
  await answer(id, other);
});

it("authorizes each exact repeat once for the original actor and keeps other sessions and tools independent", async () => {
  const { id, approvalId } = await grant();
  const repeat = await ask(id);
  const c = await answer(id, repeat);
  expect(await approval(repeat)).toMatchObject({
    decision: "once",
    decided_by: ownerId,
    decision_command_id: c.id,
  });
  expect(
    (
      await sql.query(
        "select count(*)::int n from app.work_session_allowances where work_session_id=$1 and approval_id=$2 and revoked_at is null",
        [id, approvalId],
      )
    ).rows[0].n,
  ).toBe(1);
  expect(await approval(await ask(id, "Read"))).toMatchObject({ status: "pending" });
  await request();
});

it("keeps a current decision on a live reconnect, expires it on a confirmed restart", async () => {
  const { id, approvalId } = await request();
  await reopen([id]);
  expect(await approval(approvalId)).toMatchObject({ status: "pending" });
  await reopen([]);
  expect(await approval(approvalId)).toMatchObject({ status: "expired" });
  expect(await decide(id, approvalId)).toBe(409);
  expect(await commandCount(id, "approval.resolve")).toBe(0);
});

for (const tool of [null, "Edit"]) {
  it(`a live approval is retired even when READ survives (${tool ?? "APPROVE"})`, async () => {
    const { id, approvalId, promptId } = await grant();
    if (tool) {
      device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 0, outputTokens: 0 } });
      await applied();
      expect((await session(id)).status).toBe("idle");
    } else {
      await prompt(id, true);
    }
    const rule = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: ownerId,
      permission: G.APPROVE,
      ...(tool ? { tool } : {}),
      effect: "deny",
    });
    expect(rule.status).toBe(200);
    let fresh: string | undefined;
    try {
      expect(await retirements(id)).toEqual([
        { command_id: expect.any(String), device_generation: 1, confirmed_at: null },
      ]);
      const stop = await device.command("session.stop", id);
      expect(stop.payload).toMatchObject({ retireApprovalGeneration: 1 });
      expect(
        (
          await sql.query(
            "select revoked_at,retirement_command_id from app.work_session_allowances where approval_id=$1",
            [approvalId],
          )
        ).rows[0],
      ).toEqual({ revoked_at: expect.any(Date), retirement_command_id: stop.id });
      expect((await session(id)).status).not.toBe("archived");
      const approvals = await commandCount(id, "approval.resolve");
      const starts = await commandCount(id, "session.start");
      await reopen([id]);
      const retry = await device.command("session.stop", id);
      expect(retry.id).toBe(stop.id);
      device.ack(retry.id);
      device.send({
        type: "ack",
        commandId: retry.id,
        ok: true,
        retired: { sessionId: id, deviceGeneration: 2 },
      });
      device.send({
        type: "ack",
        commandId: retry.id,
        ok: true,
        retired: { sessionId: randomUUID(), deviceGeneration: 1 },
      });
      await applied();
      await ask(id);
      expect(await commandCount(id, "approval.resolve")).toBe(approvals);
      expect(await commandCount(id, "session.start")).toBe(starts);
      expect((await retirements(id))[0].confirmed_at).toBeNull();
      await reopen();
      expect((await retirements(id))[0].confirmed_at).toBeNull();
      if (tool) await reopen([]);
      else {
        const again = await device.command("session.stop", id);
        expect(again.id).toBe(stop.id);
        device.send({
          type: "ack",
          commandId: stop.id,
          ok: true,
          retired: { sessionId: id, deviceGeneration: 1 },
        });
        await applied();
      }
      const restart = await device.command("session.start", id);
      expect(restart.payload).not.toHaveProperty("resumeRuntimeSessionId");
      expect((await retirements(id))[0].confirmed_at).toBeInstanceOf(Date);
      expect(await commandCount(id, "session.stop")).toBe(1);
      if (!tool)
        expect(
          (
            await sql.query(
              "select count(*)::int n from app.work_prompts where work_session_id=$1 and status='queued'",
              [id],
            )
          ).rows[0].n,
        ).toBe(1);
      expect((await session(id)).status).toBe("provisioning");
      device.ack(restart.id);
      device.event(id, {
        type: "session.started",
        runtime: "claude-code",
        runtimeSessionId: randomUUID(),
        model: "claude-opus-5-5",
        permissionMode: "default",
      });
      device.event(id, { type: "session.state", status: "idle" });
      await applied();
      if (tool) await prompt(id);
      else {
        const next = await device.command("prompt", id);
        device.ack(next.id);
        device.event(id, { type: "prompt.started", promptId: next.payload.promptId });
        await applied();
      }
      fresh = await ask(id);
      expect(await approval(fresh)).toMatchObject({ status: "pending", decision: null });
      expect(await decide(id, fresh, "once")).toBe(403);
      expect(await commandCount(id, "approval.resolve")).toBe(approvals);
    } finally {
      expect((await admin.request("DELETE", `/api/v1/permission-rules/${rule.body!.id}`)).status).toBe(200);
    }
    expect(await decide(id, fresh, "once")).toBe(200);
    await answer(id, fresh);
  });
}

it("does not repeat an unacknowledged decision beyond the server deadline", async () => {
  const { id, approvalId } = await request();
  expect(await decide(id, approvalId, "once")).toBe(200);
  const command = await device.command("approval.resolve", id);
  await passDeadline(approvalId);
  await reopen([id]);
  expect(device.pending("approval.resolve").some((c) => c.id === command.id)).toBe(false);
  expect(
    (await sql.query("select status from app.device_commands where id=$1", [command.id])).rows[0].status,
  ).toBe("failed");
  expect((await session(id)).status).toBe("running");
});

it("retires a legacy cached runtime once, leaves waiting work in the cloud and starts clean", async () => {
  const id = await startSession(owner, device, projectId);
  await applied();
  const previous = randomUUID();
  await sql.query(
    `insert into app.work_approvals(id,organization_id,work_session_id,request,status,decision,decided_by,decided_at)
   values($1,$2,$3,$4,'approved','session',$5,now())`,
    [previous, organizationId, id, { tool: "Read", paths: [], summary: "Legacy" }, ownerId],
  );
  await sweep();
  await sweep();
  const stop = await device.command("session.stop", id);
  expect(stop.payload.retireApprovalGeneration).toBe(1);
  expect(await commandCount(id, "session.stop")).toBe(1);
  device.event(id, { type: "session.state", status: "completed" });
  await applied();
  expect((await session(id)).status).not.toBe("completed");
  // A pre-upgrade start whose receipt was lost must not become the replacement launch.
  const stale = (
    await sql.query(
      `update app.device_commands set status='sent',acked_at=null,
      payload=payload||jsonb_build_object('resumeRuntimeSessionId','legacy')
      where work_session_id=$1 and kind='session.start' returning id`,
      [id],
    )
  ).rows[0].id;
  await reopen([]);
  expect(
    (await sql.query("select status from app.device_commands where id=$1", [stale])).rows[0].status,
  ).toBe("failed");
  expect((await device.command("session.start", id)).payload).not.toHaveProperty("resumeRuntimeSessionId");
  expect((await retirements(id))[0].confirmed_at).toBeInstanceOf(Date);
  await sweep();
  expect(await commandCount(id, "session.stop")).toBe(1);
});

it("expires the pending attempt when its turn ends and rejects a delayed answer", async () => {
  const { id, approvalId, promptId } = await request();
  device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 0, outputTokens: 0 } });
  await applied();
  expect(await approval(approvalId)).toMatchObject({ status: "expired" });
  expect(await decide(id, approvalId)).toBe(409);
  expect(await commandCount(id, "approval.resolve")).toBe(0);
});
