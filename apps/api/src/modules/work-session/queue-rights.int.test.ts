import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  MeResponse,
  type SessionChildResult,
  type WorkPromptActions,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import type { FakeDevice } from "../../testing-device";
import { setupAdmin } from "../../testing-dictation";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  connectWithProject,
  grantWorkHost,
  invite,
  pairDevice,
  shareDevice,
  startSession,
} from "../../testing-workzone";

/**
 * ADR-0172: whoever may write in a session may also write while it works (queue), steer its turn, and take back or move
 * the queued messages they wrote. Every allow rule is deleted before the first test: suites that granted queue and
 * steer by hand hid that nobody, the session's creator on their own computer included, held them.
 */

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let core: Awaited<ReturnType<typeof workSessionCore>>;
let plain: { device: FakeDevice; projectId: string };
type Who = { client: TestClient; userId: string };

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = (await setupAdmin(stack)).client;
  adminId = MeResponse.parse((await admin.request("GET", "/api/v1/me")).body).user.id;
  const host = await invite(stack, admin, "host@example.test", "Host", "developer");
  core = await workSessionCore(stack, admin, su, host.client);
  core.device.capabilities([CLAUDE_CATALOG], false);
  await grantWorkHost(stack, core.host.client, {
    deviceId: core.deviceId,
    projectId: core.projectId,
    runtime: "claude-code",
    maxMode: "acceptEdits",
  });
  for (const who of [core.requester.userId, core.teammate.userId, adminId])
    await shareDevice(core.host.client, core.deviceId, who, "acceptEdits");
  // The same person's other computer, whose runtime cannot take a message into a running turn.
  const paired = await pairDevice(stack, core.host.client, "Older laptop");
  plain = await connectWithProject(stack, core.host.client, paired.token, {
    localId: "lp_plain",
    name: "Plain",
  });
  await su.query("delete from app.permission_rules where effect='allow'");
}, 240_000);

afterAll(async () => {
  await plain?.device.close();
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

const url = (id: string, prompt?: string) =>
  `/api/v1/work-sessions/${id}/prompts${prompt ? `/${prompt}` : ""}`;
const write = (who: Who, id: string, body: string = randomUUID(), extra: object = {}) =>
  who.client.request("POST", url(id), { operationId: randomUUID(), body, ...extra });
async function wrote(who: Who, id: string, body?: string, extra?: object) {
  const res = await write(who, id, body, extra);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return String(res.body!.id);
}
/** A session whose first message, by its creator, is running on the computer. */
async function working(who: Who = core.host, on: { device: FakeDevice; projectId: string } = core) {
  const id = await startSession(who.client, on.device, on.projectId, {
    title: "Busy",
    ...(on === core ? { visibility: { kind: "project" } } : {}),
  });
  return { id, turn: await begins(id, await wrote(who, id), on.device) };
}
/** The computer takes the next message as its own turn. */
async function begins(id: string, prompt: string, device = core.device) {
  const command = await device.command("prompt", id);
  expect(command.payload).toMatchObject({ promptId: prompt });
  expect(command.payload.delivery).not.toBe("steer");
  device.ack(command.id);
  device.event(id, { type: "prompt.started", promptId: prompt });
  await deviceBarrier(device);
  return prompt;
}
async function ends(id: string, promptId: string, device = core.device) {
  device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
  await deviceBarrier(device);
}
const order = async (id: string) =>
  (
    await su.query(
      "select id from app.work_prompts where work_session_id=$1 and status='queued' order by run_next desc, position",
      [id],
    )
  ).rows.map((r) => r.id as string);
const statusOf = async (prompt: string) =>
  (await su.query("select status, steered_into from app.work_prompts where id=$1", [prompt])).rows[0];
async function change(who: Who, id: string, prompt: string, patch: object) {
  const { session, prompts } = await sessionView(who.client, id);
  return who.client.request("PATCH", url(id, prompt), {
    operationId: randomUUID(),
    expectedVersion: prompts.find((p) => p.id === prompt)!.version,
    expectedQueueRevision: session.queueRevision,
    ...patch,
  });
}
async function steer(who: Who, id: string, prompt: string) {
  const { session, prompts } = await sessionView(who.client, id);
  return who.client.request("POST", `${url(id, prompt)}/steer`, {
    operationId: randomUUID(),
    expectedVersion: prompts.find((p) => p.id === prompt)!.version,
    expectedQueueRevision: session.queueRevision,
  });
}
/** What the composer sends with Steer: a new message for exactly the turn that runs. */
async function into(who: Who, id: string) {
  const { session, prompts } = await sessionView(who.client, id);
  const active = prompts.find((p) => p.status === "running" && !p.steeredInto)!;
  return {
    requestedMode: "steer",
    expectedActivePromptId: active.id,
    expectedAttemptId: active.attemptId,
    expectedQueueRevision: session.queueRevision,
  };
}
const actionsOf = async (who: Who, id: string, prompt: string) =>
  (await sessionView(who.client, id)).promptActions![prompt]!;
const rule = async (userId: string, permission: string) => {
  const res = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: userId,
    permission,
    effect: "deny",
  });
  expect(res.status).toBe(200);
  return async () => {
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${res.body!.id}`)).status).toBe(200);
  };
};
function denied(
  res: { status: number; body: Record<string, unknown> | null },
  permission: string,
  says: RegExp,
  reason?: string,
) {
  expect(res.status, JSON.stringify(res.body)).toBe(403);
  const error = res.body!.error as { message: string; details: object };
  expect(error.details).toMatchObject({ permission, ...(reason ? { reason } : {}) });
  expect(error.message).toMatch(says);
}

describe("whoever may write in a session", () => {
  it("queues on their own computer while a turn runs, and the computer gets it afterwards", async () => {
    const { id, turn } = await working();
    const rights = (await sessionView(core.host.client, id)).viewerCan!;
    expect(rights).toEqual(expect.arrayContaining([G.PROMPT, G.QUEUE, G.STEER]));
    for (const right of [G.CANCEL, G.REORDER_QUEUE, G.FILES_VIEW, G.DIFF_VIEW, G.TERMINAL_VIEW])
      expect(rights).not.toContain(right);
    const next = await wrote(core.host, id, "And the tests", { requestedMode: "queue" });
    expect(await statusOf(next)).toMatchObject({ status: "queued" });
    await ends(id, turn);
    await ends(id, await begins(id, next));
    expect(await statusOf(next)).toMatchObject({ status: "completed" });
  });

  it("steers from the composer and from the queue, until the runtime confirms it", async () => {
    const { id, turn } = await working();
    const typed = await wrote(core.host, id, "Use the new API", await into(core.host, id));
    const waiting = await wrote(core.host, id, "Skip the docs");
    expect((await actionsOf(core.host, id, waiting)).steer).toBe(true);
    const steered = await steer(core.host, id, waiting);
    expect(steered.status, JSON.stringify(steered.body)).toBe(200);
    for (const promptId of [typed, waiting]) {
      const command = await core.device.command("prompt", id);
      expect(command.payload).toMatchObject({ promptId, delivery: "steer" });
      core.device.ack(command.id);
      core.device.event(id, { type: "prompt.steered", promptId, intoPromptId: turn });
      await deviceBarrier(core.device);
      expect(await statusOf(promptId)).toMatchObject({ steered_into: turn });
      const seen = (await sessionView(core.host.client, id)).prompts.find((p) => p.id === promptId)!;
      expect(seen.steeredInto).toBe(turn);
    }
    for (const promptId of [turn, typed, waiting]) await ends(id, promptId);
    for (const promptId of [typed, waiting])
      expect(await statusOf(promptId)).toMatchObject({ status: "completed" });
  });

  it("the computer's owner, an administrator and a project member, in someone else's session", async () => {
    const { id, turn } = await working(core.requester);
    const people = [core.requester, core.host, { client: admin, userId: adminId }, core.teammate];
    const queued: string[] = [];
    for (const who of people) queued.push(await wrote(who, id));
    const steered: string[] = [];
    for (const who of people) {
      const promptId = await wrote(who, id, "Now", await into(who, id));
      const command = await core.device.command("prompt", id);
      expect(command.payload).toMatchObject({ promptId, delivery: "steer" });
      core.device.ack(command.id);
      core.device.event(id, { type: "prompt.steered", promptId, intoPromptId: turn });
      await deviceBarrier(core.device);
      steered.push(promptId);
    }
    // Every queued message is decided again when its turn comes, in each author's own right.
    for (const promptId of steered) await ends(id, promptId);
    let running = turn;
    for (const next of queued) {
      await ends(id, running);
      running = await begins(id, next);
    }
    await ends(id, running);
    for (const who of [core.denied, core.outsider]) expect((await write(who, id)).status).toBe(404);
  });

  it("templates: owner and collaborator write while it works; reviewer and viewer never write", async () => {
    const { id, turn } = await working();
    const full = await grantSessionActions(admin, adminId, [G.FULL_CONTROL]);
    let expectedRevision = 0;
    for (const template of ["owner", "collaborator", "reviewer", "viewer"] as const) {
      const set = await admin.request(
        "PUT",
        `/api/v1/work-sessions/${id}/participants/${core.teammate.userId}/template`,
        { template, expectedRevision: expectedRevision++ },
      );
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      if (template === "owner" || template === "collaborator") {
        const mine = await wrote(core.teammate, id);
        expect(await actionsOf(core.teammate, id, mine)).toEqual({
          edit: true,
          cancel: true,
          reorder: true,
          priority: true,
          runNext: true,
          steer: true,
        } satisfies WorkPromptActions);
        expect((await change(core.teammate, id, mine, { status: "cancelled" })).status).toBe(200);
      } else {
        const rights = (await sessionView(core.teammate.client, id)).viewerCan;
        for (const right of [G.PROMPT, G.QUEUE, G.STEER]) expect(rights).not.toContain(right);
        denied(await write(core.teammate, id), G.PROMPT, /write in this session/, "session_template");
      }
    }
    await admin.request("DELETE", `/api/v1/permission-rules/${full.get(G.FULL_CONTROL)}`);
    await ends(id, turn);
  });
});

describe("a rule still takes it away", () => {
  it("queue: at submit, for the message already waiting, and when its turn comes", async () => {
    const { id, turn } = await working();
    const waiting = await wrote(core.host, id);
    const undo = await rule(core.host.userId, G.QUEUE);
    try {
      denied(await write(core.host, id), G.QUEUE, /while the agent is working/, "denied_by_rule");
      const view = await sessionView(core.host.client, id);
      expect(view.viewerCan).not.toContain(G.QUEUE);
      expect(view.viewerCan).toEqual(expect.arrayContaining([G.PROMPT, G.STEER]));
      expect(view.promptActions![waiting]).toMatchObject({ edit: false, cancel: false, reorder: false });
      denied(await change(core.host, id, waiting, { status: "cancelled" }), G.QUEUE, /./);
      await ends(id, turn);
      expect(await statusOf(waiting)).toMatchObject({ status: "failed" });
      // Nothing runs now: writing needs no queue.
      const free = await wrote(core.host, id);
      await ends(id, await begins(id, free));
    } finally {
      await undo();
    }
  });

  it("steer: the message can still wait its turn", async () => {
    const { id, turn } = await working();
    const target = await into(core.host, id);
    const waiting = await wrote(core.host, id);
    const undo = await rule(core.host.userId, G.STEER);
    try {
      const { session } = await sessionView(core.host.client, id);
      denied(
        await write(core.host, id, "Now", { ...target, expectedQueueRevision: session.queueRevision }),
        G.STEER,
        /steer the running turn/,
        "denied_by_rule",
      );
      denied(await steer(core.host, id, waiting), G.STEER, /steer the running turn/);
      expect((await actionsOf(core.host, id, waiting)).steer).toBe(false);
      await ends(id, turn);
      await ends(id, await begins(id, waiting));
    } finally {
      await undo();
    }
  });

  it("prompt takes everything with it", async () => {
    const { id, turn } = await working();
    const undo = await rule(core.host.userId, G.PROMPT);
    try {
      const rights = (await sessionView(core.host.client, id)).viewerCan;
      for (const right of [G.PROMPT, G.QUEUE, G.STEER]) expect(rights).not.toContain(right);
      denied(await write(core.host, id), G.PROMPT, /write in this session/);
    } finally {
      await undo();
    }
    await ends(id, turn);
  });
});

it("a runtime that cannot take a message into its turn: it runs next, never ahead of someone else's", async () => {
  const { id, turn } = await working(core.host, plain);
  const { session } = await sessionView(core.host.client, id);
  expect(session.steerable ?? false).toBe(false);
  const later = await wrote(core.host, id, "Later");
  expect(await actionsOf(core.host, id, later)).toMatchObject({ steer: false, cancel: true });
  const now = await wrote(core.host, id, "Now", await into(core.host, id));
  expect(await order(id)).toEqual([now, later]);
  await ends(id, turn, plain.device);
  await ends(id, await begins(id, now, plain.device), plain.device);
  await ends(id, await begins(id, later, plain.device), plain.device);
});

describe("queued messages", () => {
  it("one's own: edit, move, prioritise and cancel; with nobody else waiting, every place is free", async () => {
    const { id, turn } = await working();
    const [a, b, c] = [await wrote(core.host, id), await wrote(core.host, id), await wrote(core.host, id)];
    expect((await change(core.host, id, a, { body: "Better" })).status).toBe(200);
    expect((await change(core.host, id, c, { index: 0 })).status).toBe(200);
    expect(await order(id)).toEqual([c, a, b]);
    expect((await change(core.host, id, b, { runNext: true })).status).toBe(200);
    expect((await change(core.host, id, a, { priority: "low" })).status).toBe(200);
    expect(await order(id)).toEqual([b, c, a]);
    expect((await change(core.host, id, c, { status: "cancelled" })).status).toBe(200);
    // Moved and edited by their author: the turn still starts.
    await ends(id, turn);
    await ends(id, await begins(id, b));
    await ends(id, await begins(id, a));
  });

  it("someone else's: nothing changes, and one's own only trade places with each other", async () => {
    const { id, turn } = await working();
    const a1 = await wrote(core.teammate, id);
    const b1 = await wrote(core.requester, id);
    const a2 = await wrote(core.teammate, id);
    for (const who of [core.teammate, core.host]) {
      const row = await actionsOf(who, id, b1);
      expect(row).toEqual({
        edit: false,
        cancel: false,
        reorder: false,
        priority: false,
        runNext: false,
        steer: false,
      } satisfies WorkPromptActions);
      expect((await change(who, id, b1, { status: "cancelled" })).status).toBe(403);
      expect((await change(who, id, b1, { body: "Not mine" })).status).toBe(403);
      expect((await change(who, id, b1, { index: 0 })).status).toBe(403);
      denied(await steer(who, id, b1), G.STEER, /./);
    }
    expect(await actionsOf(core.teammate, id, a2)).toMatchObject({
      cancel: true,
      reorder: true,
      priority: false,
      runNext: false,
      steer: true,
    });
    for (const patch of [{ index: 1 }, { runNext: true }, { priority: "high" }])
      denied(
        await change(core.teammate, id, a2, patch),
        G.REORDER_QUEUE,
        /other people's messages/,
        "others_waiting",
      );
    expect(await order(id)).toEqual([a1, b1, a2]);
    expect((await change(core.teammate, id, a2, { index: 0 })).status).toBe(200);
    expect(await order(id)).toEqual([a2, b1, a1]);

    // The rules that name a person keep giving them what they gave.
    const issued = await grantSessionActions(admin, core.host.userId, [G.QUEUE, G.REORDER_QUEUE, G.CANCEL]);
    expect(await actionsOf(core.host, id, b1)).toMatchObject({ cancel: true, runNext: true, edit: false });
    expect((await change(core.host, id, b1, { index: 0 })).status).toBe(200);
    expect(await order(id)).toEqual([b1, a2, a1]);
    expect((await change(core.host, id, a1, { status: "cancelled" })).status).toBe(200);
    // The move is decided again at dispatch, in the right of the person who made it.
    await ends(id, turn);
    await ends(id, await begins(id, b1));
    await ends(id, await begins(id, a2));
    for (const ruleId of issued.values())
      expect((await admin.request("DELETE", `/api/v1/permission-rules/${ruleId}`)).status).toBe(200);
  });
});

it("an agent's message to a child that is busy waits its turn in the person's right (ADR-0158)", async () => {
  const { id, turn } = await working();
  const call = async (input: object) => {
    const requestId = randomUUID();
    core.device.send({ type: "session.child", requestId, sessionId: id, promptId: turn, call: input });
    const f = await core.device.next(
      (x) => x.type === "session.child.result" && x.requestId === requestId,
      30_000,
    );
    return f.result as SessionChildResult;
  };
  const started = await call({ tool: "start_child", input: { task: "Review" } });
  if (!started.ok) throw new Error(JSON.stringify(started));
  const child = started.children[0]!.id;
  const boot = await core.device.command("session.start", child);
  core.device.ack(boot.id);
  core.device.event(child, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: randomUUID(),
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  core.device.event(child, { type: "session.state", status: "idle" });
  const task = await core.device.command("prompt", child);
  core.device.ack(task.id);
  core.device.event(child, { type: "prompt.started", promptId: task.payload.promptId });
  await deviceBarrier(core.device);

  const message = { tool: "message_child", input: { child_id: child, message: "Also the tests" } };
  const undo = await rule(core.host.userId, G.QUEUE);
  expect(await call(message)).toMatchObject({
    ok: false,
    reason: "refused",
    message: expect.stringMatching(/while the agent is working/),
  });
  await undo();
  expect(await call(message)).toMatchObject({ ok: true });
  const [waiting] = await order(child);
  expect((await sessionView(core.host.client, child)).prompts.find((p) => p.id === waiting)).toMatchObject({
    sourceSessionId: id,
  });
  await ends(child, String(task.payload.promptId));
  await ends(child, await begins(child, waiting!));
});
