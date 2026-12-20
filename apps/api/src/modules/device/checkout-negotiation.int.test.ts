import { randomUUID } from "node:crypto";
import { DeviceToServerFrame, ServerToDeviceFrame, SessionStartPayload } from "@ocw/protocol";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { pairDevice } from "../../testing-workzone";
import { holdFrame } from "./testing-frame-order";

let stack: TestStack;
let owner: TestClient;
let organizationId: string;
const peers = new Set<FakeDevice>();
const hello = {
  type: "hello",
  protocolVersion: 1,
  device: { name: "Checkout peer", platform: "linux" },
  runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
};
const observation = { kind: "commit", baseSha: "a".repeat(40) };
const started = { type: "session.started", runtime: "claude-code", runtimeSessionId: "fixture" };
const conflict = { reason: "checkout_busy", committed: true };

// Each group has a fresh owner and at most five real lookup/approval pairs.
function fixtures() {
  beforeAll(async () => {
    stack = await startTestStack();
    owner = new TestClient(stack.baseUrl);
    const setup = await owner.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Owner",
      email: "link@example.test",
      password: "synthetic-only-password",
      orgName: "Checkout negotiation fixtures",
    });
    expect(setup.status).toBe(200);
    organizationId = (setup.body!.organization as { id: string }).id;
  }, 180_000);

  afterEach(async () => {
    for (const peer of peers) await peer.close();
    peers.clear();
  });
  afterAll(async () => {
    await stack?.stop();
  });
}

async function open(token: string) {
  const peer = await FakeDevice.openPaired(stack.baseUrl, token);
  peers.add(peer);
  return peer;
}
async function welcome(peer: FakeDevice, offer: Record<string, unknown>) {
  peer.send({ ...hello, ...offer });
  const raw = await peer.next(() => true);
  const reply = ServerToDeviceFrame.parse(raw);
  expect(reply).toMatchObject({ type: "welcome", drain: 1 });
  expect(raw).toEqual(reply);
  return raw;
}

async function barrier(peer: FakeDevice) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((frame) => frame.type === "drain.ack" || frame.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}

async function start(peer: FakeDevice, name: string) {
  peer.send({
    type: "projects.sync",
    projects: [{ localId: "lp_checkout", name, gitRemote: null, defaultBranch: "main" }],
  });
  await peer.next((f) => f.type === "projects.ack");
  const projects = (await owner.request("GET", "/api/v1/projects")).body!.projects as {
    id: string;
    name: string;
  }[];
  const projectId = projects.find((item) => item.name === name)!.id;
  const result = await owner.request("POST", "/api/v1/work-sessions", { projectId, runtime: "claude-code" });
  expect(result.status).toBe(200);
  const command = await peer.command("session.start", result.body!.id as string);
  expect(command.payload).not.toHaveProperty("checkoutProjectId");
  return command;
}
async function state(sessionId: string) {
  return stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const result =
      await tx.execute(sql`select status, checkout_admission as admission, checkout_conflict as conflict,
    last_local_seq::text as cursor, runtime_session_id as runtime
    from app.work_sessions where id=${sessionId}`);
    return result.rows[0];
  });
}
function contention(commandId: string, committed = true) {
  return { type: "ack", commandId, ok: false, checkoutConflict: { ...conflict, committed } };
}
function report(startCommandId: string) {
  return { ...started, startCommandId, checkout: observation };
}

describe("checkout negotiation", () => {
  fixtures();
  it("refuses malformed offers and typed outcomes without changing a legacy welcome", async () => {
    const { token } = await pairDevice(stack, owner, "Older peer");
    for (const checkout of [0, 2, null, true, "1"]) {
      const invalid = await open(token);
      const closed = new Promise<number>((resolve) => invalid.ws.once("close", resolve));
      invalid.send({ ...hello, checkout });
      expect(await closed).toBe(4426);
    }
    const peer = await open(token);
    const legacy = await welcome(peer, {});
    expect(legacy).not.toHaveProperty("checkout");
    expect(ServerToDeviceFrame.safeParse({ ...legacy, checkout: 2 }).success).toBe(false);
    const cmd = await start(peer, "Legacy");
    expect(cmd.payload).not.toHaveProperty("checkout");
    const before = await state(cmd.sessionId);
    peer.event(cmd.sessionId, report(cmd.id), 1);
    peer.send(contention(cmd.id));
    await barrier(peer);
    expect(await state(cmd.sessionId)).toEqual(before);
    peer.ack(cmd.id);
    peer.event(cmd.sessionId, started, 1);
    await barrier(peer);
    expect(await state(cmd.sessionId)).toMatchObject({
      cursor: "1",
      runtime: "fixture",
      admission: null,
      conflict: null,
    });
  });

  it("echoes checkout independently of resume and grants only the actual start sent on this socket", async () => {
    const { token } = await pairDevice(stack, owner, "Admission");
    const peer = await open(token);
    const selected = await welcome(peer, { checkout: 1 });
    expect(selected).toMatchObject({ checkout: 1 });
    expect(selected).not.toHaveProperty("resume");
    const cmd = await start(peer, "Admission");
    expect(SessionStartPayload.parse(cmd.payload).checkout).toBe(1);
    peer.event(cmd.sessionId, report(randomUUID()), 1);
    await barrier(peer);
    expect(await state(cmd.sessionId)).toMatchObject({ cursor: "0", admission: null, runtime: null });
    peer.event(cmd.sessionId, report(cmd.id), 1);
    peer.ack(cmd.id);
    await barrier(peer);
    expect(await state(cmd.sessionId)).toMatchObject({
      cursor: "1",
      admission: observation,
      runtime: "fixture",
    });
    peer.event(cmd.sessionId, { ...report(cmd.id), checkout: { kind: "unborn" } }, 2);
    await barrier(peer);
    expect(await state(cmd.sessionId)).toMatchObject({ cursor: "1", admission: observation });
  });

  it("waits for resume before checkout and gives a receipt only to a committed observation", async () => {
    const { token } = await pairDevice(stack, owner, "Resume");
    const peer = await open(token);
    expect(await welcome(peer, { resume: 1, eventReceipts: 1, checkout: 1 })).toMatchObject({
      resume: 1,
      checkout: 1,
      eventReceipts: 1,
    });
    peer.event(randomUUID(), report(randomUUID()), 1);
    expect(await peer.next(() => true)).toMatchObject({ type: "error", code: "resume_required" });
    peer.send({ type: "resume", sessions: [] });
    expect(await peer.next(() => true)).toMatchObject({ type: "resume.ack" });
    const cmd = await start(peer, "Resume");
    peer.ack(cmd.id);
    peer.event(cmd.sessionId, report(cmd.id), 1);
    await barrier(peer);
    expect(peer.frames.filter((f) => f.type === "event.ack")).toEqual([
      { type: "event.ack", sessionId: cmd.sessionId, localSeq: 1 },
    ]);
    expect(await state(cmd.sessionId)).toMatchObject({ cursor: "1", admission: observation });
  });
});

describe("checkout replacement and contention", () => {
  fixtures();
  it.each(["admission", "contention"] as const)(
    "drops a blocked %s on the old socket and never transfers its authorization to a replacement",
    async (kind) => {
      const name = `Replacement ${kind}`;
      const { token } = await pairDevice(stack, owner, name);
      const first = await open(token);
      expect(await welcome(first, { checkout: 1 })).toMatchObject({ checkout: 1 });
      const cmd = await start(first, name);
      if (kind === "admission") first.ack(cmd.id);
      await barrier(first);
      const second = await open(token);
      const handler = stack.built.deviceHub.sessionHandler!;
      const event = handler.onEvent.bind(handler);
      const conflict = handler.onCheckoutConflict!.bind(handler);
      const frame = holdFrame();
      const paused =
        kind === "admission"
          ? vi.spyOn(handler, "onEvent").mockImplementationOnce((...args) => frame.run(() => event(...args)))
          : vi
              .spyOn(handler, "onCheckoutConflict")
              .mockImplementationOnce((...args) => frame.run(() => conflict(...args)));
      try {
        if (kind === "admission") first.event(cmd.sessionId, report(cmd.id), 1);
        else first.send(contention(cmd.id));
        await frame.entered();
        if (kind === "admission")
          expect(await welcome(second, { resume: 1, checkout: 1 })).toMatchObject({ checkout: 1, resume: 1 });
        else expect(await welcome(second, { resume: 1 })).not.toHaveProperty("checkout");
        await eventually(async () => first.closed);
      } finally {
        frame.release();
        paused.mockRestore();
      }
      await frame.finished();
      expect(await state(cmd.sessionId)).toMatchObject({
        cursor: "0",
        runtime: null,
        conflict: null,
        admission: null,
      });
      second.send({ type: "resume", sessions: kind === "admission" ? [cmd.sessionId] : [] });
      expect(await second.next(() => true)).toMatchObject({ type: "resume.ack" });
      if (kind === "contention") {
        const replay = await second.command("session.start", cmd.sessionId);
        expect(replay.id).toBe(cmd.id);
        expect(replay.payload).not.toHaveProperty("checkout");
        expect(replay.payload).not.toHaveProperty("checkoutProjectId");
        second.send(contention(cmd.id));
        second.ack(cmd.id);
        await barrier(second);
        expect(await state(cmd.sessionId)).toMatchObject({
          status: "idle",
          cursor: "0",
          conflict: null,
          admission: null,
        });
        return;
      }
      second.event(cmd.sessionId, report(cmd.id), 1);
      await barrier(second);
      expect(await state(cmd.sessionId)).toMatchObject({ cursor: "0", runtime: null, admission: null });
      const legacy = await open(token);
      expect(await welcome(legacy, { sessions: [cmd.sessionId] })).not.toHaveProperty("checkout");
      legacy.event(cmd.sessionId, report(cmd.id), 1);
      await barrier(legacy);
      expect(await state(cmd.sessionId)).toMatchObject({ cursor: "0", runtime: null, admission: null });
    },
  );

  it("only accepts a strict negative contention ACK, with no path or competitor information", () => {
    const ack = contention(randomUUID());
    expect(DeviceToServerFrame.parse(ack)).toEqual(ack);
    for (const bad of [
      { ...ack, ok: true },
      { ...ack, ok: undefined },
      { ...ack, error: "private" },
      { ...ack, commandId: "invalid" },
      { ...ack, checkoutConflict: { ...conflict, reason: "other" } },
      { ...ack, checkoutConflict: { ...conflict, path: "private" } },
      { ...ack, checkoutConflict: { ...conflict, committed: "true" } },
    ])
      expect(DeviceToServerFrame.safeParse(bad).success).toBe(false);
  });

  it.each([true, false])(
    "binds typed contention to its failed start and limits copy eligibility (%s)",
    async (committed) => {
      const name = committed ? "Committed" : "Unborn";
      const { token } = await pairDevice(stack, owner, name);
      const peer = await open(token);
      expect(await welcome(peer, { checkout: 1 })).toMatchObject({ checkout: 1 });
      const cmd = await start(peer, name);
      peer.send(contention(randomUUID(), committed));
      await barrier(peer);
      expect(await state(cmd.sessionId)).toMatchObject({ status: "provisioning", conflict: null });
      peer.send(contention(cmd.id, committed));
      await barrier(peer);
      const parked = await state(cmd.sessionId);
      expect(parked).toMatchObject({
        status: "provisioning",
        admission: null,
        conflict: {
          startCommandId: cmd.id,
          choices: committed ? ["copy", "retry", "cancel"] : ["retry", "cancel"],
        },
      });
      peer.send(contention(cmd.id, !committed));
      peer.event(cmd.sessionId, report(cmd.id), 1);
      await barrier(peer);
      expect(await state(cmd.sessionId)).toEqual(parked);
    },
  );
});
