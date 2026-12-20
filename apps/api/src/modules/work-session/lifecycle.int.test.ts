import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, WorkSessionDetail } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { deviceBarrier, grantSessionActions, workSessionCore } from "../../testing-work-session-core";
import { invite, shareDevice } from "../../testing-workzone";

let world: Awaited<ReturnType<typeof workSessionCore>>;
let stack: TestStack;
let sql: pg.Client;
let peer: FakeDevice;

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
  stack = await startTestStack();
  const admin = new TestClient(stack.baseUrl);
  expect(
    (
      await admin.request("POST", "/api/v1/setup", {
        token: TEST_SETUP_TOKEN,
        name: "Admin",
        email: "lifecycle@example.test",
        password: "only-for-this-fixture",
        orgName: "Lifecycle",
      })
    ).status,
  ).toBe(200);
  sql = new pg.Client({ connectionString: stack.db.superuserUrl });
  await sql.connect();
  const host = await invite(stack, admin, "host@example.test", "Host", "developer");
  world = await workSessionCore(stack, admin, sql, host.client);
  peer = world.device;
  await shareDevice(host.client, world.deviceId, world.requester.userId);
  await grantSessionActions(
    admin,
    world.requester.userId,
    [G.PROMPT, G.QUEUE, G.APPROVE, G.DIFF_VIEW],
    world.unitId,
  );
}, 180_000);

afterAll(async () => {
  await peer?.close();
  await sql?.end();
  await stack?.stop();
  vi.unstubAllEnvs();
});

const path = (id: string) => `/api/v1/work-sessions/${id}`;
async function detail(id: string) {
  const result = await world.requester.client.request("GET", path(id));
  expect(result.status).toBe(200);
  return WorkSessionDetail.parse(result.body);
}
async function row(id: string) {
  return (
    await sql.query(
      `select status,offline_since,completed_at,settled_at,last_local_seq,
 (select count(*)::int from app.stream_events where stream_id='ws:'||$1::text and payload->'event'->>'type'='session.state') as states,
 (select count(*)::int from pgboss.job where name='work_session.summarize' and data->>'workSessionId'=$1::text) as summaries
 from app.work_sessions where id=$1::uuid`,
      [id],
    )
  ).rows[0];
}
async function submit(id: string) {
  return world.requester.client.request("POST", `${path(id)}/prompts`, {
    operationId: randomUUID(),
    body: "Fixture turn",
  });
}
async function launch(id: string) {
  const start = await peer.command("session.start", id);
  peer.ack(start.id);
  peer.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  peer.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(peer);
}
async function activated() {
  const { requester, host, projectId, outsider } = world;
  const response = await requester.client.request("POST", "/api/v1/work-sessions", {
    operationId: randomUUID(),
    projectId,
    runtime: "claude-code",
    title: "Lifecycle",
    visibility: { kind: "project" },
  });
  expect(response.status).toBe(202);
  const { requestId, sessionId } = response.body as { requestId: string; sessionId: string };
  expect(await row(sessionId)).toBeUndefined();
  peer.event(sessionId, { type: "session.state", status: "running" });
  await deviceBarrier(peer);
  expect(await row(sessionId)).toBeUndefined();
  const decision = `/api/v1/work-admissions/${requestId}/decision`;
  const body = { expectedRevision: 1, decision: "accept" };
  for (const person of [requester, outsider])
    expect((await person.client.request("POST", decision, body)).status).toBe(404);
  expect((await host.client.request("POST", decision, body)).status).toBe(200);
  expect((await row(sessionId)).status).toBe("provisioning");
  expect((await outsider.client.request("GET", path(sessionId))).status).toBe(404);
  await launch(sessionId);
  return sessionId;
}

it("the same draft reaches every valid branch and remains archived", async () => {
  const id = await activated();
  const { requester, projectId, deviceId } = world;
  const initial = (await detail(id)).session;
  expect(initial).toMatchObject({
    id,
    projectId,
    deviceId,
    status: "idle",
    runtime: "claude-code",
    model: null,
    permissionMode: "default",
    branch: "main",
  });
  const idle = await row(id);
  for (const status of ["host_offline", "running", "waiting_approval", "archived", "provisioning"]) {
    peer.event(id, { type: "session.state", status });
  }
  await deviceBarrier(peer);
  expect(await row(id)).toEqual(idle);
  // A repeated live state can earn a cursor receipt but never a second timeline entry.
  peer.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(peer);
  expect(await row(id)).toEqual({ ...idle, last_local_seq: String(peer.seq) });
  expect((await submit(id)).status).toBe(200);
  const cmd = await peer.command("prompt", id);
  peer.ack(cmd.id);
  peer.event(id, { type: "prompt.started", promptId: cmd.payload.promptId });
  await deviceBarrier(peer);
  expect((await row(id)).status).toBe("running");
  const approvalId = randomUUID();
  peer.event(id, { type: "approval.requested", approvalId, tool: "Edit", paths: [], summary: "Review" });
  await deviceBarrier(peer);
  expect((await row(id)).status).toBe("waiting_approval");
  const seq = peer.seq;
  await peer.close();
  await eventually(async () => (await row(id)).status === "host_offline");
  const parked = await row(id);
  expect(parked.offline_since).toBeInstanceOf(Date);
  expect((await detail(id)).session).toMatchObject({
    offlineSince: parked.offline_since.toISOString(),
    completedAt: null,
  });
  peer = await FakeDevice.connect(stack.baseUrl, world.token, [id], { steer: 1 });
  peer.seq = seq;
  await deviceBarrier(peer);
  expect(await row(id)).toMatchObject({ status: "waiting_approval", offline_since: null });
  peer.event(id, { type: "approval.resolved", approvalId, decision: "expired" });
  peer.event(id, {
    type: "prompt.completed",
    promptId: cmd.payload.promptId,
    usage: { inputTokens: 1, outputTokens: 1 },
  });
  await deviceBarrier(peer);
  expect((await row(id)).status).toBe("idle");
  expect((await requester.client.request("POST", `${path(id)}/settle`)).status).toBe(200);
  const settled = (await row(id)).settled_at;
  peer.event(id, { type: "session.state", status: "completed" });
  await deviceBarrier(peer);
  const end = await row(id);
  expect(end).toMatchObject({
    status: "completed",
    completed_at: expect.any(Date),
    settled_at: settled,
    summaries: 1,
  });
  expect((await detail(id)).session).toMatchObject({
    completedAt: end.completed_at.toISOString(),
    offlineSince: null,
  });
  for (const status of ["completed", "failed", "running", "waiting_approval", "idle"])
    peer.event(id, { type: "session.state", status });
  await deviceBarrier(peer);
  expect(await row(id)).toEqual(end);
  expect((await submit(id)).status).toBe(200);
  expect(await row(id)).toMatchObject({ status: "provisioning", completed_at: null });
  await launch(id);
  const again = await peer.command("prompt", id);
  peer.ack(again.id);
  peer.event(id, { type: "prompt.started", promptId: again.payload.promptId });
  peer.event(id, { type: "session.state", status: "failed" });
  await deviceBarrier(peer);
  const failed = await row(id);
  expect(failed).toMatchObject({ status: "failed", completed_at: null, settled_at: null });
  peer.event(id, { type: "session.state", status: "completed" });
  await deviceBarrier(peer);
  expect(await row(id)).toEqual(failed);
  for (const n of [1, 2])
    expect((await requester.client.request("POST", `${path(id)}/archive`)).status, String(n)).toBe(200);
  const archived = await row(id);
  expect(archived).toMatchObject({ status: "archived", offline_since: null });
  peer.event(id, { type: "session.state", status: "running" });
  peer.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  peer.event(id, {
    type: "approval.requested",
    approvalId: randomUUID(),
    tool: "Edit",
    paths: [],
    summary: "Review",
  });
  await deviceBarrier(peer);
  expect(await row(id)).toEqual(archived);
  expect((await submit(id)).status).toBe(409);
  expect(
    (
      await sql.query(
        "select 1 from app.audit_events where session_id=$1 and action='work_session.archived'",
        [id],
      )
    ).rows,
  ).toHaveLength(1);
}, 60000);

it("persists one completion time and no repeated effects across terminal frames", async () => {
  const id = await activated();
  peer.event(id, { type: "session.state", status: "completed" });
  await deviceBarrier(peer);
  const first = await row(id);
  expect(first.completed_at).toBeInstanceOf(Date);
  peer.event(id, { type: "session.state", status: "completed" });
  await deviceBarrier(peer);
  expect(await row(id)).toEqual(first);
  expect(first.summaries).toBe(1);
  expect(
    (
      await sql.query(
        "select 1 from app.audit_events where session_id=$1 and action='work_session.completed'",
        [id],
      )
    ).rows,
  ).toHaveLength(1);
});

it("closes a pending approval when archived and ignores late device decisions", async () => {
  const id = await activated();
  expect((await submit(id)).status).toBe(200);
  const cmd = await peer.command("prompt", id);
  peer.ack(cmd.id);
  peer.event(id, { type: "prompt.started", promptId: cmd.payload.promptId });
  const approvalId = randomUUID();
  peer.event(id, { type: "approval.requested", approvalId, tool: "Edit", paths: [], summary: "Review" });
  await deviceBarrier(peer);
  expect((await row(id)).status).toBe("waiting_approval");
  expect((await world.requester.client.request("POST", `${path(id)}/archive`)).status).toBe(200);
  const archived = await row(id);
  peer.event(id, { type: "approval.resolved", approvalId, decision: "once" });
  await deviceBarrier(peer);
  expect(await row(id)).toEqual(archived);
  expect((await detail(id)).approvals.find((a) => a.id === approvalId)?.status).toBe("expired");
});
