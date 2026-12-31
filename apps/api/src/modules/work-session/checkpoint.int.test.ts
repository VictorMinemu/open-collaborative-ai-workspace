import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventTypes,
  WORK_SESSION_GRAINS as G,
  PromptControlTarget,
  WorkSessionEventPayload,
} from "@ocw/contracts";
import { DeviceToServerFrame, ServerToDeviceFrame } from "@ocw/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { Daemon, FakeRuntime } from "../../../../local-runtime/src/index";
import { type PairingReview, pairByDeviceCode } from "../../../../local-runtime/src/pair";
import { testDeviceSupervisor } from "../../../../local-runtime/src/testing-signed-device";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import { eventually, FakeDevice } from "../../testing-device";
import { approveTestDevice } from "../../testing-device-grant";
import {
  coreEffects,
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
  workSessionCore,
} from "../../testing-work-session-core";
import { startSession } from "../../testing-workzone";

let stack: TestStack;
let owner: TestClient;
let db: pg.Client;
let world: Awaited<ReturnType<typeof workSessionCore>>;
let device: FakeDevice;
const route = (id: string) => `/api/v1/work-sessions/${id}`;

beforeAll(async () => {
  stack = await startTestStack({ useListenerOrigin: true });
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Owner",
    email: "owner@partial.test",
    password: "synthetic-fixture-only",
    orgName: "Checkpoint fixtures",
  });
  expect(setup.status).toBe(200);
  world = await workSessionCore(stack, owner, db);
  await world.device.close();
}, 180_000);

afterAll(async () => {
  await device?.close();
  await world?.device.close();
  await db?.end();
  await stack?.stop();
});

// A session that one case leaves comes back with the next connection (ADR-0210), and its start, which nobody answers
// here, would hold one of the computer's places.
afterEach(async () => {
  await db.query("update app.work_sessions set status='completed' where status not in ('failed','archived')");
});

async function connect(sessions: string[] = [], offer = true, retained?: string[]) {
  await device?.close();
  device = await FakeDevice.openPaired(stack.baseUrl, world.token);
  device.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    controlTargets: 1,
    eventReceipts: 1,
    ...(offer ? { assistantSegments: 1 } : {}),
    sessions,
    device: { name: "Signed peer", platform: "linux" },
    runtimes: [{ id: "claude-code", installed: true, loggedIn: true, version: "2.1.287" }],
  });
  const welcome = ServerToDeviceFrame.parse(await device.next((f) => f.type === "welcome"));
  expect(welcome).toMatchObject({ type: "welcome", eventReceipts: 1, controlTargets: 1 });
  if (offer) expect(welcome).toHaveProperty("assistantSegments", 1);
  else expect(welcome).not.toHaveProperty("assistantSegments");
  device.send({ type: "resume", sessions, retained });
  const ack = ServerToDeviceFrame.parse(await device.next((f) => f.type === "resume.ack"));
  if (ack.type !== "resume.ack" || !ack.cursors) throw new Error("Expected committed cursors");
  device.seq = Math.max(0, ...ack.cursors.map((row) => row.localSeq));
  return ack.cursors;
}

async function begin(id?: string) {
  const sessionId =
    id ?? (await startSession(owner, device, world.projectId, { visibility: { kind: "project" } }));
  const promptId = await submitPrompt(owner, sessionId);
  const cmd = await device.command("prompt", sessionId);
  const target = PromptControlTarget.parse(cmd.payload.controlTarget);
  expect(target.promptId).toBe(promptId);
  device.ack(cmd.id);
  device.event(sessionId, { type: "prompt.started", promptId });
  await deviceBarrier(device);
  return { sessionId, promptId, attemptId: target.attemptId };
}

function segment(attemptId: string, start: number, text: string, messageId = "answer") {
  return {
    type: "assistant.segment",
    messageId,
    attemptId,
    text,
    start,
    end: start + Buffer.byteLength(text),
  };
}

async function position(id: string) {
  const { rows } = await db.query(
    `select s.last_local_seq, t.last_seq
     from app.work_sessions s join app.streams t on t.id='ws:'||s.id where s.id=$1`,
    [id],
  );
  expect(rows).toHaveLength(1);
  return { local: Number(rows[0].last_local_seq), reader: Number(rows[0].last_seq) };
}

it("a participant replays a partial answer before final", async () => {
  await connect();
  const { sessionId: id, attemptId } = await begin();
  const before = await position(id);
  const subscriber = () => subscribeTopic(stack.baseUrl, world.teammate.client, `ws:${id}`, before.reader);
  const live = await subscriber();
  const messages = (s: typeof live) =>
    s.durable(EventTypes.workSessionEvent).map((row) => WorkSessionEventPayload.parse(row.data).event);
  try {
    expect(live.outcome).toBe("subscribed");
    const first = segment(attemptId, 0, "漢🪷");
    const second = segment(attemptId, first.end, "é");
    const frame = { type: "event", sessionId: id, event: first, localSeq: ++device.seq };
    expect(DeviceToServerFrame.parse(frame)).toEqual(frame);
    for (const event of [
      { ...first, type: "assistant.checkpoint" },
      { ...first, end: first.end - 1 },
      { ...first, end: 1, text: "\ud800" },
      { ...first, end: 1, text: "\0" },
      { ...first, secret: true },
      segment(attemptId, 0, "🌍".repeat(2049)),
      segment(attemptId, 0, ""),
    ]) {
      const invalid = { ...frame, event };
      expect(DeviceToServerFrame.safeParse(invalid).success).toBe(false);
      device.send(invalid);
      expect(await device.next((f) => f.type === "error")).toMatchObject({ code: "invalid_frame" });
    }
    device.send({ ...frame, event: { ...first, attemptId: randomUUID() } });
    device.send({ ...frame, sessionId: randomUUID() });
    device.send({ type: "event", sessionId: id, event: first });
    expect(await device.next((f) => f.type === "error")).toMatchObject({ code: "invalid_frame" });
    device.send({ ...frame, localSeq: before.local });
    device.send({ type: "event", sessionId: id, event: { ...first, type: "assistant.delta" } });
    await deviceBarrier(device);
    expect(await position(id)).toEqual(before);
    const ephemeral = () => live.frames.filter((f) => f.op === "eph" && f.type === "assistant.delta");
    await live.waitFor(() => ephemeral().length === 1);
    expect(ephemeral()[0]).toMatchObject({
      data: { messageId: first.messageId, attemptId, start: 0, end: 7, text: first.text },
    });

    // A later frame cannot advance either cursor across a missing segment.
    device.send({ ...frame, event: second, localSeq: frame.localSeq + 1 });
    const resend = ServerToDeviceFrame.parse(await device.next((f) => f.type === "assistant.resend"));
    expect(resend).toEqual({
      type: "assistant.resend",
      sessionId: id,
      attemptId,
      messageId: first.messageId,
      start: 0,
    });
    device.send({
      ...frame,
      localSeq: frame.localSeq + 2,
      event: { type: "session.settings", effort: "low" },
    });
    await deviceBarrier(device);
    expect(await position(id)).toEqual(before);
    device.send(frame);
    const receipt = () => device.next((f) => f.type === "event.ack" && f.localSeq === frame.localSeq);
    expect(await receipt()).toMatchObject({ sessionId: id });
    const accepted = await position(id);
    expect(accepted).toEqual({ local: frame.localSeq, reader: before.reader + 1 });
    device.send(frame);
    expect(await receipt()).toMatchObject({ sessionId: id });
    device.send({ ...frame, event: segment(attemptId, 0, "mislead") });
    device.send({ ...frame, event: segment(attemptId, 0, "mislead"), localSeq: frame.localSeq + 1 });
    await deviceBarrier(device);
    expect(await position(id)).toEqual(accepted);
    expect(device.frames.some((f) => f.type === "event.ack" && Number(f.localSeq) >= frame.localSeq)).toBe(
      false,
    );
    device.event(id, second);
    await deviceBarrier(device);
    await live.waitFor(() => messages(live).length === 2);
    const replay = await subscriber();
    try {
      expect(replay.outcome).toBe("subscribed");
      expect(messages(replay)).toEqual(messages(live));
      expect(messages(replay)).toEqual(
        [first, second].map((row) => ({ ...row, type: "assistant.checkpoint" })),
      );
      expect(replay.frames.some((f) => f.op === "eph" && f.type === "assistant.delta")).toBe(false);
      expect((await position(id)).reader).toBe(before.reader + 2);
    } finally {
      replay.close();
    }
    for (const client of [world.outsider.client, world.denied.client]) {
      expect((await client.request("GET", route(id))).status).toBe(404);
      const blocked = await subscribeTopic(stack.baseUrl, client, `ws:${id}`, before.reader);
      try {
        expect(blocked.outcome).toBe("error");
        expect(blocked.durable()).toEqual([]);
      } finally {
        blocked.close();
      }
    }
  } finally {
    live.close();
  }
});

it("a delayed final and reconnect across a checkpoint boundary produce one answer", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-checkpoint-")));
  let daemon: Daemon | undefined;
  const hub = stack.built.deviceHub;
  const handler = hub.sessionHandler!;
  const seen = vi.spyOn(hub, "onEvent");
  const write = handler.onEvent.bind(handler);
  const inventory = vi.spyOn(handler, "onHello");
  let committed: number | undefined;
  // Close the real socket after the transaction and before the hub's event receipt.
  const cut = vi.spyOn(handler, "onEvent").mockImplementation(async (...args) => {
    const seq = await write(...args);
    if (args[1].event.type === "assistant.segment" && seq && !committed) {
      committed = seq;
      seen.mock.calls.at(-1)![2].terminate();
    }
    return seq;
  });
  try {
    const authority = testDeviceSupervisor(stack.baseUrl);
    let approval: Promise<unknown> | undefined;
    const name = "Checkpoint runtime";
    const options = {
      home,
      serverUrl: stack.baseUrl,
      authority,
      name,
      onReview: ({ userCode }: PairingReview) => {
        approval = approveTestDevice(owner, userCode, name);
        void approval.catch(() => {});
      },
      out() {},
      warn() {},
      sleep: async (ms: number) => {
        await approval;
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    };
    const { deviceId } = await pairByDeviceCode(options);
    const runtime = new FakeRuntime("claude-code", 0);
    const prompt = vi.spyOn(runtime, "prompt").mockImplementation(async (sessionId, { promptId }) => {
      daemon!.forwardEvent(sessionId, { type: "prompt.started", promptId });
    });
    daemon = await Daemon.create({
      home,
      env: { CODEX_HOME: join(home, "codex") },
      authority,
      config: { serverUrl: stack.baseUrl, deviceId, deviceKeyRef: authority.context.reference },
      controlSocket: false,
      runtimes: [runtime],
      logger: { info() {}, warn() {}, debug() {}, error() {} },
      link: { backoffMinMs: 40, backoffMaxMs: 70 },
    });
    const tree = join(home, "answer-source");
    mkdirSync(tree);
    const local = await daemon.registry.add(tree);
    await daemon.start();
    const projectId = await eventually(async () => {
      const response = await owner.request("GET", "/api/v1/projects");
      return ((response.body?.projects ?? []) as Array<{ id: string; name: string }>).find(
        (p) => p.name === local.name,
      )?.id;
    });
    const created = await owner.request("POST", "/api/v1/work-sessions", { projectId });
    expect(created.status).toBe(200);
    const id = String(created.body!.id);
    await eventually(async () => (await sessionView(owner, id)).session.status === "idle");
    const promptId = await submitPrompt(owner, id);
    const view = () => sessionView(owner, id);
    await eventually(async () => (await view()).prompts[0]?.status === "running");
    const target = PromptControlTarget.parse(prompt.mock.calls[0]![1].controlTarget);
    const messageId = "answer";
    const prefix = "Á".repeat(4096);
    daemon.forwardEvent(id, { type: "assistant.delta", messageId, text: prefix });
    await eventually(
      async () =>
        !!committed &&
        inventory.mock.calls.some(([, hello]) => hello.sessions?.includes(id)) &&
        daemon?.isConnected === true,
    );
    const saved = await view();
    expect(saved.events.filter((e) => e.event.type === "assistant.checkpoint")).toHaveLength(1);
    expect((await position(id)).local).toBe(committed);
    const tail = "🪷";
    daemon.forwardEvent(id, { type: "assistant.delta", messageId, text: tail });
    const final = { type: "assistant.message" as const, messageId, text: prefix + tail };
    daemon.forwardEvent(id, final);
    daemon.forwardEvent(id, final);
    daemon.forwardEvent(id, {
      type: "prompt.completed",
      promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    await eventually(async () => (await view()).prompts[0]?.status === "completed");
    const answer = (await view()).events.map((e) => e.event).filter((e) => e.type.startsWith("assistant."));
    expect(answer).toEqual([
      { ...segment(target.attemptId, 0, prefix), type: "assistant.checkpoint" },
      { ...segment(target.attemptId, 8192, tail), type: "assistant.checkpoint" },
      { ...final, attemptId: target.attemptId },
    ]);
    expect(prompt).toHaveBeenCalledTimes(1);
  } finally {
    cut.mockRestore();
    seen.mockRestore();
    inventory.mockRestore();
    await daemon?.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 40_000);

it("commits the retained answer and terminal state before recovering an absent runtime", async () => {
  await connect();
  const { sessionId: id, promptId, attemptId } = await begin();
  const first = segment(attemptId, 0, "Final");
  device.event(id, first);
  await deviceBarrier(device);
  const { local } = await position(id);
  const commands = async () =>
    (
      await db.query("select id from app.device_commands where work_session_id=$1 and kind='session.start'", [
        id,
      ])
    ).rows;
  const starts = await commands();
  expect(starts).toHaveLength(1);
  const cursor = await connect([], true, [id]);
  expect(cursor).toContainEqual({ sessionId: id, localSeq: local });
  await deviceBarrier(device);
  expect(await commands()).toEqual(starts);
  expect(device.pending("session.start")).toHaveLength(0);

  const final = { type: "assistant.message", attemptId, messageId: first.messageId, text: "Final answer" };
  device.event(id, final, local + 1);
  device.event(
    id,
    { type: "prompt.completed", promptId, usage: { inputTokens: 2, outputTokens: 3 } },
    local + 2,
  );
  await deviceBarrier(device);
  expect((await position(id)).local).toBe(local + 2);
  expect(await commands()).toEqual(starts);
  device.event(id, { type: "session.state", status: "completed" }, local + 3);
  await deviceBarrier(device);
  expect((await position(id)).local).toBe(local + 3);
  expect(await connect([], true, [id])).toContainEqual({ sessionId: id, localSeq: local + 3 });
  const view = await sessionView(owner, id);
  expect(view.events.filter((r) => r.event.type === "assistant.message").map((r) => r.event)).toEqual([
    final,
  ]);
  expect(view.events.filter((r) => r.event.type === "prompt.completed")).toHaveLength(1);
  expect((await db.query("select status from app.work_sessions where id=$1", [id])).rows).toEqual([
    { status: "completed" },
  ]);
  expect((await db.query("select status from app.work_prompts where id=$1", [promptId])).rows).toEqual([
    { status: "completed" },
  ]);
  expect(await commands()).toEqual(starts);
});

it("requires signed segment negotiation and preserves final-only peers", async () => {
  await connect([], false);
  const { sessionId: id, attemptId } = await begin();
  const before = await position(id);
  const part = segment(attemptId, 0, "Hi");
  device.event(id, part);
  device.event(id, { type: "assistant.message", messageId: part.messageId, text: part.text, attemptId });
  await deviceBarrier(device);
  expect(await position(id)).toEqual(before);
  const final = { type: "assistant.message", messageId: "answer", text: "Complete" };
  device.event(id, final);
  await deviceBarrier(device);
  expect((await sessionView(owner, id)).events.at(-1)?.event).toEqual(final);
});

async function finish(id: string, promptId: string, interrupted = false) {
  device.event(id, {
    type: "prompt.completed",
    promptId,
    interrupted,
    usage: { inputTokens: 0, outputTokens: 1 },
  });
  await deviceBarrier(device);
}

async function duringSnapshot<T>(id: string, afterCut: () => Promise<void>, read: () => Promise<T>) {
  const { realtime } = stack.built.core;
  const original = realtime.lastSeq.bind(realtime);
  let invoked = false;
  const cut = vi.spyOn(realtime, "lastSeq").mockImplementation(async (tx, topic) => {
    const seq = await original(tx, topic);
    if (topic === `ws:${id}` && !invoked) {
      invoked = true;
      await afterCut();
    }
    return seq;
  });
  try {
    const result = await read();
    expect(invoked).toBe(true);
    return result;
  } finally {
    cut.mockRestore();
  }
}

it("disconnect mid-answer and reopen on the committed prefix with current reader permissions", async () => {
  await connect();
  const id = await startSession(owner, device, world.projectId, { visibility: { kind: "project" } });
  const topic = `ws:${id}`;
  const path = route(id);
  const { client, userId } = world.requester;
  const grant = await grantSessionActions(owner, userId, [G.TERMINAL_VIEW], world.unitId);
  const rule = `/api/v1/permission-rules/${grant.get(G.TERMINAL_VIEW)}`;
  const operation = { operationId: randomUUID(), body: randomUUID() };
  const send = () => owner.request("POST", `${path}/prompts`, operation);
  const subscriber = (after: number) => subscribeTopic(stack.baseUrl, client, topic, after);
  const initial = await subscriber((await position(id)).reader);
  let removed = false;
  try {
    expect(initial.outcome).toBe("subscribed");
    expect((await send()).status).toBe(200);
    const cmd = await device.command("prompt", id);
    const { promptId, attemptId } = PromptControlTarget.parse(cmd.payload.controlTarget);
    device.ack(cmd.id);
    device.event(id, { type: "prompt.started", promptId });
    const start = segment(attemptId, 0, "naïve 🪷");
    device.event(id, start);
    await deviceBarrier(device);
    const saved = await sessionView(client, id);
    const row = saved.assistantPrefixes?.items[0];
    expect(row).toMatchObject({ attemptId, start: 0, end: start.end, text: start.text, interrupted: false });
    await initial.waitFor(() => initial.durable().some((f) => f.seq === row?.lastSeq));
    initial.close();
    expect(saved.viewerCan).toContain(G.TERMINAL_VIEW);
    expect((await sessionView(world.teammate.client, id)).viewerCan).not.toContain(G.TERMINAL_VIEW);
    expect((await owner.request("DELETE", rule)).status).toBe(200);
    removed = true;
    // A repeated operation reads the original prompt even while it is running.
    expect((await send()).body?.id).toBe(promptId);
    const next = segment(attemptId, start.end, " 漢");
    device.event(id, next);
    await deviceBarrier(device);
    const current = await sessionView(client, id);
    expect(current.viewerCan).not.toContain(G.TERMINAL_VIEW);
    expect(current.assistantPrefixes?.items).toMatchObject([
      { firstSeq: row!.firstSeq, text: start.text + next.text, end: next.end, highWater: next.end },
    ]);
    const live = await subscriber(saved.lastSeq);
    try {
      expect(live.outcome).toBe("subscribed");
      const records = () =>
        live.durable(EventTypes.workSessionEvent).map(({ seq, data }) => ({
          seq,
          ...WorkSessionEventPayload.parse(data),
        }));
      expect(records()).toEqual(current.events.filter((record) => record.seq > saved.lastSeq));
      const final = {
        type: "assistant.message",
        attemptId,
        messageId: start.messageId,
        text: "Revised answer",
      };
      device.event(id, final);
      device.event(id, final);
      await finish(id, promptId);
      const fresh = await sessionView(client, id);
      const after = fresh.events.filter((record) => record.seq > saved.lastSeq);
      await live.waitFor(() => records().length >= after.length);
      expect(records()).toEqual(after);
      expect(after.filter((r) => r.event.type === "assistant.message")).toHaveLength(1);
      expect(fresh.assistantPrefixes?.items).toEqual([]);
      expect(fresh.prompts.map((p) => p.id)).toEqual([promptId]);
      const effects = await coreEffects(stack, world.organizationId, id);
      expect(effects.commands.filter((c) => c.kind === "prompt")).toMatchObject([
        { id: cmd.id, status: "acked" },
      ]);
      expect(effects.actors.filter((a) => a.action === "work_prompt.dispatched")).toHaveLength(1);
    } finally {
      live.close();
    }
    expect((await owner.request("PUT", `${path}/visibility`, { kind: "owner" })).status).toBe(200);
    for (const blocked of [client, world.outsider.client]) {
      expect((await blocked.request("GET", path)).status).toBe(404);
      const denied = await subscribeTopic(stack.baseUrl, blocked, topic, saved.lastSeq);
      try {
        expect(denied.outcome).toBe("error");
        expect(denied.durable()).toEqual([]);
        expect(denied.frames.some((f) => f.op === "eph")).toBe(false);
      } finally {
        denied.close();
      }
    }
  } finally {
    initial.close();
    if (!removed) await owner.request("DELETE", rule);
  }
});

it("an unfinished answer predating EVENT_WINDOW survives snapshot truncation", async () => {
  await connect();
  const interrupted = await begin();
  const { sessionId: id } = interrupted;
  const topic = `ws:${id}`;
  const reader = world.teammate.client;
  const live = await subscribeTopic(stack.baseUrl, reader, topic, (await position(id)).reader);
  const answers = (s: typeof live) =>
    s
      .durable(EventTypes.workSessionEvent)
      .map((f) => WorkSessionEventPayload.parse(f.data).event)
      .filter((e) => e.type === "assistant.checkpoint" || e.type === "assistant.message");
  try {
    expect(live.outcome).toBe("subscribed");
    const first = segment(interrupted.attemptId, 0, "α");
    device.event(id, first);
    await finish(id, interrupted.promptId, true);
    const completed = await begin(id);
    for (const messageId of ["answer", "other"]) {
      device.event(id, segment(completed.attemptId, 0, "partial", messageId));
      device.event(id, {
        type: "assistant.message",
        attemptId: completed.attemptId,
        messageId,
        text: "revised",
      });
    }
    await finish(id, completed.promptId);
    const running = await begin(id);
    const prefix = segment(running.attemptId, 0, "漢");
    device.event(id, prefix);
    await deviceBarrier(device);
    await live.waitFor(() => answers(live).length === 6);
    expect(answers(live).filter((e) => e.type === "assistant.message")).toHaveLength(2);
    const { core } = stack.built;
    await core.db.withTenant(
      { organizationId: world.organizationId, userId: world.host.userId },
      async (tx) => {
        const filler = { at: new Date().toISOString(), event: { type: "session.settings", effort: "low" } };
        for (let n = 0; n < 1501; n++)
          await core.realtime.appendEvent(tx, topic, EventTypes.workSessionEvent, filler);
      },
    );
    const before = await position(id);
    const tail = segment(running.attemptId, prefix.end, "🪷");
    const saved = await duringSnapshot(
      id,
      async () => {
        device.event(id, tail);
        await deviceBarrier(device);
      },
      () => sessionView(reader, id),
    );
    expect(saved.lastSeq).toBe(before.reader);
    expect(saved.events).toHaveLength(1500);
    expect(
      saved.events.every((row) => row.event.type === "session.settings" && row.seq <= saved.lastSeq),
    ).toBe(true);
    expect(saved.assistantPrefixes).toMatchObject({
      items: [
        {
          attemptId: first.attemptId,
          messageId: first.messageId,
          start: 0,
          end: 2,
          highWater: 2,
          text: first.text,
          incomplete: true,
          interrupted: true,
        },
        {
          attemptId: prefix.attemptId,
          messageId: prefix.messageId,
          start: 0,
          end: 3,
          highWater: 3,
          text: prefix.text,
          incomplete: true,
          interrupted: false,
        },
      ],
      nextCursor: null,
    });
    const replay = await subscribeTopic(stack.baseUrl, reader, topic, saved.lastSeq);
    try {
      expect(replay.outcome).toBe("subscribed");
      expect(answers(replay)).toEqual([{ ...tail, type: "assistant.checkpoint" }]);
      const partial = saved.assistantPrefixes!.items[1]!;
      expect(partial.text + answers(replay)[0]!.text).toEqual(
        answers(live)
          .filter((e) => e.attemptId === running.attemptId)
          .map((e) => e.text)
          .join(""),
      );
      const final = {
        type: "assistant.message",
        attemptId: running.attemptId,
        messageId: prefix.messageId,
        text: "authoritative",
      };
      device.event(id, final);
      device.event(id, final);
      await finish(id, running.promptId);
      await replay.waitFor(() => answers(replay).length === 2);
      await live.waitFor(() => answers(live).length === 8);
      expect(answers(replay)).toEqual(answers(live).slice(-2));
      const done = await sessionView(reader, id);
      expect(done.assistantPrefixes?.items).toEqual([saved.assistantPrefixes!.items[0]]);
      expect(
        done.events.filter(({ event }) => event.type === "assistant.message").map((r) => r.event),
      ).toEqual([final]);
    } finally {
      replay.close();
    }
  } finally {
    live.close();
  }
}, 60000);

it("pages bounded checkpoint ranges at one cutoff after a concurrent final", async () => {
  await connect();
  const { sessionId: id, attemptId } = await begin();
  for (let i = 0; i < 35; i++) device.event(id, segment(attemptId, 2 * i, "é"));
  await deviceBarrier(device);
  const saved = await sessionView(owner, id);
  expect(saved.assistantPrefixes?.items).toMatchObject([
    { attemptId, messageId: "answer", start: 6, end: 70, highWater: 70, text: "é".repeat(32) },
  ]);
  const cursor = saved.assistantPrefixes!.nextCursor;
  expect(cursor).toBeTruthy();
  device.event(id, { type: "assistant.message", messageId: "answer", attemptId, text: "replaced" });
  await deviceBarrier(device);
  const path = `${route(id)}?checkpointCursor=${cursor}`;
  const page = await owner.request("GET", path);
  expect(page.status).toBe(200);
  expect(page.body).toMatchObject({
    lastSeq: saved.lastSeq,
    assistantPrefixes: {
      items: [
        {
          attemptId,
          messageId: "answer",
          start: 0,
          end: 6,
          highWater: 70,
          text: "é".repeat(3),
          incomplete: true,
        },
      ],
      nextCursor: null,
    },
  });
  expect((await sessionView(owner, id)).assistantPrefixes).toEqual({ items: [], nextCursor: null });
  expect((await owner.request("GET", `${route(id)}?checkpointCursor=invalid`)).status).toBe(400);
  const other = await begin();
  expect((await owner.request("GET", path.replace(id, other.sessionId))).status).toBe(400);
  for (const client of [world.denied.client, world.outsider.client]) {
    expect((await client.request("GET", path)).status).toBe(404);
  }
});

it("rechecks read and visible actions when permissions change during a snapshot", async () => {
  await connect();
  const { sessionId: id, attemptId } = await begin();
  device.event(id, segment(attemptId, 0, "hidden after revocation"));
  await deviceBarrier(device);
  const { client, userId } = world.teammate;
  expect((await sessionView(client, id)).viewerCan).toContain("work_session.queue");
  const revoke = async (permission: string) => {
    const rule = await owner.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: userId,
      permission,
      effect: "deny",
    });
    expect(rule.status).toBe(200);
  };
  const changed = await duringSnapshot(
    id,
    () => revoke("work_session.queue"),
    () => sessionView(client, id),
  );
  expect(changed.viewerCan).not.toContain("work_session.queue");
  expect(changed.session.viewerCan ?? []).not.toContain("work_session.queue");
  const blocked = await duringSnapshot(
    id,
    () => revoke("work_session.read"),
    () => client.request("GET", route(id)),
  );
  expect(blocked.status).toBe(404);
  expect(blocked.body).not.toHaveProperty("assistantPrefixes");
});
