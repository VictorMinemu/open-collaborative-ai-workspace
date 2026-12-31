import { randomUUID } from "node:crypto";
import {
  DEVICE_RESUME_TIMEOUT_MS,
  DeviceToServerFrame,
  EventAckFrame,
  ResumeAckFrame,
  ResumeCursor,
  ServerToDeviceFrame,
} from "@ocw/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, resumeCapabilities } from "../../testing-device";
import { connectWithProject, pairDevice, startSession } from "../../testing-workzone";

import { holdFrame } from "./testing-frame-order";

let stack: TestStack;
let owner: TestClient;
let holder: pg.Client;

// Each group has a fresh owner and at most five real lookup/approval pairs.
function fixtures() {
  beforeAll(async () => {
    vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "500");
    stack = await startTestStack();
    owner = new TestClient(stack.baseUrl);
    const setup = await owner.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Runtime operator",
      email: "resume@example.test",
      password: "a-test-only-password",
      orgName: "Resume fixtures",
    });
    expect(setup.status).toBe(200);
    holder = new pg.Client({ connectionString: stack.db.superuserUrl });
    await holder.connect();
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await holder?.end();
    await stack?.stop();
  });
}

function hello(sessions?: string[], recovery = false) {
  return {
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    device: { name: "Resume peer", platform: "darwin" },
    ...(recovery ? { checkout: 1 } : {}),
    runtimes: [
      {
        id: "claude-code",
        installed: true,
        version: "2.1.287",
        loggedIn: true,
        ...(recovery ? { capabilities: resumeCapabilities } : {}),
      },
    ],
    sessions,
  };
}

async function open(token: string) {
  return FakeDevice.openPaired(stack.baseUrl, token);
}

async function liveSession(name: string, recovery = false) {
  const { token, deviceId } = await pairDevice(stack, owner, name);
  const { device, projectId } = await connectWithProject(
    stack,
    owner,
    token,
    { localId: "project", name },
    { recovery },
  );
  const sessionId = await startSession(owner, device, projectId, {}, { checkout: recovery });
  // A start acknowledgement can set idle before both startup events reach their committed cursor.
  await barrier(device);
  return { device, sessionId, token, deviceId };
}

async function barrier(peer: FakeDevice) {
  const requestId = randomUUID();
  peer.send({ type: "heartbeat" });
  peer.send({ type: "drain", requestId });
  const reply = await peer.next((f) => f.type === "drain.ack" || f.type === "error");
  expect(reply).toEqual({ type: "drain.ack", requestId });
}

async function stage(peer: FakeDevice, sessions?: string[], recovery = false) {
  peer.send({ ...hello(sessions, recovery), browser: { version: 1, optIn: true } });
  const reply = ServerToDeviceFrame.parse(await peer.next(() => true));
  expect(reply).toMatchObject({ type: "welcome", resume: 1, drain: 1 });
}

async function confirm(peer: FakeDevice, sessions?: string[]) {
  peer.send({ type: "resume", sessions });
  expect(ServerToDeviceFrame.parse(await peer.next(() => true))).toMatchObject({ type: "resume.ack" });
}

async function status(sessionId: string) {
  const result = await holder.query("select status from app.work_sessions where id=$1", [sessionId]);
  return result.rows[0]?.status;
}

function closed(peer: FakeDevice) {
  return new Promise<number>((resolve) => peer.ws.once("close", resolve));
}

async function holdSession(sessionId: string, whileLocked: () => Promise<void>) {
  await holder.query("begin");
  try {
    const held = await holder.query("select id from app.work_sessions where id=$1 for update", [sessionId]);
    expect(held.rowCount).toBe(1);
    await whileLocked();
  } finally {
    await holder.query("rollback");
  }
}

async function waitingForSession() {
  await eventually(async () => {
    const waiting = await holder.query(`select exists(select 1 from pg_locks where not granted
      and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked`);
    return waiting.rows[0].blocked;
  });
}

async function resumeWithReceipts(peer: FakeDevice, sessions?: string[], retained?: string[]) {
  peer.send({ ...hello(sessions), eventReceipts: 1 });
  expect(ServerToDeviceFrame.parse(await peer.next(() => true))).toMatchObject({
    type: "welcome",
    resume: 1,
    eventReceipts: 1,
  });
  peer.send({ type: "resume", sessions, retained });
  const reply = ResumeAckFrame.parse(await peer.next(() => true));
  expect(reply).toMatchObject({ type: "resume.ack", cursors: expect.any(Array) });
  return reply;
}

async function receipt(peer: FakeDevice, sessionId: string, localSeq: number) {
  const frame = await peer.next((f) => f.type === "event.ack" || f.type === "error");
  expect(ServerToDeviceFrame.parse(frame)).toEqual({ type: "event.ack", sessionId, localSeq });
}

describe("prompt receipts after a lost link", () => {
  fixtures();
  it("requests only the outstanding command identity on the reporting device and never repeats a finished turn", async () => {
    const { device, sessionId, token } = await liveSession("Original host");
    const other = await liveSession("Unrelated host");
    async function complete(peer: FakeDevice, session: string) {
      const queued = await owner.request("POST", `/api/v1/work-sessions/${session}/prompts`, {
        body: "Synthetic request",
      });
      expect(queued.status).toBe(200);
      const cmd = await peer.command("prompt", session);
      const promptId = cmd.payload.promptId;
      peer.event(session, { type: "prompt.started", promptId });
      peer.event(session, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
      await barrier(peer);
      await peer.close();
      return { sessionId: session, commandId: cmd.id, promptId };
    }
    const first = await complete(device, sessionId);
    await complete(other.device, other.sessionId);
    const legacy = await open(token);
    try {
      expect(await resumeWithReceipts(legacy, [sessionId])).not.toHaveProperty("promptReceipts");
      await barrier(legacy);
      expect(legacy.pending("prompt")).toHaveLength(0);
    } finally {
      await legacy.close();
    }
    const peer = await open(token);
    try {
      peer.send({ ...hello([sessionId]), eventReceipts: 1, promptReceipts: 1 });
      expect(ServerToDeviceFrame.parse(await peer.next(() => true))).toMatchObject({
        type: "welcome",
        promptReceipts: 1,
      });
      peer.send({ type: "resume", sessions: [sessionId, other.sessionId] });
      const receipt = await peer.next(() => true);
      expect(ResumeAckFrame.parse(receipt).promptReceipts).toEqual([first]);
      expect(ResumeAckFrame.safeParse({ ...receipt, promptReceipts: [first, first] }).success).toBe(false);
      expect(
        ResumeAckFrame.safeParse({ ...receipt, promptReceipts: [{ ...first, text: "Unexpected" }] }).success,
      ).toBe(false);
      await barrier(peer);
      expect(peer.pending("prompt")).toHaveLength(0);
      const read = async () =>
        (await holder.query("select status from app.device_commands where id=$1", [first.commandId])).rows[0]
          .status;
      expect(await read()).toBe("sent");
      peer.ack(first.commandId);
      await barrier(peer);
      expect(await read()).toBe("acked");
    } finally {
      await peer.close();
    }
  });
});

describe("event receipts", () => {
  fixtures();
  it("resumes a committed event after losing its receipt without repeating the timeline or usage", async () => {
    const { device, sessionId, token } = await liveSession("Lost event receipt");
    const cursor = device.seq;
    await device.close();
    const peer = await open(token);
    try {
      expect(await resumeWithReceipts(peer, [sessionId])).toEqual({
        type: "resume.ack",
        cursors: [{ sessionId, localSeq: cursor }],
      });
      const queued = await owner.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
        body: "Synthetic prompt",
      });
      expect(queued.status).toBe(200);
      const command = await peer.command("prompt", sessionId);
      const promptId = command.payload.promptId;
      peer.ack(command.id);
      await holdSession(sessionId, async () => {
        peer.event(sessionId, { type: "prompt.started", promptId }, cursor + 1);
        await waitingForSession();
        expect(peer.frames.some((f) => f.type === "event.ack")).toBe(false);
      });
      await receipt(peer, sessionId, cursor + 1);
      const completed = { type: "prompt.completed", promptId, usage: { inputTokens: 11, outputTokens: 3 } };
      const handler = stack.built.deviceHub.sessionHandler!;
      const write = handler.onEvent.bind(handler);
      const lost = vi.spyOn(handler, "onEvent").mockImplementationOnce(async (...args) => {
        const committed = await write(...args);
        await peer.close();
        return committed;
      });
      try {
        const done = closed(peer);
        peer.event(sessionId, completed, cursor + 2);
        await done;
        expect(peer.frames.some((f) => f.type === "event.ack")).toBe(false);
      } finally {
        lost.mockRestore();
      }
      const next = await open(token);
      try {
        expect(await resumeWithReceipts(next, [sessionId])).toEqual({
          type: "resume.ack",
          cursors: [{ sessionId, localSeq: cursor + 2 }],
        });
        next.event(sessionId, completed, cursor + 2);
        await barrier(next);
        expect(next.frames.some((f) => f.type === "event.ack")).toBe(false);
        const state = await holder.query(
          `select
        (select count(*)::int from app.stream_events where stream_id = 'ws:' || $1::text
          and payload->'event'->>'type'='prompt.completed') as events,
        (select count(*)::int from app.ai_usage_records where kind='work_zone' and work_session_id=$1::uuid) as usage`,
          [sessionId],
        );
        expect(state.rows[0]).toEqual({ events: 1, usage: 1 });
      } finally {
        await next.close();
      }
    } finally {
      await peer.close();
    }
  });

  it("only acknowledges admitted durable events on the negotiated device", async () => {
    const { device, sessionId, token } = await liveSession("Receipt authority");
    const other = await liveSession("Unrelated authority");
    const localSeq = device.seq + 1;
    const event = { type: "assistant.message", messageId: "accepted", text: "Synthetic answer" };
    const peer = await open(token);
    try {
      device.event(sessionId, event, localSeq);
      await barrier(device);
      expect(device.frames.some((f) => f.type === "event.ack")).toBe(false);
      await device.close();
      expect(await resumeWithReceipts(peer, [sessionId, other.sessionId, randomUUID()])).toEqual({
        type: "resume.ack",
        cursors: [{ sessionId, localSeq }],
      });
      peer.event(other.sessionId, event, localSeq + 3);
      peer.event(
        sessionId,
        { type: "assistant.delta", messageId: "stream", text: "Ephemeral" },
        localSeq + 3,
      );
      peer.event(
        sessionId,
        { type: "approval.resolved", approvalId: randomUUID(), decision: "once" },
        localSeq + 3,
      );
      peer.event(
        sessionId,
        { type: "prompt.steered", promptId: randomUUID(), intoPromptId: randomUUID() },
        localSeq + 3,
      );
      await barrier(peer);
      expect(peer.frames.some((f) => f.type === "event.ack")).toBe(false);
      peer.event(sessionId, event, localSeq + 1);
      await receipt(peer, sessionId, localSeq + 1);
      await barrier(peer);
      const state = await holder.query(
        "select id,last_local_seq::float8 as cursor from app.work_sessions where id=any($1::uuid[])",
        [[sessionId, other.sessionId]],
      );
      expect(state.rows).toEqual(
        expect.arrayContaining([
          { id: sessionId, cursor: localSeq + 1 },
          { id: other.sessionId, cursor: other.device.seq },
        ]),
      );
    } finally {
      await device.close();
      await peer.close();
      await other.device.close();
    }
  });

  it("does not commit or acknowledge a stale event replaced before locking the device", async () => {
    const { device, sessionId, token } = await liveSession("Event lock");
    const localSeq = device.seq;
    await device.close();
    const old = await open(token);
    const current = await open(token);
    try {
      await resumeWithReceipts(old, [sessionId]);
      const handler = stack.built.deviceHub.sessionHandler!;
      const event = handler.onEvent.bind(handler);
      const frame = holdFrame();
      const paused = vi
        .spyOn(handler, "onEvent")
        .mockImplementationOnce((...args) => frame.run(() => event(...args)));
      try {
        old.event(sessionId, { type: "assistant.message", messageId: "stale", text: "Stale" }, localSeq + 1);
        await frame.entered();
        const done = closed(old);
        current.send({ ...hello(), eventReceipts: 1 });
        expect(await current.next(() => true)).toMatchObject({ type: "welcome", eventReceipts: 1 });
        expect(await done).toBe(4409);
      } finally {
        frame.release();
        paused.mockRestore();
      }
      await frame.finished();
      current.send({ type: "resume", sessions: [sessionId] });
      expect(await current.next(() => true)).toEqual({
        type: "resume.ack",
        cursors: [{ sessionId, localSeq }],
      });
      await barrier(current);
      for (const peer of [old, current]) expect(peer.frames.some((f) => f.type === "event.ack")).toBe(false);
    } finally {
      await old.close();
      await current.close();
    }
  });
});

describe("replay boundaries", () => {
  fixtures();
  it("commits the last retained idle report without treating an absent process as live", async () => {
    const { device, sessionId, token } = await liveSession("Recovered idle", true);
    const peer = await open(token);
    try {
      await device.close();
      const last = device.seq;
      peer.send({ ...hello([], true), eventReceipts: 1, replayBoundary: 1 });
      expect(await peer.next(() => true)).toMatchObject({ type: "welcome", replayBoundary: 1 });
      peer.send({
        type: "resume",
        sessions: [],
        retained: [sessionId],
        retainedThrough: [{ sessionId, localSeq: last + 1 }],
      });
      expect(await peer.next(() => true)).toMatchObject({
        type: "resume.ack",
        cursors: [{ sessionId, localSeq: last }],
      });
      // A contradictory report must not advance the prior turn's cursor.
      peer.event(sessionId, { type: "session.state", status: "running" }, last + 1);
      await barrier(peer);
      expect(
        Number(
          (await holder.query("select last_local_seq from app.work_sessions where id=$1", [sessionId]))
            .rows[0].last_local_seq,
        ),
      ).toEqual(last);
      expect(await status(sessionId)).toBe("host_offline");
      peer.event(sessionId, { type: "session.state", status: "idle" }, last + 1);
      // ADR-0200: the device's distributor starts it, after the report is stored.
      await eventually(async () => peer.pending("session.start").length === 1);
      await receipt(peer, sessionId, last + 1);
      expect(await status(sessionId)).toBe("provisioning");
      peer.event(sessionId, { type: "session.state", status: "idle" }, last + 1);
      await barrier(peer);
      expect(peer.pending("session.start")).toHaveLength(1);
    } finally {
      await peer.close();
      await device.close();
    }
  });

  it("rejects ambiguous, missing and unnegotiated retained replay boundaries", async () => {
    const { token } = await pairDevice(stack, owner, "Resume boundaries");
    const sessionId = randomUUID();
    const cursor = { sessionId, localSeq: 1 };
    const resume = { type: "resume", sessions: [], retained: [sessionId], retainedThrough: [cursor] };
    expect(DeviceToServerFrame.safeParse(resume).success).toBe(true);
    for (const malformed of [
      { retained: undefined },
      { retained: [] },
      { retainedThrough: [] },
      { retainedThrough: [{ ...cursor, sessionId: randomUUID() }] },
      { retainedThrough: [{ ...cursor, localSeq: 0 }] },
      { retained: [sessionId, sessionId], retainedThrough: [cursor, cursor] },
      { retained: [sessionId, randomUUID()], retainedThrough: [cursor, cursor] },
      {
        retained: [sessionId, sessionId.toUpperCase()],
        retainedThrough: [cursor, { ...cursor, sessionId: sessionId.toUpperCase() }],
      },
    ]) {
      expect(DeviceToServerFrame.safeParse({ ...resume, ...malformed }).success).toBe(false);
    }
    for (const offered of [false, true]) {
      const peer = await open(token);
      try {
        peer.send({ ...hello([]), eventReceipts: 1, ...(offered ? { replayBoundary: 1 } : {}) });
        const welcome = await peer.next(() => true);
        expect(welcome).toMatchObject({ type: "welcome", eventReceipts: 1 });
        if (offered) expect(welcome).toMatchObject({ replayBoundary: 1 });
        else expect(welcome).not.toHaveProperty("replayBoundary");
        const ended = closed(peer);
        peer.send(offered ? { ...resume, retainedThrough: undefined } : resume);
        expect(await ended).toBe(4426);
      } finally {
        await peer.close();
      }
    }
  });

  it("restarts a missing runtime only after its declared final retained turn report", async () => {
    const { device, sessionId, token } = await liveSession("Replay endpoint", true);
    const peer = await open(token);
    try {
      const queued = await owner.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
        body: "Held turn",
      });
      expect(queued.status).toBe(200);
      const command = await device.command("prompt", sessionId);
      const promptId = command.payload.promptId;
      device.ack(command.id);
      device.event(sessionId, { type: "prompt.started", promptId });
      await barrier(device);
      await device.close();
      const last = device.seq;
      peer.send({ ...hello([], true), eventReceipts: 1, replayBoundary: 1 });
      expect(await peer.next(() => true)).toMatchObject({ type: "welcome", replayBoundary: 1 });
      peer.send({
        type: "resume",
        sessions: [],
        retained: [sessionId],
        retainedThrough: [{ sessionId, localSeq: last + 2 }],
      });
      expect(await peer.next(() => true)).toMatchObject({
        type: "resume.ack",
        cursors: [{ sessionId, localSeq: last }],
      });
      peer.event(sessionId, { type: "session.state", status: "completed" }, last + 3);
      peer.event(sessionId, { type: "assistant.message", messageId: "a", text: "Recovered" }, last + 1);
      await receipt(peer, sessionId, last + 1);
      await barrier(peer);
      expect(await status(sessionId)).toBe("host_offline");
      expect(peer.pending("session.start")).toHaveLength(0);
      const completed = { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 2 } };
      peer.event(sessionId, completed, last + 2);
      await receipt(peer, sessionId, last + 2);
      const restart = await peer.command("session.start", sessionId);
      expect(restart.payload.resumeRuntimeSessionId).toBe(`rt-${sessionId}`);
      peer.event(sessionId, completed, last + 2);
      await barrier(peer);
      expect(peer.pending("session.start")).toHaveLength(0);
      expect(
        (await holder.query("select status from app.work_prompts where id=$1", [promptId])).rows,
      ).toEqual([{ status: "completed" }]);
    } finally {
      await peer.close();
      await device.close();
    }
  });

  it("takes back the turn of a CLI that ended while the link was down (ADR-0200)", async () => {
    const { device, sessionId, token } = await liveSession("Ended offline", true);
    const peer = await open(token);
    try {
      const queued = await owner.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
        body: "Long turn",
      });
      expect(queued.status).toBe(200);
      const command = await device.command("prompt", sessionId);
      const promptId = command.payload.promptId;
      device.ack(command.id);
      device.event(sessionId, { type: "prompt.started", promptId });
      await barrier(device);
      await device.close();
      const last = device.seq;
      peer.send({ ...hello([], true), eventReceipts: 1, replayBoundary: 1 });
      expect(await peer.next(() => true)).toMatchObject({ type: "welcome", replayBoundary: 1 });
      peer.send({
        type: "resume",
        sessions: [],
        retained: [sessionId],
        retainedThrough: [{ sessionId, localSeq: last + 2 }],
      });
      expect(await peer.next(() => true)).toMatchObject({ type: "resume.ack" });
      const usage = { inputTokens: 0, outputTokens: 0 };
      peer.event(sessionId, { type: "prompt.completed", promptId, usage, isError: true }, last + 1);
      await receipt(peer, sessionId, last + 1);
      peer.event(sessionId, { type: "session.state", status: "failed" }, last + 2);
      await receipt(peer, sessionId, last + 2);
      const start = await peer.command("session.start", sessionId);
      expect(start.payload.resumeRuntimeSessionId).toBe(`rt-${sessionId}`);
      await barrier(peer);
      expect(peer.pending("session.start")).toHaveLength(0);
      expect(await status(sessionId)).toBe("provisioning");
      const { rows } = await holder.query(
        "select status, jsonb_array_length(pause->'cuts') as cuts from app.work_prompts where id=$1",
        [promptId],
      );
      expect(rows).toEqual([{ status: "queued", cuts: 1 }]);
    } finally {
      await peer.close();
      await device.close();
    }
  });

  it("only accepts bounded, unambiguous downstream event receipts", () => {
    const cursor = { sessionId: randomUUID(), localSeq: 1 };
    const reply = { type: "event.ack", ...cursor };
    expect(EventAckFrame.parse(reply)).toEqual(reply);
    expect(ServerToDeviceFrame.parse(reply)).toEqual(reply);
    expect(DeviceToServerFrame.safeParse(reply).success).toBe(false);
    expect(EventAckFrame.safeParse({ ...reply, deviceId: randomUUID() }).success).toBe(false);
    expect(EventAckFrame.safeParse({ ...reply, localSeq: 0 }).success).toBe(false);
    expect(ResumeCursor.safeParse({ ...cursor, localSeq: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(false);
    expect(ResumeAckFrame.safeParse({ type: "resume.ack", cursors: [cursor, cursor] }).success).toBe(false);
    expect(
      DeviceToServerFrame.safeParse({ type: "resume", retained: Array(1001).fill(cursor.sessionId) }).success,
    ).toBe(false);
  });
});

describe("resume inventory", () => {
  fixtures();
  it("keeps final cursors separate from live inventory, without reviving or exposing unrelated sessions", async () => {
    const { device, sessionId, token } = await liveSession("Final receipt");
    const other = await liveSession("Other device");
    const current = await open(token);
    try {
      device.event(sessionId, { type: "session.state", status: "completed" });
      await barrier(device);
      await device.close();
      const reply = await resumeWithReceipts(current, [], [sessionId, other.sessionId, randomUUID()]);
      expect(reply.cursors).toEqual([{ sessionId, localSeq: device.seq }]);
      await barrier(current);
      expect(await status(sessionId)).toBe("completed");
      expect(current.pending("session.start")).toHaveLength(0);
    } finally {
      await current.close();
      await other.device.close();
      await device.close();
    }
  });

  it("reconciles the confirmed inventory once and only then replays the unacknowledged prompt", async () => {
    const { device, sessionId, token, deviceId } = await liveSession("Resume");
    const peer = await open(token);
    const hub = stack.built.deviceHub;
    const reconcile = vi.spyOn(hub.sessionHandler!, "onHello");
    try {
      const queued = await owner.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
        body: "Synthetic prompt",
      });
      expect(queued.status).toBe(200);
      const original = await device.command("prompt", sessionId);
      await device.close();

      peer.send(hello([]));
      const welcome = ServerToDeviceFrame.parse(await peer.next(() => true));
      expect(welcome).toMatchObject({ type: "welcome", resume: 1, drain: 1, deviceId });
      if (welcome.type !== "welcome") throw new Error("Expected welcome");
      expect(reconcile).not.toHaveBeenCalled();
      // Unlike the outstanding prompt (sent), this command is pending. Its commit triggers a live flush.
      const pending = await stack.built.core.db.withTenant(
        { organizationId: welcome.organizationId, userId: null },
        (tx) => hub.enqueue(tx, { deviceId, workSessionId: sessionId, kind: "diff.request", payload: {} }),
      );
      await holdSession(sessionId, async () => {
        peer.send({ type: "resume", sessions: [sessionId] });
        await waitingForSession();
        expect(reconcile).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ deviceId }),
          expect.objectContaining({ sessions: [sessionId] }),
          expect.any(Function),
          expect.any(Function),
        );
        await hub.requestFlush(deviceId);
        const row = await holder.query("select status from app.device_commands where id=$1", [pending]);
        expect(row.rows[0]?.status).toBe("pending");
        expect(peer.frames).toEqual([]);
      });
      expect(ServerToDeviceFrame.parse(await peer.next(() => true))).toMatchObject({ type: "resume.ack" });
      const replay = await peer.command("prompt", sessionId);
      expect(replay.id).toBe(original.id);
      const fresh = await peer.command("diff.request", sessionId);
      expect(fresh.id).toBe(pending);
      peer.ack(replay.id);
      peer.ack(fresh.id);
      await barrier(peer);
      expect(peer.pending("prompt")).toHaveLength(0);
      expect(peer.pending("diff.request")).toHaveLength(0);
      expect(peer.pending("session.start")).toHaveLength(0);
      expect(reconcile).toHaveBeenCalledTimes(1);
    } finally {
      reconcile.mockRestore();
      await peer.close();
      await device.close();
    }
  });

  it("respects unknown versus empty inventory, including a legacy reconnect after the offline grace", async () => {
    const { device, sessionId, token } = await liveSession("Inventory", true);
    await device.close();
    await eventually(async () => (await status(sessionId)) === "host_offline");
    const unknown = await open(token);
    try {
      await stage(unknown, []);
      expect(await status(sessionId)).toBe("host_offline");
      await confirm(unknown);
      await barrier(unknown);
      expect(unknown.pending("session.start")).toHaveLength(0);
      expect(await status(sessionId)).toBe("host_offline");
    } finally {
      await unknown.close();
    }
    const legacy = await open(token);
    try {
      legacy.send({ ...hello([sessionId]), resume: undefined });
      const welcome = ServerToDeviceFrame.parse(await legacy.next(() => true));
      expect(welcome.type).toBe("welcome");
      expect(welcome).not.toHaveProperty("resume");
      await barrier(legacy);
      expect(legacy.pending("session.start")).toHaveLength(0);
      expect(await status(sessionId)).toBe("idle");
      const done = closed(legacy);
      legacy.send({ type: "resume", sessions: [] });
      expect(await done).toBe(4426);
    } finally {
      await legacy.close();
    }
    const empty = await open(token);
    try {
      await stage(empty, [sessionId], true);
      await confirm(empty, []);
      const restart = await empty.command("session.start", sessionId);
      expect(restart.payload.resumeRuntimeSessionId).toBe(`rt-${sessionId}`);
      await barrier(empty);
      expect(empty.pending("session.start")).toHaveLength(0);
    } finally {
      await empty.close();
    }
  });

  it("refuses invalid directions, premature controls, malformed inventory and repeated resume on signed links", async () => {
    const { token } = await pairDevice(stack, owner, "Direction");
    const peer = await open(token);
    const reconcile = vi.spyOn(stack.built.deviceHub.sessionHandler!, "onHello");
    const sessions = Array.from({ length: 1001 }, () => randomUUID());
    const upstream = { type: "resume", sessions: sessions.slice(0, 1000) };
    const downstream = { type: "resume.ack" };
    try {
      expect(DeviceToServerFrame.safeParse(upstream).success).toBe(true);
      expect(ServerToDeviceFrame.safeParse(upstream).success).toBe(false);
      expect(DeviceToServerFrame.safeParse(downstream).success).toBe(false);
      expect(ServerToDeviceFrame.safeParse(downstream).success).toBe(true);
      for (const frame of [{ type: "resume", sessions: [] }, { ...hello(), resume: 2 }, downstream]) {
        const early = await open(token);
        try {
          const ended = closed(early);
          early.send(frame);
          expect(await ended).toBe(4426);
        } finally {
          await early.close();
        }
      }
      await stage(peer, []);
      peer.send({ type: "resume", sessions });
      peer.send({ type: "resume", sessions: ["invalid"] });
      peer.send({ type: "resume", sessions: [], deviceId: randomUUID() });
      peer.send({ type: "drain", requestId: randomUUID() });
      peer.send({ type: "projects.sync", projects: [] });
      for (const code of [
        "invalid_frame",
        "invalid_frame",
        "invalid_frame",
        "resume_required",
        "resume_required",
      ])
        expect(await peer.next(() => true)).toMatchObject({ type: "error", code });
      expect(reconcile).not.toHaveBeenCalled();
      await confirm(peer, []);
      await barrier(peer);
      const done = closed(peer);
      peer.send({ type: "resume", sessions: [] });
      peer.send({ type: "drain", requestId: randomUUID() });
      expect(await done).toBe(4426);
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(peer.frames.some((f) => f.type === "resume.ack" || f.type === "drain.ack")).toBe(false);
    } finally {
      reconcile.mockRestore();
      await peer.close();
    }
  });
});

describe("authority changes during resume", () => {
  fixtures();
  it.each([1, undefined])(
    "denies a delayed hello after revocation and an unauthenticated upgrade (resume %s)",
    async (resume) => {
      const { token, deviceId } = await pairDevice(stack, owner, "Revoked");
      await expect(FakeDevice.open(stack.baseUrl, "invalid").then((p) => p.close())).rejects.toThrow(
        "HTTP 401",
      );
      const peer = await open(token);
      try {
        const done = closed(peer);
        expect((await owner.request("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);
        peer.send({ ...hello(), resume });
        await eventually(async () => peer.closed || peer.frames.length > 0);
        expect(peer.frames.map((f) => f.type)).toEqual([]);
        expect(await done).toBe(4403);
      } finally {
        await peer.close();
      }
    },
  );

  it.each(["legacy", "negotiated"])(
    "discards the %s socket's inventory when replacement wins the device lock",
    async (kind) => {
      const { device, sessionId, token } = await liveSession(`Replaced ${kind}`);
      await device.close();
      const old = await open(token);
      const current = await open(token);
      try {
        const handler = stack.built.deviceHub.sessionHandler!;
        const reconcile = handler.onHello.bind(handler);
        const frame = holdFrame();
        const paused = vi
          .spyOn(handler, "onHello")
          .mockImplementationOnce((...args) => frame.run(() => reconcile(...args)));
        try {
          if (kind === "legacy") {
            old.send({ ...hello([]), resume: undefined });
            expect(await old.next(() => true)).toMatchObject({ type: "welcome" });
          } else {
            await stage(old, [sessionId]);
            old.send({ type: "resume", sessions: [] });
          }
          await frame.entered();
          const retired = closed(old);
          await stage(current, []);
          expect(await retired).toBe(4409);
        } finally {
          frame.release();
          paused.mockRestore();
        }
        await frame.finished();
        await confirm(current, [sessionId]);
        await barrier(current);
        expect(await status(sessionId)).toBe("idle");
        expect(current.pending("session.start")).toHaveLength(0);
        expect(old.frames.map((f) => f.type)).toEqual(kind === "legacy" ? ["runtime.config"] : []);
      } finally {
        await old.close();
        await current.close();
      }
    },
  );
});

describe("resume shutdown and timeout", () => {
  fixtures();
  it("closes a signed peer on controls before hello or binary data before resume", async () => {
    const { token } = await pairDevice(stack, owner, "Signed handshake");
    const binary = vi.spyOn(stack.built.deviceHub.browserHandler!, "onBinary");
    try {
      for (const step of ["hello", "resume"]) {
        const peer = await open(token);
        try {
          const done = closed(peer);
          if (step === "hello") peer.send({ type: "resume", sessions: [] });
          else {
            await stage(peer);
            await peer.sendBinary(Buffer.alloc(12));
          }
          expect(await done).toBe(4426);
          expect(peer.frames).toHaveLength(0);
        } finally {
          await peer.close();
        }
      }
      expect(binary).not.toHaveBeenCalled();
    } finally {
      binary.mockRestore();
    }
  });

  it("blocks binary delivery before confirmation and during signed replacement", async () => {
    const { token, deviceId } = await pairDevice(stack, owner, "Browser");
    const hub = stack.built.deviceHub;
    const attach = vi.spyOn(hub, "attach");
    const binary = vi.spyOn(hub.browserHandler!, "onBinary");
    const old = await open(token);
    const current = await open(token);
    try {
      await stage(old);
      expect(
        await hub.sendBrowserFrame(deviceId, { type: "browser.frames", sessionId: randomUUID(), on: true }),
      ).toBe("closed");
      await confirm(old, []);
      await barrier(old);
      expect(binary).not.toHaveBeenCalled();
      await old.sendBinary(Buffer.alloc(13));
      await barrier(old);
      expect(binary).toHaveBeenCalledTimes(1);

      // Deliver a buffered message as replacement initiates the close, while the old socket is still OPEN.
      const retiring = attach.mock.calls[0]![1];
      const close = retiring.close.bind(retiring);
      vi.spyOn(retiring, "close").mockImplementationOnce((...args) => {
        retiring.emit("message", Buffer.alloc(14), true);
        close(...args);
      });
      const replaced = closed(old);
      await stage(current);
      expect(await replaced).toBe(4409);
      await confirm(current, []);
      await current.sendBinary(Buffer.alloc(15));
      await barrier(current);
      expect(binary.mock.calls.map(([, data]) => data.length)).toEqual([13, 15]);
    } finally {
      attach.mockRestore();
      binary.mockRestore();
      await old.close();
      await current.close();
    }
  });

  it("keeps an aborted, replaced or revoked negotiation out of reconciliation", async () => {
    const { token, deviceId } = await pairDevice(stack, owner, "Aborted");
    const hub = stack.built.deviceHub;
    const reconcile = vi.spyOn(hub.sessionHandler!, "onHello");
    const aborted = await open(token);
    const old = await open(token);
    const current = await open(token);
    try {
      await stage(aborted, []);
      await aborted.close();
      await stage(old, []);
      const replaced = closed(old);
      await stage(current, []);
      expect(await replaced).toBe(4409);
      expect(hub.isConnectedHere(deviceId)).toBe(false);
      const revoked = closed(current);
      expect((await owner.request("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);
      expect(await revoked).toBe(4403);
      expect(reconcile).not.toHaveBeenCalled();
      expect(current.frames).toEqual([]);
    } finally {
      reconcile.mockRestore();
      await aborted.close();
      await old.close();
      await current.close();
    }
  });

  it(
    "expires an unconfirmed inventory without silently falling back to hello",
    async () => {
      const { token, deviceId } = await pairDevice(stack, owner, "Timeout");
      const peer = await open(token);
      const hub = stack.built.deviceHub;
      const reconcile = vi.spyOn(hub.sessionHandler!, "onHello");
      try {
        const done = closed(peer);
        await stage(peer, []);
        expect(await done).toBe(4400);
        expect(hub.isConnectedHere(deviceId)).toBe(false);
        expect(reconcile).not.toHaveBeenCalled();
        expect(peer.frames).toEqual([]);
      } finally {
        reconcile.mockRestore();
        await peer.close();
      }
    },
    DEVICE_RESUME_TIMEOUT_MS + 5_000,
  );
});
