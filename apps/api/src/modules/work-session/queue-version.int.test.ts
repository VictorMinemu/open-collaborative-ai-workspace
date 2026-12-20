import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { deviceBarrier, sessionView, submitPrompt, workSessionCore } from "../../testing-work-session-core";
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
    email: "queue-version@example.test",
    password: randomUUID(),
    orgName: "Queue version",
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

const url = (id: string, pid?: string) => `/api/v1/work-sessions/${id}/prompts${pid ? `/${pid}` : ""}`;
async function busy() {
  const id = await start();
  const { device } = core;
  const first = await submitPrompt(admin, id);
  const command = await device.command("prompt", id);
  device.ack(command.id);
  device.event(id, { type: "prompt.started", promptId: first });
  await deviceBarrier(device);
  return {
    id,
    first,
    finish: async () => {
      device.event(id, {
        type: "prompt.completed",
        promptId: first,
        usage: { inputTokens: 0, outputTokens: 0 },
      });
      await deviceBarrier(device);
    },
  };
}
async function read(id: string, pid: string, as = admin) {
  const view = await sessionView(as, id);
  const row = view.prompts.find((p) => p.id === pid)!;
  const key = {
    operationId: randomUUID(),
    expectedVersion: row.version!,
    expectedQueueRevision: view.session.queueRevision!,
  };
  return { row, key, actions: view.promptActions?.[pid] };
}
it("two writers use one version and only one edit commits", async () => {
  const { id, first, finish } = await busy();
  const { teammate, host, device, organizationId } = core;
  const pid = await submitPrompt(admin, id);
  const path = url(id, pid);
  const { row, key } = await read(id, pid);
  const requests = [
    { ...key, body: randomUUID() },
    { ...key, operationId: randomUUID(), body: randomUUID() },
  ];
  const responses = await Promise.all(requests.map((x) => admin.request("PATCH", path, x)));
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const won = requests[responses.findIndex((x) => x.status === 200)]!;
  const lost = responses.find((x) => x.status === 409)!;
  const version = key.expectedVersion + 1,
    queueRevision = key.expectedQueueRevision + 1;
  expect(lost.body?.error).toMatchObject({ code: "queue_conflict", details: { version, queueRevision } });
  expect(JSON.stringify(lost.body)).not.toContain(won.body);
  const updated = await read(id, pid);
  expect(updated.row).toMatchObject({
    id: pid,
    authorUserId: host.userId,
    version,
    body: won.body,
    createdAt: row.createdAt,
    operationId: row.operationId,
  });
  expect(updated.key.expectedQueueRevision).toBe(queueRevision);
  expect(updated.actions).toEqual({
    edit: true,
    cancel: true,
    reorder: true,
    priority: true,
    runNext: true,
    steer: false,
  });
  expect((await read(id, pid, teammate.client)).actions).toEqual({
    edit: false,
    cancel: false,
    reorder: false,
    priority: false,
    runNext: false,
    steer: false,
  });
  expect((await read(id, first)).actions).toEqual({
    edit: false,
    cancel: false,
    reorder: false,
    priority: false,
    runNext: false,
    steer: false,
  });
  expect((await admin.request("PATCH", path, won)).status).toBe(200);
  expect((await admin.request("PATCH", path, { ...won, body: randomUUID() })).status).toBe(409);
  expect((await admin.request("DELETE", path, { ...key, operationId: randomUUID() })).status).toBe(409);
  const revisions = await su.query(
    "select actor_user_id,body,version,queue_revision from app.work_prompt_revisions where organization_id=$1 and work_session_id=$2 and prompt_id=$3",
    [organizationId, id, pid],
  );
  expect(revisions.rows).toEqual([
    {
      actor_user_id: host.userId,
      body: row.body,
      version: key.expectedVersion,
      queue_revision: key.expectedQueueRevision,
    },
  ]);
  expect(
    (
      await su.query(
        "select actor_id from app.audit_events where organization_id=$1 and session_id=$2 and resource_id=$3 and action='work_prompt.edited'",
        [organizationId, id, pid],
      )
    ).rows,
  ).toEqual([{ actor_id: host.userId }]);
  expect((await read(id, pid)).row).toEqual(updated.row);
  await finish();
  const cmd = await device.command("prompt", id);
  expect(cmd.payload).toMatchObject({ promptId: pid, text: won.body });
  expect((await admin.request("PATCH", path, won)).status).toBe(200);
  expect((await admin.request("PATCH", path, { ...updated.key, body: randomUUID() })).status).toBe(409);
  expect(device.pending("prompt").filter((c) => c.sessionId === id)).toHaveLength(0);
});

it("serializes removal and editing and replays only the original cancellation", async () => {
  const { id } = await busy();
  const pid = await submitPrompt(admin, id);
  const { key } = await read(id, pid);
  const path = url(id, pid);
  const edit = { ...key, body: randomUUID(), operationId: randomUUID() };
  const [remove, write] = await Promise.all([
    admin.request("DELETE", path, key),
    admin.request("PATCH", path, edit),
  ]);
  expect([remove.status, write.status].sort()).toEqual([200, 409]);
  const current = await read(id, pid);
  const receipt = remove.status === 200 ? key : current.key;
  expect((await admin.request("PATCH", path, { ...receipt, status: "cancelled" })).status).toBe(200);
  expect((await admin.request("DELETE", path, receipt)).status).toBe(200);
  const stopped = await read(id, pid);
  expect(stopped.row.status).toBe("cancelled");
  expect(stopped.row.version).toBe(receipt.expectedVersion + 1);
  expect(stopped.key.expectedQueueRevision).toBe(receipt.expectedQueueRevision + 1);
  expect((await admin.request("DELETE", path, stopped.key)).status).toBe(409);
  expect(
    (
      await su.query(
        "select actor_id from app.audit_events where session_id=$1 and resource_id=$2 and action='work_prompt.cancelled'",
        [id, pid],
      )
    ).rows,
  ).toEqual([{ actor_id: core.host.userId }]);
});

it("serializes an edit with dispatch and never rewrites a dispatched instruction", async () => {
  const { id, finish } = await busy();
  const pid = await submitPrompt(admin, id);
  const { key, row } = await read(id, pid);
  const body = randomUUID();
  const [answer] = await Promise.all([admin.request("PATCH", url(id, pid), { ...key, body }), finish()]);
  expect([200, 409]).toContain(answer.status);
  const cmd = await core.device.command("prompt", id);
  const actual = answer.status === 200 ? body : row.body;
  expect(cmd.payload).toMatchObject({ promptId: pid, text: actual });
  expect((await read(id, pid)).row.body).toBe(actual);
  // A lost account can put the same work back in the waiting set. Dispatch
  // evidence still prevents a later edit even if its timestamp was cleared.
  await su.query(
    "update app.work_prompts set status='queued',dispatched_at=null where organization_id=$1 and work_session_id=$2 and id=$3",
    [core.organizationId, id, pid],
  );
  const returned = await read(id, pid);
  expect(returned.actions?.edit).toBe(false);
  expect((await admin.request("PATCH", url(id, pid), { ...returned.key, body: randomUUID() })).status).toBe(
    409,
  );
  expect((await read(id, pid)).row.body).toBe(actual);
});

it("binds both parents, one action and the permitted human to the same prompt", async () => {
  const { id } = await busy();
  const { teammate, outsider, denied } = core;
  const pid = await submitPrompt(teammate.client, id);
  const path = url(id, pid);
  const { row, key } = await read(id, pid);
  const edit = { ...key, body: randomUUID() };
  for (const other of [outsider, denied])
    expect((await other.client.request("PATCH", path, edit)).status).toBe(404);
  expect((await admin.request("PATCH", path, edit)).status).toBe(403);
  const author = teammate.client;
  for (const invalid of [
    { ...edit, index: 0 },
    { ...edit, deviceId: randomUUID() },
    { ...edit, expectedVersion: 0 },
    { ...edit, expectedQueueRevision: 0 },
    key,
    { ...edit, body: "/permissions full access" },
  ]) {
    expect((await author.request("PATCH", path, invalid)).status).toBe(400);
  }
  expect(
    (await author.request("PATCH", path, { ...edit, expectedQueueRevision: key.expectedQueueRevision + 1 }))
      .status,
  ).toBe(409);
  expect(
    (await author.request("PATCH", path, { ...edit, expectedVersion: key.expectedVersion + 1 })).status,
  ).toBe(409);
  expect((await author.request("PATCH", url(await start(), pid), edit)).status).toBe(404);
  expect((await read(id, pid)).row).toEqual(row);
  expect((await author.request("PATCH", path, edit)).status).toBe(200);
  expect((await read(id, pid)).row.body).toBe(edit.body);
});

it("a stale unversioned mutation is refused without changing the queue", async () => {
  const { id } = await busy();
  const pid = await submitPrompt(admin, id);
  const path = url(id, pid);
  const { row, key } = await read(id, pid);
  const before = await sessionView(admin, id);
  const refresh = { status: 409, body: { error: { code: "refresh_required" } } };
  for (const [method, route, body] of [
    ["POST", url(id), { body: "No key" }],
    ["PATCH", path, { body: "No versions" }],
    ["PATCH", path, { operationId: key.operationId, body: "No revision" }],
    [
      "PATCH",
      path,
      { expectedVersion: row.version, expectedQueueRevision: key.expectedQueueRevision, body: "No ID" },
    ],
    ["DELETE", path, undefined],
    ["DELETE", path, { operationId: key.operationId, expectedVersion: row.version }],
  ] as const) {
    const response = await admin.rawRequest(method, route, body);
    expect(response).toMatchObject(refresh);
    expect(JSON.stringify(response.body)).not.toContain(row.body);
  }
  const after = await sessionView(admin, id);
  expect(after.session.queueRevision).toBe(before.session.queueRevision);
  expect(after.prompts).toEqual(before.prompts);
  expect((await admin.rawRequest("PATCH", path, { ...key, body: "Current" })).status).toBe(200);
  expect((await read(id, pid)).row.version).toBe(key.expectedVersion + 1);
});
