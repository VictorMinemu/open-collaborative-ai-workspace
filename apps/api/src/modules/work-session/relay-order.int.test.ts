import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORK_SESSION_GRAINS as G, MeResponse, type PromptPayload } from "@ocw/contracts";
import { ResumeAckFrame } from "@ocw/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  Daemon,
  type EventSink,
  FakeRuntime,
  type StartSessionOptions,
} from "../../../../local-runtime/src/index";
import { type PairingReview, pairByDeviceCode } from "../../../../local-runtime/src/pair";
import { testDeviceSupervisor } from "../../../../local-runtime/src/testing-signed-device";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import { eventually, FakeDevice } from "../../testing-device";
import { approveTestDevice } from "../../testing-device-grant";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import {
  coreEffects,
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
  workSessionCore,
} from "../../testing-work-session-core";
import {
  connectWithProject,
  linkRepo,
  pairDevice,
  setAudience,
  settled,
  shareDevice,
  startSession,
} from "../../testing-workzone";

let stack: DeviceReplicas;
let owner: TestClient;
let core: Awaited<ReturnType<typeof workSessionCore>>;

beforeAll(async () => {
  stack = await startDeviceReplicas({ useListenerOrigin: true });
  owner = new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Operator",
    email: "operator@example.test",
    password: "a-test-only-password",
    orgName: "Relay fixtures",
  });
  expect(setup.status).toBe(200);
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  try {
    core = await workSessionCore(stack, owner, su);
  } finally {
    await su.end();
  }
}, 180_000);
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await core?.device.close();
  await stack?.stop();
});

const effects = (id: string) => coreEffects(stack, core.organizationId, id);

function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    pause() {
      entered.resolve();
      return release.promise;
    },
  };
}

// Only the adapter is synthetic. The daemon owns ordering, socket generations,
// local sequences and retained outcomes throughout both handshakes.
class RelayRuntime extends FakeRuntime {
  readonly turns: string[] = [];
  readonly unrelated = randomUUID();
  private sink?: EventSink;
  override async start(options: StartSessionOptions, sink: EventSink) {
    this.sink = sink;
    return super.start(options, sink);
  }
  override async prompt(_sessionId: string, prompt: PromptPayload) {
    this.turns.push(prompt.promptId);
    if (this.turns.length === 1) this.sink?.({ type: "prompt.started", promptId: this.unrelated });
    this.sink?.({ type: "prompt.started", promptId: prompt.promptId });
  }
  finish(promptId: string) {
    this.sink?.({ type: "prompt.completed", promptId, usage: { inputTokens: 2, outputTokens: 1 } });
  }
}

async function signedRuntime(home: string, runtime: RelayRuntime) {
  const profile = join(home, "profile");
  const authority = testDeviceSupervisor(stack.baseUrl);
  const name = "Retained runtime";
  let approved: Promise<unknown> | undefined;
  const options = {
    home: profile,
    serverUrl: stack.baseUrl,
    authority,
    name,
    onReview: ({ userCode }: PairingReview) => {
      approved = approveTestDevice(owner, userCode, name);
      void approved.catch(() => {});
    },
    out() {},
    warn() {},
    sleep: async (ms: number) => {
      if (!approved) throw new Error("Missing pairing review");
      await approved;
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  };
  const { deviceId } = await pairByDeviceCode(options);
  const daemon = await Daemon.create({
    home: profile,
    env: { CODEX_HOME: join(home, "codex") },
    authority,
    config: { serverUrl: stack.baseUrl, deviceId, deviceKeyRef: authority.context.reference },
    controlSocket: false,
    runtimes: [runtime],
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    link: { backoffMinMs: 50, backoffMaxMs: 100 },
  });
  try {
    const project = join(home, "relay");
    mkdirSync(project);
    const local = await daemon.registry.add(project);
    await daemon.start();
    const projectId = await eventually(async () => {
      const response = await owner.request("GET", "/api/v1/projects");
      const projects = response.body?.projects as Array<{ id: string; name: string }>;
      return projects.find((p) => p.name === local.name)?.id;
    });
    await linkRepo(stack, {
      organizationId: core.organizationId,
      unitId: core.unitId,
      projectId,
      deviceId,
      linkedBy: core.host.userId,
    });
    await settled(stack, core.organizationId);
    return { daemon, deviceId, projectId };
  } catch (error) {
    await daemon.stop();
    throw error;
  }
}

it("replays one receipt across two replicas", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-")));
  const runtime = new RelayRuntime("claude-code", 0);
  const hub = stack.built.deviceHub;
  const handler = hub.sessionHandler!;
  const remote = stack.clientOnPeer(owner);
  const receipt = gate();
  const replay = gate();
  const retired = Promise.withResolvers<void>();
  let daemon: Daemon | undefined;
  try {
    const host = await signedRuntime(home, runtime);
    daemon = host.daemon;
    const start = await remote.request("POST", "/api/v1/work-sessions", {
      projectId: host.projectId,
      visibility: { kind: "project" },
      title: "Relay",
    });
    expect(start.status).toBe(200);
    const id = String(start.body!.id);
    await eventually(async () => (await effects(id)).commands[0]?.status === "acked");
    const outsider = await subscribeTopic(
      stack.peer.baseUrl,
      stack.clientOnPeer(core.outsider.client),
      `ws:${id}`,
    );
    try {
      expect(outsider.outcome).toBe("error");
    } finally {
      outsider.close();
    }
    expect((await coreEffects(stack, core.foreignOrg, id)).commands).toHaveLength(0);
    let unrelatedCommitted = false;
    let cursor: number | undefined;
    let resumed: number | undefined;
    const write = handler.onEvent.bind(handler);
    vi.spyOn(handler, "onEvent").mockImplementation(async (...args) => {
      const committed = await write(...args);
      const event = args[1].event;
      if (args[1].sessionId === id && event.type === "prompt.started") {
        if (event.promptId === runtime.unrelated) unrelatedCommitted = committed !== undefined;
        else cursor = committed;
      }
      return committed;
    });
    const hello = handler.onHello.bind(handler);
    vi.spyOn(handler, "onHello").mockImplementation(async (...args) => {
      const cursors = await hello(...args);
      if (args[1].sessions?.includes(id)) resumed = cursors.find((c) => c.sessionId === id)?.localSeq;
      return cursors;
    });
    const deliveries: string[] = [];
    const prepare = handler.prepareCommand!.bind(handler);
    vi.spyOn(handler, "prepareCommand").mockImplementation(async (tx, device, command) => {
      if (command.workSessionId === id && command.kind === "prompt") deliveries.push(command.id);
      return prepare(tx, device, command);
    });
    const result = hub.onAck.bind(hub);
    const replies: boolean[] = [];
    vi.spyOn(hub, "onAck").mockImplementation(async (device, ack, socket) => {
      if (ack.commandId !== deliveries[0]) return result(device, ack, socket);
      replies.push(ack.ok !== false);
      if (replies.length === 1) {
        socket.terminate();
        await receipt.pause();
        await result(device, ack, socket);
        retired.resolve();
      } else {
        await replay.pause();
        await result(device, ack, socket);
      }
    });
    const a = await submitPrompt(remote, id);
    await receipt.entered;
    await replay.entered;
    receipt.release();
    await retired.promise;
    expect(cursor).toBeGreaterThan(0);
    expect(resumed).toBe(cursor);
    expect(deliveries).toEqual([deliveries[0], deliveries[0]]);
    expect(replies).toEqual([true, true]);
    expect((await effects(id)).commands[1]).toMatchObject({ id: deliveries[0], prompt: a, status: "sent" });
    const b = await submitPrompt(core.teammate.client, id);
    expect(runtime.turns).toEqual([a]);
    replay.release();
    await eventually(async () => (await effects(id)).commands[1]?.status === "acked");
    expect((await sessionView(remote, id)).prompts.map((p) => p.status)).toEqual(["running", "queued"]);
    runtime.finish(a);
    await eventually(async () => (await effects(id)).commands[2]?.status === "acked");
    runtime.finish(b);
    await eventually(async () => (await effects(id)).usage === 2);
    expect(runtime.turns).toEqual([a, b]);
    expect((await effects(id)).commands.map((c) => c.prompt)).toEqual([null, a, b]);
    expect(unrelatedCommitted).toBe(false);
  } finally {
    receipt.release();
    replay.release();
    await daemon?.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 45_000);

it("refuses an unissued acknowledgement and a queued prompt identity during hydration", async () => {
  const { device, deviceId } = core;
  const { id, command: start } = await core.start();
  device.ack(start.id);
  device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(device);
  const publication = gate();
  const claim = gate();
  const hydration = gate();
  const peerHub = stack.peer.built.deviceHub;
  const publish = peerHub.requestFlush.bind(peerHub);
  vi.spyOn(peerHub, "requestFlush").mockImplementation(async (target) => {
    if (target === deviceId) await publication.pause();
    return publish(target);
  });
  const handler = stack.built.deviceHub.sessionHandler!;
  const prepare = handler.prepareCommand!.bind(handler);
  vi.spyOn(handler, "prepareCommand").mockImplementation(async (...args) => {
    if (args[2].workSessionId === id && args[2].kind === "prompt") await claim.pause();
    return prepare(...args);
  });
  const hydrate = handler.hydrateCommand!.bind(handler);
  vi.spyOn(handler, "hydrateCommand").mockImplementation(async (host, cmd, plan) => {
    if (cmd.workSessionId === id && cmd.kind === "prompt") await hydration.pause();
    return hydrate(host, cmd, plan);
  });
  const submit = submitPrompt(stack.clientOnPeer(owner), id);
  try {
    await publication.entered;
    const saved = (await effects(id)).commands[1]!;
    expect(saved.status).toBe("pending");
    expect(device.pending("prompt").filter((f) => f.sessionId === id)).toHaveLength(0);
    publication.release();
    await claim.entered;
    expect((await effects(id)).commands[1]).toEqual(saved);
    claim.release();
    await hydration.entered;
    const a = await submit;
    const b = await submitPrompt(core.teammate.client, id);
    device.ack(randomUUID());
    device.ack(saved.id);
    await deviceBarrier(device);
    expect((await effects(id)).commands[1]).toEqual(saved);
    device.event(id, { type: "prompt.started", promptId: b });
    device.event(id, { type: "prompt.completed", promptId: b, usage: { inputTokens: 1, outputTokens: 1 } });
    await deviceBarrier(device);
    const current = await effects(id);
    expect.soft(current.commands[1]).toEqual(saved);
    expect.soft(current.usage).toBe(0);
    expect((await sessionView(owner, id)).prompts.map((p) => [p.id, p.status])).toEqual([
      [a, "dispatched"],
      [b, "queued"],
    ]);
    hydration.release();
    const command = await device.command("prompt", id);
    expect(command.id).toBe(saved.id);
    device.ack(command.id);
    device.emitTurn(id, { promptId: a, text: "First" });
    const next = await device.command("prompt", id);
    expect(next.payload.promptId).toBe(b);
    device.ack(next.id);
    device.emitTurn(id, { promptId: b, text: "Second" });
    await deviceBarrier(device);
    expect((await effects(id)).usage).toBe(2);
  } finally {
    publication.release();
    claim.release();
    hydration.release();
    await submit;
  }
}, 30_000);

async function expectParked(
  peer: FakeDevice,
  name: string,
  deviceId: string,
  id: string,
  cursor: number,
  commandId: string,
  promptId: string,
) {
  peer.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    eventReceipts: 1,
    device: { name, platform: "darwin" },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
  });
  expect(await peer.next(() => true)).toMatchObject({ type: "welcome", resume: 1, eventReceipts: 1 });
  peer.send({ type: "resume", sessions: [id], retained: [id] });
  const resume = ResumeAckFrame.parse(await peer.next(() => true));
  expect(resume.cursors).toEqual([{ sessionId: id, localSeq: cursor }]);
  await deviceBarrier(peer);
  await stack.peer.built.deviceHub.requestFlush(deviceId);
  const pending = await effects(id);
  expect(pending.commands).toHaveLength(2);
  expect(pending.commands[1]).toMatchObject({ id: commandId, prompt: promptId, status: "sent" });
  expect(peer.pending("prompt")).toHaveLength(0);
}

async function confirmOnce(peer: FakeDevice, id: string, cursor: number, commandId: string, b: string) {
  peer.ack(commandId);
  peer.ack(commandId, false, "late duplicate");
  const second = await peer.command("prompt", id);
  expect(second.payload.promptId).toBe(b);
  peer.ack(second.id);
  peer.event(id, { type: "prompt.started", promptId: b }, cursor + 1);
  peer.event(
    id,
    { type: "prompt.completed", promptId: b, usage: { inputTokens: 3, outputTokens: 2 } },
    cursor + 2,
  );
  await deviceBarrier(peer);
  const done = await effects(id);
  expect(done.commands.map((c) => c.status)).toEqual(["acked", "acked", "acked"]);
  expect(done.usage).toBe(2);
  expect(peer.pending("prompt")).toHaveLength(0);
}

it("keeps an issued prompt open across author removal until the runtime confirms its result", async () => {
  const me = MeResponse.parse((await owner.request("GET", "/api/v1/me")).body);
  await grantSessionActions(owner, me.user.id, [G.QUEUE]);
  const { deviceId, token } = await pairDevice(stack, owner, "Active writer");
  const { device, projectId } = await connectWithProject(stack, owner, token, {
    localId: randomUUID(),
    name: "In flight",
  });
  let replacement: FakeDevice | undefined;
  try {
    await shareDevice(owner, deviceId, core.teammate.userId, "plan");
    const id = await startSession(owner, device, projectId, { permissionMode: "plan" });
    await setAudience(owner, id, { kind: "people", userIds: [core.teammate.userId] });
    const a = await submitPrompt(core.teammate.client, id);
    const first = await device.command("prompt", id);
    device.event(id, { type: "prompt.started", promptId: a });
    await deviceBarrier(device);
    const cursor = device.seq;
    await device.close();
    const b = await submitPrompt(owner, id);
    const removal = await owner.request(
      "DELETE",
      `/api/v1/devices/${deviceId}/grants/user/${core.teammate.userId}`,
    );
    expect(removal.status).toBe(200);
    await settled(stack, core.organizationId);

    const peer = await FakeDevice.openPaired(stack.peer.baseUrl, token);
    replacement = peer;
    await expectParked(peer, "Active writer", deviceId, id, cursor, first.id, a);

    peer.event(
      id,
      { type: "prompt.completed", promptId: a, usage: { inputTokens: 7, outputTokens: 3 } },
      cursor + 1,
    );
    await deviceBarrier(peer);
    const terminal = await effects(id);
    expect(terminal.usage).toBe(1);
    expect(terminal.commands.map((c) => c.status)).toEqual(["acked", "sent"]);
    expect(peer.pending("prompt")).toHaveLength(0);
    await confirmOnce(peer, id, cursor + 1, first.id, b);
  } finally {
    await device.close();
    await replacement?.close();
  }
}, 30_000);

it("parks a terminal turn without a receipt and reconciles the original result once", async () => {
  const { deviceId, token } = await pairDevice(stack, owner, "Parked receipt");
  const { device, projectId } = await connectWithProject(stack, owner, token, {
    localId: randomUUID(),
    name: "Uncertain",
  });
  let replacement: FakeDevice | undefined;
  try {
    await linkRepo(stack, {
      organizationId: core.organizationId,
      unitId: core.unitId,
      projectId,
      deviceId,
      linkedBy: core.host.userId,
    });
    await settled(stack, core.organizationId);
    const id = await startSession(owner, device, projectId, { visibility: { kind: "project" } });
    const a = await submitPrompt(owner, id);
    const first = await device.command("prompt", id);
    const b = await submitPrompt(core.teammate.client, id);
    device.emitTurn(id, { promptId: a, text: "Finished" });
    await deviceBarrier(device);
    await eventually(async () => (await effects(id)).commands[1]?.status === "sent");
    const cursor = device.seq;
    await device.close();
    const peer = await FakeDevice.openPaired(stack.peer.baseUrl, token);
    replacement = peer;
    await expectParked(peer, "Parked receipt", deviceId, id, cursor, first.id, a);
    expect((await effects(id)).usage).toBe(1);
    await confirmOnce(peer, id, cursor, first.id, b);
  } finally {
    await device.close();
    await replacement?.close();
  }
}, 30_000);
