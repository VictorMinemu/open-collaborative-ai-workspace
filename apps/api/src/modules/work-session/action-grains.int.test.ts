import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually } from "../../testing-device";
import {
  coreEffects,
  deviceBarrier,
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
    email: "queue@example.test",
    password: randomUUID(),
    orgName: "Action controls",
  });
  expect(setup.status).toBe(200);
  core = await workSessionCore(stack, admin, su);
  // Queue and steer come with prompting (ADR-0170), so the requester is denied both by name.
  for (const permission of [G.QUEUE, G.STEER]) {
    const denial = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: core.requester.userId,
      permission,
      effect: "deny",
      scopeUnitId: core.unitId,
    });
    expect(denial.status).toBe(200);
  }
});

afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

const base = (id: string) => `/api/v1/work-sessions/${id}`;
const submit = (as: TestClient, id: string, requestedMode?: string) =>
  as.request("POST", base(id) + "/prompts", { body: randomUUID(), requestedMode });

async function effects(id: string) {
  const { prompts, session } = await sessionView(admin, id);
  const { rows } = await su.query(
    `
    select (select count(*) from app.conversation_members where conversation_id = s.conversation_id) as members,
           (select count(*) from app.device_commands where work_session_id = s.id) as commands,
           s.title, s.pool_account_id
      from app.work_sessions s where s.id=$1 and s.organization_id=$2`,
    [id, core.organizationId],
  );
  return { prompts, status: session.status, rows, ...(await coreEffects(stack, core.organizationId, id)) };
}

it("a person denied queue and steer keeps only prompt, and nobody else's message is theirs to change", async () => {
  const {
    requester: { client: member },
    teammate,
    denied,
    outsider,
    device,
    projectId,
  } = core;
  const id = await startSession(admin, device, projectId, {
    title: "Actions",
    visibility: { kind: "project" },
  });
  const url = base(id);
  const first = await submitPrompt(member, id);
  const active = await device.command("prompt", id);
  expect(active.payload.promptId).toBe(first);
  device.ack(active.id);
  device.event(id, { type: "prompt.started", promptId: first });
  await deviceBarrier(device);
  const waiting = await submitPrompt(teammate.client, id);
  const queued = url + "/prompts/" + waiting;
  const another = await submit(admin, id, "queue");
  expect(another.status).toBe(200);
  const before = await effects(id);
  expect((await submit(member, id)).status).toBe(403);
  expect((await member.request("POST", url + "/commands", { text: "/compact" })).status).toBe(403);
  expect((await member.request("PATCH", queued, { body: "Changed" })).status).toBe(403);
  const others = url + "/prompts/" + another.body!.id;
  for (const [as, target] of [
    [member, queued],
    [teammate.client, others],
  ] as const) {
    expect((await as.request("PATCH", target, { index: 0 })).status).toBe(403);
    expect((await as.request("PATCH", target, { status: "cancelled" })).status).toBe(403);
    expect((await as.request("DELETE", target)).status).toBe(403);
    expect((await as.request("POST", target + "/steer")).status).toBe(403);
  }
  for (const as of [denied.client, outsider.client]) {
    expect((await submit(as, id)).status).toBe(404);
    expect((await as.request("DELETE", queued)).status).toBe(404);
    expect((await as.request("POST", queued + "/steer")).status).toBe(404);
    expect((await as.request("POST", url + "/commands", { text: "/compact" })).status).toBe(404);
  }
  expect(await effects(id)).toEqual(before);
  const rights = (await sessionView(member, id)).viewerCan!;
  expect(rights).toContain(G.PROMPT);
  for (const right of [G.QUEUE, G.CANCEL, G.REORDER_QUEUE, G.STEER]) expect(rights).not.toContain(right);
  expect((await sessionView(admin, id)).viewerCan).toEqual(
    expect.arrayContaining([G.QUEUE, G.REORDER_QUEUE, G.CANCEL]),
  );
  expect((await sessionView(teammate.client, id)).viewerCan).toContain(G.QUEUE);
  expect((await teammate.client.request("PATCH", queued, { body: "Revised" })).status).toBe(200);
  expect((await admin.request("PATCH", queued, { index: 1 })).status).toBe(200);
  expect((await admin.request("DELETE", queued)).status).toBe(200);
  expect(
    (await admin.request("PATCH", url + "/prompts/" + another.body!.id, { status: "cancelled" })).status,
  ).toBe(200);
  expect((await admin.request("POST", url + "/interrupt")).status).toBe(200);
  device.ack((await device.command("interrupt", id)).id);
  device.event(id, { type: "prompt.completed", promptId: first, usage: { inputTokens: 0, outputTokens: 0 } });
  await deviceBarrier(device);
});

it("checks the requested operation while idle, before the start receipt and after an early finish", async () => {
  const {
    requester: { client: member },
    device,
  } = core;
  const { id, command } = await core.start();
  device.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: randomUUID(),
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(device);
  expect((await submit(member, id)).status).toBe(403);
  device.ack(command.id);
  await deviceBarrier(device);
  expect((await submit(member, id, "queue")).status).toBe(403);
  expect((await submit(admin, id, "steer")).status).toBe(400);
  const commandResult = await member.request("POST", base(id) + "/commands", { text: "/compact" });
  expect(commandResult.status).toBe(200);
  const turn = await device.command("prompt", id);
  device.emitTurn(id, { promptId: String(turn.payload.promptId), text: "Complete" });
  await deviceBarrier(device);
  expect((await submit(member, id)).status).toBe(403);
  device.ack(turn.id);
  await deviceBarrier(device);
  const next = await submit(admin, id, "queue");
  expect(next.status).toBe(200);
  const accepted = await device.command("prompt", id);
  expect(accepted.payload.promptId).toBe(next.body!.id);
  device.ack(accepted.id);
  device.emitTurn(id, { promptId: String(accepted.payload.promptId), text: "Complete" });
  await deviceBarrier(device);
});

it("checks a first provisioning instruction before creating a session or contacting the host", async () => {
  const { host, unitId, projectId, organizationId, device } = core;
  const rule = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: host.userId,
    permission: G.PROMPT,
    effect: "deny",
    scopeUnitId: unitId,
  });
  expect(rule.status).toBe(200);
  const count = async () =>
    (
      await su.query(
        "select count(*)::int as n from app.work_sessions where organization_id=$1 and project_id=$2",
        [organizationId, projectId],
      )
    ).rows[0].n;
  const before = await count();
  const input = { projectId, prompt: randomUUID(), title: "Provisioning" };
  try {
    expect((await admin.request("POST", "/api/v1/work-sessions", input)).status).toBe(403);
    expect(await count()).toBe(before);
    expect(device.pending("session.start")).toHaveLength(0);
  } finally {
    expect((await admin.request("DELETE", "/api/v1/permission-rules/" + rule.body!.id)).status).toBe(200);
  }
  const started = await admin.request("POST", "/api/v1/work-sessions", input);
  expect(started.status).toBe(200);
  const id = String(started.body!.id);
  device.ack((await device.command("session.start", id)).id);
  device.event(id, { type: "session.state", status: "idle" });
  const turn = await device.command("prompt", id);
  device.ack(turn.id);
  device.emitTurn(id, { promptId: String(turn.payload.promptId), text: "Complete" });
  await deviceBarrier(device);
});

it("refuses a person denied queue on an offline host", async () => {
  const { requester, teammate, device, projectId } = core;
  const id = await startSession(admin, device, projectId, {
    title: "Offline",
    visibility: { kind: "project" },
  });
  await device.close();
  await eventually(async () => (await sessionView(admin, id)).session.status === "host_offline", 15_000);
  expect((await submit(requester.client, id)).status).toBe(403);
  expect((await submit(teammate.client, id)).status).toBe(200);
  expect((await sessionView(admin, id)).prompts.map((p) => p.status)).toEqual(["queued"]);
});
