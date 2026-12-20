import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { type SessionFileSelection, SessionFilesQueryFrame } from "@ocw/protocol";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { grantSessionActions } from "../../testing-work-session-core";
import { pairDevice } from "../../testing-workzone";
import { createPermissionService } from "../organization";
import { holdFrame } from "./testing-frame-order";

let stack: DeviceReplicas;
let owner: TestClient;
let organizationId: string;
let userId: string;
const peers = new Set<FakeDevice>();
beforeAll(async () => {
  stack = await startDeviceReplicas();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "File owner",
    email: "file-relay@example.test",
    password: "disposable-fixture-password",
    orgName: "File relay",
  });
  expect(setup.status).toBe(200);
  organizationId = (setup.body!.organization as { id: string }).id;
  userId = (setup.body!.user as { id: string }).id;
}, 180_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...peers].map((peer) => peer.close()));
  peers.clear();
});
afterAll(async () => {
  await stack?.stop();
});

async function barrier(peer: FakeDevice) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
  // next() consumed the one permitted receipt. A duplicate must not remain in the inbox.
  expect(peer.frames.filter((f) => f.type === "drain.ack" && f.requestId === requestId)).toHaveLength(0);
}
async function open(
  token: string,
  checkouts: { sessionId: string; checkoutGeneration: string }[] = [],
  refs = true,
  baseUrl = stack.baseUrl,
) {
  const peer = await FakeDevice.openPaired(baseUrl, token);
  peers.add(peer);
  peer.send({
    type: "hello",
    protocolVersion: 1,
    checkout: 1,
    resume: 1,
    eventReceipts: 1,
    sessionFiles: 1,
    ...(refs ? { promptFileRefs: 1 } : {}),
    device: { name: "Files fixture", platform: "linux" },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
  });
  const welcome = await peer.next((f) => f.type === "welcome");
  expect(welcome).toMatchObject({ checkout: 1, resume: 1, eventReceipts: 1, sessionFiles: 1 });
  expect(welcome.promptFileRefs).toBe(refs ? 1 : undefined);
  peer.send({ type: "resume", sessions: checkouts.map((c) => c.sessionId), checkouts });
  expect(await peer.next((f) => f.type === "resume.ack" || f.type === "error")).toMatchObject({
    type: "resume.ack",
  });
  await barrier(peer);
  return peer;
}
async function start() {
  const name = randomUUID();
  const { token, deviceId } = await pairDevice(stack, owner, name);
  const peer = await open(token);
  peer.send({
    type: "projects.sync",
    projects: [{ localId: "lp_files", name, gitRemote: null, defaultBranch: "main" }],
  });
  await peer.next((f) => f.type === "projects.ack");
  const projects = (await owner.request("GET", "/api/v1/projects")).body!.projects as {
    id: string;
    name: string;
  }[];
  const projectId = projects.find((p) => p.name === name)!.id;
  const created = await owner.request("POST", "/api/v1/work-sessions", { projectId, runtime: "claude-code" });
  expect(created.status).toBe(200);
  const sessionId = created.body!.id as string;
  const start = await peer.command("session.start", sessionId);
  expect(start.payload).toMatchObject({ checkout: 1 });
  const checkoutGeneration = randomUUID();
  const report = {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: randomUUID(),
    startCommandId: start.id,
    checkout: { kind: "commit", baseSha: "a".repeat(40) },
    checkoutGeneration,
  };
  const target = (built = stack.built) =>
    built.core.db.withTenant({ organizationId, userId }, (tx) =>
      built.deviceHub.sessionFileTarget(tx, createPermissionService(built.core), {
        deviceId,
        sessionId,
        projectId,
      }),
    );
  expect(await target()).toBeNull();
  peer.event(sessionId, { ...report, startCommandId: randomUUID() }, 1);
  await barrier(peer);
  expect(await target()).toBeNull();
  peer.event(sessionId, report, 1);
  await barrier(peer);
  expect(await target()).toMatchObject({
    deviceId,
    sessionId,
    projectId,
    checkoutGeneration,
    promptFileRefs: true,
  });
  peer.event(sessionId, { ...report, checkoutGeneration: randomUUID() }, 2);
  await barrier(peer);
  expect(await target(stack.peer.built)).toMatchObject({ checkoutGeneration, promptFileRefs: true });
  return { token, deviceId, sessionId, projectId, peer, start, checkoutGeneration, target };
}
const search = { kind: "search" as const, prefix: "docs/" };
const selected = (): SessionFileSelection => ({
  path: "docs/Design 文.md",
  identity: "a".repeat(43),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
});
async function query(peer: FakeDevice) {
  return SessionFilesQueryFrame.parse(await peer.next((f) => f.type === "session.files.query"));
}
function answer(peer: FakeDevice, frame: SessionFilesQueryFrame, file = selected()) {
  const { requestId, sessionId, checkoutGeneration, deadline } = frame;
  const result = { ok: true as const, files: [file], truncated: false };
  peer.send({ type: "session.files.result", requestId, sessionId, checkoutGeneration, deadline, result });
  return result;
}

it("delivers one authenticated result across replicas while an ordered event is held, then drains and resumes", async () => {
  const t = await start();
  const { peer, sessionId, checkoutGeneration } = t;
  const handler = stack.built.deviceHub.sessionHandler!;
  const original = handler.onEvent.bind(handler);
  const held = holdFrame();
  vi.spyOn(handler, "onEvent").mockImplementationOnce((...args) => held.run(() => original(...args)));
  peer.event(sessionId, { type: "session.state", status: "idle" }, 2);
  try {
    await held.entered();
    peer.ack(t.start.id);
    for (const built of [stack.built, stack.peer.built]) {
      const target = await t.target(built);
      if (!target) throw Error("missing current lease");
      const result = built.deviceHub.lookupSessionFiles(createPermissionService(built.core), target, search);
      const request = await query(peer);
      expect(request).toMatchObject({ sessionId, checkoutGeneration, query: search });
      answer(peer, { ...request, requestId: randomUUID() });
      answer(peer, request, { ...selected(), path: `docs/${"a".repeat(33_000)}` });
      answer(peer, request, { ...selected(), expiresAt: new Date(Date.now() - 1000).toISOString() });
      answer(peer, { ...request, sessionId: randomUUID() });
      answer(peer, { ...request, checkoutGeneration: randomUUID() });
      answer(peer, { ...request, deadline: new Date(Date.now() + 15_000).toISOString() });
      answer(peer, request, { ...selected(), path: "other/private.md" });
      const expected = answer(peer, request);
      answer(peer, request, { ...selected(), path: "docs/duplicate.md" });
      expect(await result).toEqual(expected);
    }
  } finally {
    held.release();
  }
  await held.finished();
  await barrier(peer);
  expect(
    peer.frames.filter((f) => f.type === "event.ack" && f.sessionId === sessionId && f.localSeq === 2),
  ).toHaveLength(1);
  const state = await stack.built.core.db.withTenant(
    { organizationId, userId: null },
    async (tx) =>
      (
        await tx.execute(sql`
    select (select count(*)::int from app.device_commands where id=${t.start.id} and status='acked') as acks,
      exists(select from app.stream_events where stream_id=${`ws:${sessionId}`} and payload::text like ${`%${checkoutGeneration}%`}) as leaked,
      exists(select from app.device_commands where work_session_id=${sessionId} and kind::text='session.files.query') as persisted
  `)
      ).rows[0],
  );
  expect(state).toEqual({ acks: 1, leaked: false, persisted: false });
  const resumed = await open(t.token, [{ sessionId, checkoutGeneration }], false);
  const current = await t.target(stack.peer.built);
  expect(current).toMatchObject({ checkoutGeneration, promptFileRefs: false });
  const result = stack.built.deviceHub.lookupSessionFiles(
    createPermissionService(stack.built.core),
    current!,
    search,
  );
  const expected = answer(resumed, await query(resumed));
  expect(await result).toEqual(expected);
  await barrier(resumed);
}, 60_000);

it("drops an old connection, delayed and cancelled replies without stalling the ordered drain", async () => {
  const t = await start();
  t.peer.ack(t.start.id);
  await barrier(t.peer);
  const other = stack.peer.built;
  const perms = createPermissionService(other.core);
  const old = (await t.target(other))!;
  const pending = other.deviceHub.lookupSessionFiles(perms, old, search);
  const stale = await query(t.peer);
  // The old response is already claimed when the second listener wins the device row.
  // Deliberately lose the first handover hint and let the original authority check run.
  const previous = stack.built.deviceHub;
  const check = previous.withCurrentSocket.bind(previous);
  const held = holdFrame();
  vi.spyOn(previous, "withCurrentSocket").mockImplementationOnce((...args) => held.run(() => check(...args)));
  answer(t.peer, stale);
  let dropped = 0;
  const publish = other.core.bus.publish.bind(other.core.bus);
  vi.spyOn(other.core.bus, "publish").mockImplementation((topic, body) => {
    if (!dropped && body.includes('"op":"replaced"') && body.includes(old.proof.c)) {
      dropped++;
      return Promise.resolve();
    }
    return publish(topic, body);
  });
  const checkoutGeneration = randomUUID();
  let next: FakeDevice;
  try {
    await held.entered();
    next = await open(t.token, [{ sessionId: t.sessionId, checkoutGeneration }], true, stack.peer.baseUrl);
    expect(dropped).toBe(1);
  } finally {
    held.release();
  }
  await held.finished();
  expect(await pending).toBeNull();
  expect(await other.deviceHub.lookupSessionFiles(perms, old, search)).toBeNull();
  const fresh = (await t.target(other))!;
  expect(fresh.checkoutGeneration).toBe(checkoutGeneration);
  const timeout = other.deviceHub.lookupSessionFiles(perms, fresh, search, { timeoutMs: 500 });
  const late = await query(next);
  await barrier(next);
  expect(await timeout).toBeNull();
  answer(next, late);
  const stop = new AbortController();
  const cancelled = other.deviceHub.lookupSessionFiles(perms, fresh, search, { signal: stop.signal });
  const paused = await query(next);
  stop.abort();
  expect(await cancelled).toBeNull();
  answer(next, paused);
  await barrier(next);
  const valid = other.deviceHub.lookupSessionFiles(perms, fresh, search);
  const expected = answer(next, await query(next));
  expect(await valid).toEqual(expected);
  expect(next.frames.filter((f) => f.type === "session.files.query")).toEqual([]);
}, 60_000);

it("cancels before a delayed subscription can send and caps in-flight checks on the signed owner", async () => {
  const t = await start();
  const other = stack.peer.built;
  const perms = createPermissionService(other.core);
  const target = (await t.target(other))!;
  const held = holdFrame();
  const original = other.core.bus.subscribe.bind(other.core.bus);
  const spy = vi
    .spyOn(other.core.bus, "subscribe")
    .mockImplementation((channel, listener) =>
      channel.startsWith("ocw:session-files:reply:")
        ? held.run(() => original(channel, listener))
        : original(channel, listener),
    );
  try {
    const pending = other.deviceHub.lookupSessionFiles(perms, target, search, { timeoutMs: 500 });
    await held.entered();
    const timeout = Promise.withResolvers<"too slow">();
    const timer = setTimeout(() => timeout.resolve("too slow"), 2_000);
    try {
      expect(await Promise.race([pending, timeout.promise])).toBeNull();
    } finally {
      clearTimeout(timer);
    }
  } finally {
    held.release();
    spy.mockRestore();
  }
  await held.finished();
  await barrier(t.peer);
  expect(t.peer.frames.filter((f) => f.type === "session.files.query")).toHaveLength(0);
  const waiting = [];
  for (let i = 0; i < 4; i++) {
    const pending = other.deviceHub.lookupSessionFiles(perms, target, search);
    waiting.push({ pending, frame: await query(t.peer) });
  }
  expect(await other.deviceHub.lookupSessionFiles(perms, target, search)).toBeNull();
  await barrier(t.peer);
  expect(t.peer.frames.filter((f) => f.type === "session.files.query")).toHaveLength(0);
  for (const { pending, frame } of waiting) {
    const expected = answer(t.peer, frame);
    expect(await pending).toEqual(expected);
  }
}, 60_000);

it("requires fresh live inventory after a same-session reopen and preserves the initial checkout evidence", async () => {
  const t = await start();
  const { peer, sessionId } = t;
  peer.ack(t.start.id);
  peer.event(sessionId, { type: "session.state", status: "idle" }, 2);
  peer.event(sessionId, { type: "session.state", status: "completed" }, 3);
  await barrier(peer);
  expect(await t.target()).toBeNull();
  const grants = await grantSessionActions(owner, userId, [G.PROMPT, G.QUEUE]);
  try {
    const submitted = await owner.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
      body: "Reopen the example",
    });
    expect(submitted.status).toBe(200);
    const restart = await peer.command("session.start", sessionId);
    expect(restart.payload).not.toHaveProperty("checkout");
    const started = { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() };
    const checkoutGeneration = randomUUID();
    peer.event(
      sessionId,
      { ...started, startCommandId: restart.id, checkout: { kind: "non_git" }, checkoutGeneration },
      4,
    );
    await barrier(peer);
    expect(await t.target()).toBeNull();
    peer.ack(restart.id);
    peer.event(sessionId, started, 4);
    peer.event(sessionId, { type: "session.state", status: "idle" }, 5);
    await barrier(peer);
    expect(await t.target()).toBeNull();
    const resumed = await open(t.token, [{ sessionId, checkoutGeneration }]);
    const target = await t.target(stack.peer.built);
    expect(target).toMatchObject({ sessionId, checkoutGeneration, promptFileRefs: true });
    const result = stack.peer.built.deviceHub.lookupSessionFiles(
      createPermissionService(stack.peer.built.core),
      target!,
      search,
    );
    const expected = answer(resumed, await query(resumed));
    expect(await result).toEqual(expected);
    const evidence = await stack.built.core.db.withTenant(
      { organizationId, userId },
      async (tx) =>
        (await tx.execute(sql`select checkout_admission from app.work_sessions where id=${sessionId}`))
          .rows[0],
    );
    expect(evidence).toEqual({ checkout_admission: { kind: "commit", baseSha: "a".repeat(40) } });
  } finally {
    for (const id of grants.values())
      expect((await owner.request("DELETE", `/api/v1/permission-rules/${id}`)).status).toBe(200);
  }
}, 60_000);
