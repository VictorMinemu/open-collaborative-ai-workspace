import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, MeResponse, WorkSessionDetail } from "@ocw/contracts";
import { tenantOf } from "@ocw/db";
import { DeviceToServerFrame, ServerToDeviceFrame } from "@ocw/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { moveToNewOrganization } from "../../testing-dictation";
import { grantSessionActions } from "../../testing-work-session-core";
import { invite, pairDevice, pairLegacyDevice, startSession } from "../../testing-workzone";
import { holdFrame } from "./testing-frame-order";

let stack: DeviceReplicas;
let owner: TestClient;
let holder: pg.Client;
const sockets = new Set<FakeDevice>();
const grace = 30_127;

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", String(grace));
  stack = await startDeviceReplicas();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Power owner",
    email: "owner@power.example.test",
    password: "fixture-owner-only-123",
    orgName: "Park fixtures",
  });
  expect(setup.status).toBe(200);
  holder = new pg.Client({ connectionString: stack.db.superuserUrl });
  await holder.connect();
}, 180_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...sockets].map((peer) => peer.close()));
  sockets.clear();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await holder?.end();
  await stack?.stop();
});

function hello() {
  return {
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    eventReceipts: 1,
    park: 1,
    device: { name: "Power peer", platform: "darwin", host: "desktop" },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
  };
}
async function open(token: string, url = stack.baseUrl) {
  const peer = await FakeDevice.openPaired(url, token);
  sockets.add(peer);
  return peer;
}
async function barrier(peer: FakeDevice) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}
async function stage(token: string, url = stack.baseUrl) {
  const peer = await open(token, url);
  peer.send(hello());
  const welcome = ServerToDeviceFrame.parse(
    await peer.next((f) => f.type === "welcome" || f.type === "error"),
  );
  expect(welcome).toMatchObject({
    type: "welcome",
    resume: 1,
    drain: 1,
    park: { version: 1, requestId: expect.any(String) },
  });
  if (welcome.type !== "welcome" || !welcome.park) throw new Error("Missing park offer");
  return { peer, requestId: welcome.park.requestId };
}
async function resume(peer: FakeDevice, sessions: string[]) {
  peer.send({ type: "resume", sessions });
  const reply = ServerToDeviceFrame.parse(
    await peer.next((f) => f.type === "resume.ack" || f.type === "error" || f.type === "command"),
  );
  expect(reply.type).toBe("resume.ack");
  await barrier(peer);
  return reply;
}
async function ready(name: string, client = owner, url = stack.baseUrl) {
  const { token, deviceId } = await pairDevice(stack, client, name);
  const { peer, requestId } = await stage(token, url);
  await resume(peer, []);
  peer.send({
    type: "projects.sync",
    projects: [{ localId: "local", name, defaultBranch: "main", gitRemote: null }],
  });
  const sync = ServerToDeviceFrame.parse(await peer.next((f) => f.type === "projects.ack"));
  if (sync.type !== "projects.ack" || !sync.projects[0]) throw new Error("No synced project");
  const projectId = sync.projects[0].projectId;
  const id = await startSession(client, peer, projectId);
  await barrier(peer);
  for (const localSeq of [peer.seq - 1, peer.seq])
    expect(await peer.next((f) => f.type === "event.ack")).toEqual({
      type: "event.ack",
      sessionId: id,
      localSeq,
    });
  return { peer, token, deviceId, requestId, id, projectId };
}
async function status(id: string, client = owner) {
  const res = await client.request("GET", `/api/v1/work-sessions/${id}`);
  expect(res.status).toBe(200);
  return WorkSessionDetail.parse(res.body).session.status;
}
async function rejectPark(peer: FakeDevice, requestId: string) {
  peer.send({ type: "park", requestId });
  expect(await peer.next((f) => f.type === "error" || f.type === "park.ack")).toMatchObject({
    type: "error",
    code: "park_unavailable",
  });
  await barrier(peer);
}
async function waitForLock() {
  await eventually(async () => {
    await holder.query("select pg_stat_clear_snapshot()");
    const { rows } = await holder.query(
      "select exists(select 1 from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked",
    );
    return rows[0].blocked;
  });
}
function parked(peer: FakeDevice, requestId: string) {
  peer.send({ type: "park", requestId });
}

it("strictly bounds each park, receipt and one-use offer on the version 1 wire", () => {
  const requestId = randomUUID();
  const welcome = {
    type: "welcome",
    deviceId: randomUUID(),
    organizationId: randomUUID(),
    park: { version: 1, requestId },
  };
  expect(DeviceToServerFrame.parse(hello())).toMatchObject({ park: 1 });
  expect(ServerToDeviceFrame.parse(welcome)).toEqual(welcome);
  for (const park of [0, 2, true, "1", null, { version: 1 }])
    expect(DeviceToServerFrame.safeParse({ ...hello(), park }).success).toBe(false);
  for (const park of [
    { version: 2, requestId },
    { version: 1, requestId, sessionId: randomUUID() },
    { version: 1, requestId: "bad" },
  ])
    expect(ServerToDeviceFrame.safeParse({ ...welcome, park }).success).toBe(false);
  for (const [type, schema] of [
    ["park", DeviceToServerFrame],
    ["park.ack", ServerToDeviceFrame],
  ] as const) {
    expect(schema.parse({ type, requestId })).toEqual({ type, requestId });
    for (const bad of [
      { type },
      { type, requestId: "x".repeat(4096) },
      { type, requestId, organizationId: randomUUID() },
      { type, requestId, reason: "stop" },
    ])
      expect(schema.safeParse(bad).success).toBe(false);
  }
});

it("commits the earlier event and parks only the signed owner before the receipt and a short wake", async () => {
  const me = MeResponse.parse((await owner.request("GET", "/api/v1/me")).body);
  await grantSessionActions(owner, me.user.id, [G.QUEUE]);
  const { peer, id, deviceId, token, requestId } = await ready("Short sleep");
  const started = Date.now();
  const seq = peer.seq + 1;
  const handler = stack.built.deviceHub.sessionHandler;
  if (!handler) throw new Error("No session handler");
  const hold = holdFrame();
  const original = handler.onOffline.bind(handler);
  vi.spyOn(handler, "onOffline").mockImplementationOnce((...args) => hold.run(() => original(...args)));
  await holder.query("begin");
  try {
    await holder.query("select id from app.work_sessions where id=$1 for update", [id]);
    peer.event(id, { type: "assistant.message", messageId: randomUUID(), text: "Before park" }, seq);
    parked(peer, requestId);
    parked(peer, requestId);
    peer.event(id, { type: "session.state", status: "failed" }, seq + 1);
    await waitForLock();
    expect(peer.frames.some((f) => f.type === "park.ack")).toBe(false);
  } finally {
    await holder.query("rollback");
  }
  const received = () =>
    peer.next((f) => f.type === "event.ack" || f.type === "park.ack" || f.type === "error");
  try {
    expect(await received()).toEqual({ type: "event.ack", sessionId: id, localSeq: seq });
    await hold.entered();
    expect(stack.built.deviceHub.isConnectedHere(deviceId)).toBe(false);
    expect(peer.frames.some((f) => f.type === "park.ack")).toBe(false);
    // Readers on other replicas cannot see half of the offline transition.
    expect((await holder.query("select status from app.devices where id=$1", [deviceId])).rows).toEqual([
      { status: "online" },
    ]);
  } finally {
    hold.release();
  }
  expect(await received()).toEqual({ type: "park.ack", requestId });
  const remote = stack.clientOnPeer(owner);
  expect(await status(id, remote)).toBe("host_offline");
  await eventually(async () => peer.closed);
  expect(peer.frames.some((f) => f.type === "park.ack" || f.type === "event.ack")).toBe(false);
  expect(stack.built.deviceHub.isConnectedHere(deviceId)).toBe(false);
  const queued = await remote.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "Wake once" });
  expect(queued.status).toBe(200);
  expect(queued.body?.status).toBe("queued");
  expect(peer.pending("prompt")).toHaveLength(0);
  const next = await stage(token, stack.peer.baseUrl);
  expect(next.requestId).not.toBe(requestId);
  expect(await status(id)).toBe("host_offline");
  expect(next.peer.pending("prompt")).toHaveLength(0);
  next.peer.send({ type: "resume", sessions: [id] });
  expect(await next.peer.next((f) => f.type === "resume.ack" || f.type === "command")).toEqual({
    type: "resume.ack",
    cursors: [{ sessionId: id, localSeq: seq }],
  });
  const prompt = await next.peer.command("prompt", id);
  expect(prompt.payload.promptId).toBe(queued.body?.id);
  next.peer.ack(prompt.id);
  await rejectPark(next.peer, requestId);
  expect(next.peer.pending("prompt")).toHaveLength(0);
  expect(await status(id)).not.toBe("host_offline");
  expect(Date.now() - started).toBeLessThan(grace);
});

it("leaves drain independent and refuses pre-resume, unsolicited and unsigned notices", async () => {
  const { token } = await pairDevice(stack, owner, "Not offered");
  const plain = await open(token);
  const { park: _, ...noPark } = hello();
  plain.send(noPark);
  expect(await plain.next((f) => f.type === "welcome")).not.toHaveProperty("park");
  await resume(plain, []);
  await rejectPark(plain, randomUUID());
  const { peer, requestId } = await stage(token);
  parked(peer, requestId);
  expect(await peer.next((f) => f.type === "error")).toMatchObject({ code: "resume_required" });
  await resume(peer, []);
  await rejectPark(peer, randomUUID());
  peer.send({ type: "drain", requestId });
  expect(await peer.next((f) => f.type === "drain.ack")).toEqual({ type: "drain.ack", requestId });
  // Use the upgrading member for both review decisions and the device inventory.
  const { client } = await invite(stack, owner, "upgrade@power.example.test", "Upgrade", "developer");
  const legacy = await pairLegacyDevice(stack, client, "Legacy sleep");
  expect((await client.request("GET", "/api/v1/devices")).body?.devices).toContainEqual(
    expect.objectContaining({ id: legacy.deviceId, status: "offline", lastSeenAt: null }),
  );
  // ADR-0104 transition mode admits the unbound peer, but never with park authority, even when offered.
  const unsigned = await open(legacy.token);
  unsigned.send(hello());
  expect(await unsigned.next((f) => f.type === "welcome")).not.toHaveProperty("park");
  await resume(unsigned, []);
  await rejectPark(unsigned, requestId);
  await unsigned.close();
  const upgraded = await pairDevice(stack, client, "Legacy sleep", "darwin", legacy.deviceId);
  expect(upgraded.deviceId).toBe(legacy.deviceId);
  const old = await open(upgraded.token);
  old.send(noPark);
  expect(await old.next((f) => f.type === "welcome")).not.toHaveProperty("park");
  await resume(old, []);
  await rejectPark(old, requestId);
  await old.close();
  expect((await client.request("GET", "/api/v1/devices")).body?.devices).toContainEqual(
    expect.objectContaining({ id: legacy.deviceId, status: "online" }),
  );
});

it("discards a delayed park across replicas after a signed connection is replaced", async () => {
  const { peer, token, id, requestId } = await ready("Replacement");
  const hub = stack.built.deviceHub;
  const hold = holdFrame();
  const original = hub.park.bind(hub);
  vi.spyOn(hub, "park").mockImplementationOnce((...args) => hold.run(() => original(...args)));
  parked(peer, requestId);
  try {
    await hold.entered();
    const next = await stage(token, stack.peer.baseUrl);
    await resume(next.peer, [id]);
    await rejectPark(next.peer, requestId);
    hold.release();
    await hold.finished();
    await barrier(next.peer);
    expect(await status(id)).toBe("idle");
    expect(peer.frames.some((f) => f.type === "park.ack")).toBe(false);
  } finally {
    hold.release();
  }
});

it("cannot park a second organization's session by borrowing its request id", async () => {
  const guest = await invite(stack, owner, "guest@power.example.test", "Visitor", "developer");
  await moveToNewOrganization(holder, guest.userId, "admin");
  const local = await ready("Original");
  const foreign = await ready("Foreign", guest.client, stack.peer.baseUrl);
  await rejectPark(foreign.peer, local.requestId);
  await rejectPark(local.peer, foreign.requestId);
  parked(local.peer, local.requestId);
  expect(await local.peer.next((f) => f.type === "park.ack" || f.type === "error")).toEqual({
    type: "park.ack",
    requestId: local.requestId,
  });
  expect(await status(local.id)).toBe("host_offline");
  expect(await status(foreign.id, guest.client)).toBe("idle");
  expect((await owner.request("GET", `/api/v1/work-sessions/${foreign.id}`)).status).toBe(404);
  await barrier(foreign.peer);
});

it("uses the heartbeat deadline and grace after abrupt loss, ignoring a timer from a previous network", async () => {
  const hub = stack.built.deviceHub;
  expect(hub.offlineGraceMs).toBe(grace);
  const intervals = vi.spyOn(globalThis, "setInterval");
  const { peer, id, token, deviceId } = await ready("Silent peer");
  const idleIndex = intervals.mock.calls.findIndex(([, ms]) => ms === 15_000);
  expect(idleIndex).toBeGreaterThanOrEqual(0);
  // Drive only the real link's own timers. Keep the database driver and socket I/O on real time.
  clearInterval(intervals.mock.results[idleIndex]!.value);
  const idle = intervals.mock.calls[idleIndex]![0];
  if (typeof idle !== "function") throw new Error("Missing idle timer");
  intervals.mockRestore();
  const deadlines = vi.spyOn(globalThis, "setTimeout");
  const heartbeat = vi.spyOn(hub, "touch");
  const anchor = Date.now();
  const clock = vi.spyOn(Date, "now");
  try {
    for (const elapsed of [15_000, 30_000, 45_000]) {
      clock.mockReturnValue(anchor + elapsed);
      idle();
      peer.send({ type: "heartbeat" });
      await barrier(peer);
    }
    expect(heartbeat).toHaveBeenCalledTimes(1);
    for (const elapsed of [15_000, 30_000, 45_000, 60_000]) {
      clock.mockReturnValue(anchor + 45_000 + elapsed);
      idle();
      expect(peer.closed).toBe(false);
      expect(hub.isConnectedHere(deviceId)).toBe(true);
    }
    clock.mockReturnValue(anchor + 45_000 + 75_000);
    idle();
  } finally {
    clock.mockRestore();
  }
  async function takeDeadline() {
    await eventually(async () => deadlines.mock.calls.some(([, ms]) => ms === grace));
    const index = deadlines.mock.calls.findIndex(([, ms]) => ms === grace);
    clearTimeout(deadlines.mock.results[index]!.value);
    const callback = deadlines.mock.calls[index]![0];
    if (typeof callback !== "function") throw new Error("Missing grace timer");
    deadlines.mockClear();
    return callback;
  }
  const elapsed = await takeDeadline();
  expect(await status(id)).toBe("idle");
  elapsed();
  await eventually(async () => (await status(id)) === "host_offline");
  const wake = await stage(token);
  await resume(wake.peer, [id]);
  expect(await status(id)).toBe("idle");
  await wake.peer.close();
  const late = await takeDeadline();
  const replacement = await stage(token, stack.peer.baseUrl);
  await resume(replacement.peer, [id]);
  const tx = vi.spyOn(stack.built.core.db, "withTenant");
  late();
  expect(tx.mock.calls.length).toBeGreaterThan(0);
  await tx.mock.results[0]!.value;
  await barrier(replacement.peer);
  expect(await status(id)).toBe("idle");
  expect((await holder.query("select status from app.devices where id=$1", [deviceId])).rows).toEqual([
    { status: "online" },
  ]);
});

it("survives a park receipt lost after commit and a wake without a second notice", async () => {
  const { client } = await invite(stack, owner, "loss@power.example.test", "Receipt owner", "developer");
  const { peer, token, id, requestId } = await ready("Lost receipt", client);
  const handler = stack.built.deviceHub.sessionHandler;
  if (!handler) throw new Error("Missing session handler");
  const original = handler.onOffline.bind(handler);
  vi.spyOn(handler, "onOffline").mockImplementationOnce(async (device, tx) => {
    if (!tx) throw new Error("Expected the same park transaction");
    await original(device, tx);
    tenantOf(tx).afterCommit(() => peer.ws.terminate());
  });
  parked(peer, requestId);
  await eventually(async () => peer.closed);
  expect(peer.frames.some((f) => f.type === "park.ack")).toBe(false);
  expect(await status(id, client)).toBe("host_offline");
  const wake = await stage(token, stack.peer.baseUrl);
  await resume(wake.peer, [id]);
  await rejectPark(wake.peer, requestId);
  expect(await status(id, client)).toBe("idle");
  await wake.peer.close();
  const immediate = await stage(token);
  await resume(immediate.peer, [id]);
  expect(await status(id, client)).toBe("idle");
  expect(immediate.peer.pending("session.start")).toHaveLength(0);
});
