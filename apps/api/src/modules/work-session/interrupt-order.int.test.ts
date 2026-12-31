import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, RUNTIME_BYPASS_LITERALS } from "@ocw/contracts";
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
    email: "interrupt-order@example.test",
    password: randomUUID(),
    orgName: "Queue order",
  });
  expect(setup.status).toBe(200);
  core = await workSessionCore(stack, admin, su);
  await grantSessionActions(admin, core.host.userId, [G.STEER], core.unitId);
});

afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

const start = () =>
  startSession(admin, core.device, core.projectId, { title: "Queue", visibility: { kind: "project" } });

const url = (id: string) => `/api/v1/work-sessions/${id}`;
const post = (id: string, body: unknown) => admin.request("POST", `${url(id)}/prompts`, body);
async function target(id: string, first: string) {
  const { session, prompts } = await sessionView(admin, id);
  const active = prompts.find((p) => p.id === first)!;
  expect(active.attemptId).toBeDefined();
  return {
    expectedActivePromptId: first,
    expectedAttemptId: active.attemptId!,
    expectedQueueRevision: session.queueRevision!,
  };
}
async function running(ack = true) {
  const { device } = core;
  const id = await start();
  const first = await submitPrompt(admin, id);
  const cmd = await device.command("prompt", id);
  if (ack) device.ack(cmd.id);
  device.event(id, { type: "prompt.started", promptId: first });
  await deviceBarrier(device);
  const current = await target(id, first);
  return { device, id, first, cmd, current };
}
const end = (device: FakeDevice, id: string, promptId: string, interrupted = false) =>
  device.event(id, {
    type: "prompt.completed",
    promptId,
    interrupted,
    usage: { inputTokens: 0, outputTokens: 0 },
  });

async function audit(id: string, action: string) {
  return (
    await su.query<{ id: string; actor_id: string; metadata: Record<string, unknown> }>(
      "select id,actor_id,metadata from app.audit_events where organization_id=$1 and session_id=$2 and action=$3 order by occurred_at,id",
      [core.organizationId, id, action],
    )
  ).rows;
}
const request = async (id: string, first: string) => ({
  ...(await target(id, first)),
  requestedMode: "interrupt",
  operationId: randomUUID(),
  body: randomUUID(),
});
async function countStops(id: string) {
  return (
    await su.query<{ n: number }>(
      "select count(*)::int as n from app.device_commands where organization_id=$1 and work_session_id=$2 and kind='interrupt'",
      [core.organizationId, id],
    )
  ).rows[0]!.n;
}

it("sends a second Stop while the first has not ended the turn, also after a replacement (ADR-0207)", async () => {
  for (const replaces of [false, true]) {
    const { id, first, device, current } = await running();
    const controlTarget = { promptId: first, attemptId: current.expectedAttemptId };
    const stop = () => admin.request("POST", `${url(id)}/interrupt`);
    if (replaces) expect((await post(id, await request(id, first))).status).toBe(200);
    else expect((await stop()).status).toBe(200);
    const asked = await device.command("interrupt", id);
    // Still on its way to the computer: once is enough.
    expect((await stop()).body).toMatchObject({ error: { code: "interrupt_pending" } });
    device.ack(asked.id);
    await deviceBarrier(device);
    expect((await stop()).status).toBe(200);
    const second = await device.command("interrupt", id);
    expect(second.payload).toEqual({ controlTarget });
    device.ack(second.id);
    end(device, id, first, true);
    await deviceBarrier(device);
    expect(await countStops(id)).toBe(2);
  }
});

/** The lines of the session's timeline that end a message. */
const ends = async (id: string) =>
  (
    await su.query<{ event: Record<string, unknown> }>(
      `select payload->'event' as event from app.stream_events
        where stream_id=$1 and payload->'event'->>'type'='prompt.completed' order by seq`,
      [`ws:${id}`],
    )
  ).rows.map((r) => r.event);

it("Stop while the session starts: the next message is never sent and says so, and the queue goes on (ADR-0207)", async () => {
  const { device } = core;
  const made = await admin.request("POST", "/api/v1/work-sessions", {
    projectId: core.projectId,
    runtime: "claude-code",
    title: "Starting",
    visibility: { kind: "project" },
    prompt: "Not this one",
  });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = String((made.body as { id: string }).id);
  const starting = await device.command("session.start", id);
  const first = (await sessionView(admin, id)).prompts[0]!.id;
  const second = await submitPrompt(admin, id);
  const third = await submitPrompt(admin, id);
  expect((await sessionView(admin, id)).session.status).toBe("provisioning");

  // One press, one message: the one that would be sent next.
  expect((await admin.request("POST", `${url(id)}/interrupt`, {})).status).toBe(200);
  const stopped = await sessionView(admin, id);
  expect(stopped.prompts.map((p) => [p.id, p.status])).toEqual([
    [first, "cancelled"],
    [second, "queued"],
    [third, "queued"],
  ]);
  expect(stopped.session.status).toBe("provisioning");
  expect(await ends(id)).toEqual([
    {
      type: "prompt.completed",
      promptId: first,
      usage: { inputTokens: 0, outputTokens: 0 },
      interrupted: true,
      unsent: true,
    },
  ]);
  expect(await audit(id, "work_prompt.cancelled")).toMatchObject([
    { metadata: { cause: "stopped_waiting" } },
  ]);

  device.ack(starting.id);
  const sent = await device.command("prompt", id);
  expect(sent.payload.promptId).toBe(second);
  expect(sent.payload.text).not.toBe("Not this one");
  device.ack(sent.id);

  // On its way to the computer, which ends it before the runtime had it.
  await deviceBarrier(device);
  expect((await admin.request("POST", `${url(id)}/interrupt`, {})).status).toBe(200);
  const stop = await device.command("interrupt", id);
  device.ack(stop.id);
  end(device, id, second, true);
  const last = await device.command("prompt", id);
  expect(last.payload.promptId).toBe(third);
  device.ack(last.id);
  expect((await ends(id)).at(-1)).toMatchObject({ promptId: second, interrupted: true, unsent: true });

  // One that began is a turn that a person stopped, whatever the computer says of it.
  device.event(id, { type: "prompt.started", promptId: third });
  device.event(id, {
    type: "prompt.completed",
    promptId: third,
    interrupted: true,
    unsent: true,
    usage: { inputTokens: 0, outputTokens: 0 },
  });
  await deviceBarrier(device);
  expect((await ends(id)).at(-1)).not.toHaveProperty("unsent");
});

it("Stop while the session starts with nothing to send is still nothing to stop", async () => {
  const { device } = core;
  const made = await admin.request("POST", "/api/v1/work-sessions", {
    projectId: core.projectId,
    runtime: "claude-code",
    title: "Empty",
    visibility: { kind: "project" },
  });
  const id = String((made.body as { id: string }).id);
  const starting = await device.command("session.start", id);
  expect((await admin.request("POST", `${url(id)}/interrupt`, {})).body).toMatchObject({
    error: { code: "not_running" },
  });
  device.ack(starting.id);
  await deviceBarrier(device);
});

it("race a stop and replacement against natural completion", async () => {
  for (const order of [
    ["stop", "original", "target", "joined"],
    ["target", "joined", "stop", "original"],
    ["joined", "target", "original", "stop"],
    ["original", "joined", "stop", "target"],
  ] as const) {
    const { id, first, cmd, device, current } = await running(false);
    const joined = await post(id, {
      ...current,
      requestedMode: "steer",
      operationId: randomUUID(),
      body: randomUUID(),
    });
    expect(joined.status).toBe(200);
    const child = String(joined.body!.id);
    const steer = await device.command("prompt", id);
    device.ack(steer.id);
    device.event(id, { type: "prompt.steered", promptId: child, intoPromptId: first });
    const approvalId = randomUUID();
    device.event(id, { type: "approval.requested", approvalId, tool: "Read", summary: "Review", paths: [] });
    await deviceBarrier(device);
    const other = await submitPrompt(admin, id);
    const input = await request(id, first);
    const [a, b] = await Promise.all([post(id, input), post(id, input)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const replacement = String(a.body!.id);
    expect(b.body).toMatchObject({
      id: replacement,
      runNext: true,
      requestedMode: "interrupt",
      executionMode: null,
      status: "queued",
    });
    const after = await sessionView(admin, id);
    expect(after.prompts.filter((p) => p.status === "queued").map((p) => p.id)).toEqual([replacement, other]);
    expect(after.session.queueRevision).toBe(input.expectedQueueRevision + 1);
    expect(after.approvals.find((a) => a.id === approvalId)?.status).toBe("expired");
    const stop = await device.command("interrupt", id);
    expect(stop.payload).toEqual({ controlTarget: { promptId: first, attemptId: input.expectedAttemptId } });
    const original = await audit(id, "work_session.interrupted");
    expect(original).toMatchObject([
      {
        actor_id: core.host.userId,
        metadata: {
          operationId: input.operationId,
          commandId: stop.id,
          promptId: first,
          attemptId: input.expectedAttemptId,
          replacementPromptId: replacement,
          requestedMode: "interrupt",
        },
      },
    ]);
    expect(await countStops(id)).toBe(1);
    const additional = await request(id, first);
    expect((await post(id, additional)).status).toBe(409);
    const interrupted = order[0] !== "target";
    for (const [i, step] of order.entries()) {
      if (step === "stop") device.ack(stop.id);
      if (step === "original") device.ack(cmd.id);
      if (step === "target") end(device, id, first, interrupted);
      if (step === "joined") end(device, id, child, interrupted);
      await deviceBarrier(device);
      if (i < 3) expect(device.pending("prompt").filter((p) => p.sessionId === id)).toHaveLength(0);
    }
    const next = await device.command("prompt", id);
    expect(next.payload.promptId).toBe(replacement);
    expect(await audit(id, "work_session.interrupt_outcome")).toHaveLength(0);
    device.ack(next.id);
    device.event(id, { type: "prompt.started", promptId: replacement });
    device.ack(stop.id);
    device.ack(cmd.id);
    await deviceBarrier(device);
    expect((await post(id, input)).body).toMatchObject({
      id: replacement,
      status: "running",
      executionMode: "interrupt",
    });
    const settled = await audit(id, "work_session.interrupt_outcome");
    expect(settled).toMatchObject([
      {
        metadata: {
          operationId: input.operationId,
          commandId: stop.id,
          promptId: first,
          attemptId: input.expectedAttemptId,
          replacementPromptId: replacement,
          originalStatus: interrupted ? "cancelled" : "completed",
          replacementRan: true,
        },
      },
    ]);
    expect(await audit(id, "work_session.interrupted")).toEqual(original);
    expect(JSON.stringify([...settled, ...original])).not.toContain(input.body);
    expect(device.pending("prompt").filter((p) => p.sessionId === id)).toHaveLength(0);
    expect(
      (
        await admin.request("POST", `${url(id)}/interrupt`, {
          expectedActivePromptId: first,
          expectedAttemptId: input.expectedAttemptId,
        })
      ).status,
    ).toBe(409);
    expect(await countStops(id)).toBe(1);
  }
}, 60000);

it("denies a stale or unauthorized replacement without changing the current order", async () => {
  const { id, first, device } = await running();
  const input = await request(id, first);
  for (const patch of [
    { expectedAttemptId: randomUUID() },
    { expectedActivePromptId: randomUUID() },
    { expectedQueueRevision: input.expectedQueueRevision + 1 },
  ]) {
    expect((await post(id, { ...input, ...patch })).status).toBe(409);
  }
  expect((await core.outsider.client.request("POST", `${url(id)}/prompts`, input)).status).toBe(404);
  for (const permission of [G.PROMPT, G.QUEUE, G.REORDER_QUEUE, "work_session.interrupt"]) {
    const rule = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: core.host.userId,
      permission,
      effect: "deny",
      scopeUnitId: core.unitId,
    });
    expect(rule.status).toBe(200);
    try {
      expect((await post(id, input)).status).toBe(403);
    } finally {
      expect((await admin.request("DELETE", `/api/v1/permission-rules/${rule.body!.id}`)).status).toBe(200);
    }
  }
  expect((await sessionView(admin, id)).prompts.map((p) => p.id)).toEqual([first]);
  expect((await sessionView(admin, id)).session.queueRevision).toBe(input.expectedQueueRevision);
  expect(await countStops(id)).toBe(0);
  end(device, id, first);
  await deviceBarrier(device);
  expect((await post(id, input)).status).toBe(409);
  expect(await countStops(id)).toBe(0);
});

it("parks a sent stop through reconnect and accepts its original receipt just once", async () => {
  const { id, first, device } = await running();
  const input = await request(id, first);
  const out = await post(id, input);
  expect(out.status).toBe(200);
  const replacement = String(out.body!.id);
  const stop = await device.command("interrupt", id);
  const original = await audit(id, "work_session.interrupted");
  end(device, id, first);
  await deviceBarrier(device);
  expect(device.pending("prompt").filter((p) => p.sessionId === id)).toHaveLength(0);
  const seq = device.seq;
  await device.close();
  // An intervening peer without this extension cannot cancel the instruction,
  // obtain an unbound command or suppress the next capable receipt request.
  core.device = await FakeDevice.connect(stack.baseUrl, core.token, [id], {
    steer: 1,
    controlTargets: false,
  });
  core.device.seq = seq;
  await stack.built.deviceHub.requestFlush(core.deviceId);
  await deviceBarrier(core.device);
  expect(core.device.pending("interrupt").filter((c) => c.sessionId === id)).toHaveLength(0);
  expect(core.device.pending("prompt").filter((c) => c.sessionId === id)).toHaveLength(0);
  expect((await sessionView(admin, id)).prompts.find((p) => p.id === replacement)?.status).toBe("queued");
  await core.device.close();
  core.device = await FakeDevice.connect(stack.baseUrl, core.token, [id], { steer: 1 });
  core.device.seq = seq;
  const receipt = await core.device.command("interrupt", id);
  expect(receipt.id).toBe(stop.id);
  expect(receipt.payload).toEqual({ ...stop.payload, receiptOnly: true });
  expect(core.device.pending("prompt").filter((p) => p.sessionId === id)).toHaveLength(0);
  core.device.ack(stop.id);
  core.device.ack(stop.id);
  const next = await core.device.command("prompt", id);
  expect(next.payload.promptId).toBe(replacement);
  core.device.ack(next.id);
  core.device.event(id, { type: "prompt.started", promptId: replacement });
  await deviceBarrier(core.device);
  expect(await audit(id, "work_session.interrupted")).toEqual(original);
  expect(await audit(id, "work_session.interrupt_outcome")).toHaveLength(1);
  expect(await countStops(id)).toBe(1);
});

it.each(RUNTIME_BYPASS_LITERALS)(
  "keeps a policy shutdown separate from caller stops for mode %#",
  async (permissionMode) => {
    const id = await start();
    expect((await admin.request("POST", `${url(id)}/interrupt`, { policyStop: true })).status).toBe(400);
    expect(await countStops(id)).toBe(0);
    core.device.event(id, { type: "session.settings", permissionMode });
    const hit = await core.device.command("interrupt", id);
    const stop = await core.device.command("session.stop", id);
    expect(hit.payload).toEqual({ policyStop: true });
    core.device.ack(hit.id);
    core.device.ack(stop.id);
    await deviceBarrier(core.device);
    expect((await sessionView(admin, id)).session.status).toBe("failed");
    expect(await audit(id, "work_session.unauthorized_mode")).toHaveLength(1);
  },
);

it("records a cancelled replacement once without claiming it started", async () => {
  const { id, first, device } = await running();
  const input = await request(id, first);
  const response = await post(id, input);
  expect(response.status).toBe(200);
  const stop = await device.command("interrupt", id);
  const replacement = String(response.body!.id);
  const queued = await sessionView(admin, id);
  const row = queued.prompts.find((p) => p.id === replacement)!;
  const cancel = await admin.request("DELETE", `${url(id)}/prompts/${replacement}`, {
    operationId: randomUUID(),
    expectedVersion: row.version,
    expectedQueueRevision: queued.session.queueRevision,
  });
  expect(cancel.status).toBe(200);
  end(device, id, first, true);
  await deviceBarrier(device);
  expect(await audit(id, "work_session.interrupt_outcome")).toHaveLength(0);
  device.ack(stop.id);
  device.ack(stop.id);
  await deviceBarrier(device);
  expect(await audit(id, "work_session.interrupt_outcome")).toMatchObject([
    {
      metadata: {
        commandId: stop.id,
        replacementPromptId: replacement,
        replacementStatus: "cancelled",
        replacementRan: false,
        executionMode: null,
      },
    },
  ]);
  expect(device.pending("prompt").filter((p) => p.sessionId === id)).toHaveLength(0);
});

it("refuses a legacy control without sending an unbound interrupt", async () => {
  const { id, first, device } = await running();
  const input = await request(id, first);
  await device.close();
  core.device = await FakeDevice.connect(stack.baseUrl, core.token, [id], {
    steer: 1,
    controlTargets: false,
  });
  expect((await post(id, input)).status).toBe(409);
  expect((await post(id, { ...input, requestedMode: "steer" })).status).toBe(409);
  expect((await admin.request("POST", `${url(id)}/interrupt`)).status).toBe(409);
  expect(await countStops(id)).toBe(0);
  expect((await sessionView(admin, id)).prompts.map((p) => p.id)).toEqual([first]);
});
