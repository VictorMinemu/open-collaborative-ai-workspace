import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, WorkPrompt } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
  workSessionCore,
} from "../../testing-work-session-core";
import { startSession } from "../../testing-workzone";

let stack: TestStack;
let admin: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Host",
    email: "queue-order@example.test",
    password: randomUUID(),
    orgName: "Queue order",
  });
  expect(setup.status).toBe(200);
  core = await workSessionCore(stack, admin, su);
});

afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

const start = () =>
  startSession(admin, core.device, core.projectId, { title: "Queue", visibility: { kind: "project" } });

const url = (id: string, pid: string) => `/api/v1/work-sessions/${id}/prompts/${pid}`;
async function running() {
  const id = await start();
  const first = await submitPrompt(admin, id);
  const cmd = await core.device.command("prompt", id);
  core.device.ack(cmd.id);
  core.device.event(id, { type: "prompt.started", promptId: first });
  await deviceBarrier(core.device);
  return { id, first };
}
async function snapshot(id: string) {
  const { prompts, session } = await sessionView(admin, id);
  const queue = prompts.filter((p) => p.status === "queued");
  return {
    prompts,
    queue,
    ids: queue.map((p) => p.id),
    revision: session.queueRevision!,
    expected: (pid: string) => ({
      operationId: randomUUID(),
      expectedVersion: prompts.find((p) => p.id === pid)!.version!,
      expectedQueueRevision: session.queueRevision!,
    }),
  };
}
async function update(id: string, pid: string, action: Record<string, unknown>) {
  const before = await snapshot(id);
  const payload = { ...before.expected(pid), ...action };
  const send = () => admin.request("PATCH", url(id, pid), payload);
  expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(200);
  const after = await snapshot(id);
  expect(after.revision).toBe(before.revision + 1);
  return after;
}
it("consumes a pin when the queued prompt actually steers", async () => {
  const { host, unitId, device } = core;
  const rule = (await grantSessionActions(admin, host.userId, [G.STEER], unitId)).get(G.STEER)!;
  try {
    const { id, first } = await running();
    const next = await submitPrompt(admin, id);
    const other = await submitPrompt(admin, id);
    const pinned = await update(id, next, { runNext: true });
    expect((await sessionView(admin, id)).promptActions?.[next]?.steer).toBe(true);
    expect((await admin.request("POST", `${url(id, next)}/steer`)).status).toBe(200);
    const steer = await device.command("prompt", id);
    expect(steer.payload).toMatchObject({ promptId: next, delivery: "steer" });
    device.ack(steer.id);
    const after = await snapshot(id);
    expect(after.revision).toBe(pinned.revision + 1);
    expect(after.prompts.find((p) => p.id === next)).toMatchObject({
      runNext: false,
      status: "dispatched",
      steeredInto: first,
    });
    expect(after.ids).toEqual([other]);
    await update(id, other, { runNext: true });
    device.event(id, { type: "prompt.steered", promptId: next, intoPromptId: first });
    await deviceBarrier(device);
    expect((await admin.request("PATCH", url(id, next), { ...after.expected(next), index: 0 })).status).toBe(
      409,
    );
    expect((await snapshot(id)).ids).toEqual([other]);
    // The runtime loses a joined pair. Both outcomes point at one real
    // attempt. The waiting successor is unchanged.
    device.event(id, { type: "session.state", status: "failed" });
    device.event(id, { type: "session.state", status: "failed" });
    await deviceBarrier(device);
    const audit = await su.query(
      `select action,resource_id,metadata->>'attemptId' as attempt
     from app.audit_events where organization_id=$1 and session_id=$2 and resource_type='work_prompt'
     and action in ('work_prompt.dispatched','work_prompt.joined','work_prompt.failed')`,
      [core.organizationId, id],
    );
    const items = (action: string) => audit.rows.filter((r) => r.action === action);
    expect(items("work_prompt.dispatched").map((r) => r.resource_id)).toEqual([first]);
    expect(items("work_prompt.joined").map((r) => r.resource_id)).toEqual([next]);
    expect(
      items("work_prompt.failed")
        .map((r) => r.resource_id)
        .sort(),
    ).toEqual([first, next].sort());
    expect(audit.rows[0].attempt).toEqual(expect.any(String));
    expect(new Set(audit.rows.map((r) => r.attempt)).size).toBe(1);
    expect((await snapshot(id)).ids).toEqual([other]);
  } finally {
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${rule}`)).status).toBe(200);
  }
});
it("the same ordered IDs survive reorder, two run-next races and a reconnect", async () => {
  const { id, first } = await running();
  const { teammate, host, organizationId } = core;
  const initial = await snapshot(id);
  const low = await submitPrompt(admin, id);
  const normal = await submitPrompt(teammate.client, id);
  const high = await submitPrompt(admin, id);
  const last = await submitPrompt(teammate.client, id);
  const before = await snapshot(id);
  expect(before.revision).toBe(initial.revision + 4);
  const active = before.prompts.find((p) => p.id === first);
  expect(
    (await admin.request("PATCH", url(id, first), { ...before.expected(first), runNext: true })).status,
  ).toBe(409);
  expect(
    (
      await teammate.client.request("PATCH", url(id, normal), {
        ...before.expected(normal),
        priority: "high",
      })
    ).status,
  ).toBe(403);
  await update(id, low, { priority: "low" });
  await update(id, high, { priority: "high" });
  const lifted = await update(id, last, { priority: "high" });
  expect(lifted.ids).toEqual([high, last, normal, low]);
  expect(
    (await admin.request("PATCH", url(id, normal), { ...before.expected(normal), index: 2 })).status,
  ).toBe(409);
  const outside = await admin.request("PATCH", url(id, low), { ...lifted.expected(low), index: 0 });
  expect(outside.status).toBe(409);
  expect(outside.body?.error).toMatchObject({
    code: "priority_band",
    details: { queueRevision: lifted.revision },
  });
  const ordered = await update(id, last, { index: 0 });
  expect(ordered.ids).toEqual([last, high, normal, low]);
  expect(ordered.prompts.find((p) => p.id === first)).toEqual(active);
  let current = ordered;
  for (const pair of [
    [low, normal],
    [last, high],
  ]) {
    const race = await Promise.all(
      pair.map((pid) => admin.request("PATCH", url(id, pid), { ...current.expected(pid), runNext: true })),
    );
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = pair[race.findIndex((r) => r.status === 200)]!;
    const other = pair.find((pid) => pid !== winner)!;
    const one = await snapshot(id);
    expect(one.revision).toBe(current.revision + 1);
    expect(one.queue.filter((p) => p.runNext).map((p) => p.id)).toEqual([winner]);
    const old = one.queue.find((p) => p.id === winner)!;
    current = await update(id, other, { runNext: true });
    expect(current.ids[0]).toBe(other);
    expect(current.queue.filter((p) => p.runNext).map((p) => p.id)).toEqual([other]);
    expect(current.queue.find((p) => p.id === winner)).toMatchObject({
      priority: old.priority,
      version: old.version! + 1,
      runNext: false,
    });
  }
  const cleared = await update(id, current.ids[0]!, { runNext: false });
  expect(cleared.queue.some((p) => p.runNext)).toBe(false);
  const ready = await update(id, low, { runNext: true });
  expect(ready.ids[0]).toBe(low);
  const replay = await stack.built.core.db.withTenant({ organizationId, userId: host.userId }, async (tx) =>
    (
      await tx.execute<{ payload: unknown }>(
        sql`select payload from app.stream_events where organization_id=${organizationId} and stream_id=${`ws:${id}`} and type='prompt.updated' order by seq`,
      )
    ).rows.map((r) => WorkPrompt.parse(r.payload)),
  );
  const committed = new Map<string, WorkPrompt>();
  for (const row of replay) committed.set(row.id, row);
  const frames = [...committed.values()]
    .filter((p) => p.status === "queued")
    .sort((a, b) => a.position - b.position);
  expect(frames.map((p) => p.id)).toEqual(ready.ids);
  expect(frames.map((p) => p.version)).toEqual(ready.queue.map((p) => p.version));
  expect(replay.filter((p) => p.queueRevision === ready.revision).map((p) => p.id)).toEqual(
    ready.queue
      .filter((p) => cleared.queue.find((old) => old.id === p.id)?.version !== p.version)
      .map((p) => p.id),
  );
  expect(replay.every((p) => p.originDeviceId === null && p.operationId === undefined)).toBe(true);
  await core.device.close();
  core.device = await FakeDevice.connect(stack.baseUrl, core.token, [id], { steer: 1 });
  await deviceBarrier(core.device);
  expect((await snapshot(id)).ids).toEqual(ready.ids);
  expect((await snapshot(id)).revision).toBe(ready.revision);
  expect(
    (await sessionView(teammate.client, id)).prompts.filter((p) => p.status === "queued").map((p) => p.id),
  ).toEqual(ready.ids);
  const cursor = (
    await su.query("select last_local_seq from app.work_sessions where organization_id=$1 and id=$2", [
      organizationId,
      id,
    ])
  ).rows[0];
  core.device.event(
    id,
    { type: "prompt.completed", promptId: first, usage: { inputTokens: 0, outputTokens: 0 } },
    Number(cursor.last_local_seq) + 1,
  );
  const cmd = await core.device.command("prompt", id);
  expect(cmd.payload.promptId).toBe(low);
  const sent = await snapshot(id);
  expect(sent.revision).toBe(ready.revision + 1);
  expect(sent.ids).toEqual(ready.ids.slice(1));
  expect(sent.prompts.find((p) => p.id === low)).toMatchObject({ runNext: false, status: "dispatched" });
});
