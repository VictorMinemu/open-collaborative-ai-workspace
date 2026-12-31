import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, MeResponse, WorkSessionDetail } from "@ocw/contracts";
import { ServerToDeviceFrame } from "@ocw/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, sentAgain } from "../../testing-device";
import { deviceBarrier, grantSessionActions } from "../../testing-work-session-core";
import { connectWithProject, pairDevice } from "../../testing-workzone";

let stack: TestStack;
let owner: TestClient;
let sql: pg.Client;
const peers = new Set<FakeDevice>();
const root = "/api/v1/work-sessions";
function setup() {
  beforeAll(async () => {
    vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
    stack = await startTestStack();
    sql = new pg.Client({ connectionString: stack.db.superuserUrl });
    await sql.connect();
    owner = new TestClient(stack.baseUrl);
    expect(
      (
        await owner.request("POST", "/api/v1/setup", {
          token: TEST_SETUP_TOKEN,
          name: "Owner",
          email: "owner@recovery.example.test",
          password: "only-for-this-fixture",
          orgName: "Recovery",
        })
      ).status,
    ).toBe(200);
    const me = MeResponse.parse((await owner.request("GET", "/api/v1/me")).body);
    await grantSessionActions(owner, me.user.id, [G.QUEUE]);
  }, 180_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([...peers].map((p) => p.close()));
    peers.clear();
  });
  afterAll(async () => {
    await sql?.end();
    await stack?.stop();
    vi.unstubAllEnvs();
  });
}

type Evidence = { resume?: boolean; checkout?: boolean; mode?: boolean };
async function reconnect(token: string, sessions?: string[], options: Evidence = {}) {
  const peer = await FakeDevice.openPaired(stack.baseUrl, token);
  peers.add(peer);
  peer.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    checkout: 1,
    eventReceipts: 1,
    controlTargets: 1,
    device: { name: "Recovery host", platform: "darwin", host: "desktop" },
    runtimes: [
      {
        id: "claude-code",
        installed: true,
        version: "2.1.287",
        loggedIn: true,
        capabilities: {
          supportsImages: false,
          supportsSteer: false,
          supportsResume: options.resume !== false,
          supportsPermissionModes: options.mode === false ? ["plan"] : ["default"],
        },
      },
    ],
  });
  expect(await peer.next(() => true)).toMatchObject({ type: "welcome", resume: 1, checkout: 1 });
  peer.send({ type: "resume", sessions });
  expect(await peer.next(() => true)).toMatchObject({ type: "resume.ack" });
  await deviceBarrier(peer);
  return peer;
}
async function create(options: Evidence = {}) {
  const { token } = await pairDevice(stack, owner, "Recovery host");
  const peer = await reconnect(token, []);
  peer.send({
    type: "projects.sync",
    projects: [{ localId: "lp_resume", name: "Recovery", defaultBranch: "main", gitRemote: null }],
  });
  const ack = ServerToDeviceFrame.parse(await peer.next((f) => f.type === "projects.ack"));
  if (ack.type !== "projects.ack") throw Error("No project");
  const created = await owner.request("POST", root, {
    projectId: ack.projects[0]!.projectId,
    runtime: "claude-code",
  });
  expect(created.status).toBe(200);
  const id = String(created.body!.id);
  const start = await peer.command("session.start", id);
  peer.ack(start.id);
  peer.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    ...(options.checkout === false
      ? {}
      : { startCommandId: start.id, checkout: { kind: "commit", baseSha: "a".repeat(40) } }),
  });
  peer.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(peer);
  return { id, token, peer };
}
async function detail(id: string) {
  return WorkSessionDetail.parse((await owner.request("GET", `${root}/${id}`)).body);
}
async function submit(id: string) {
  const result = await owner.request("POST", `${root}/${id}/prompts`, {
    operationId: randomUUID(),
    body: "Synthetic turn",
  });
  expect(result.status).toBe(200);
  return String(result.body!.id);
}

describe("Inventory evidence", () => {
  setup();
  it("parks an omitted inventory even inside grace and preserves the first clock until reattachment", async () => {
    const { id, token, peer } = await create();
    await peer.close();
    const unknown = await reconnect(token);
    const parked = (await detail(id)).session;
    expect(parked.status).toBe("host_offline");
    expect(parked.offlineSince).toEqual(expect.any(String));
    const task = await submit(id);
    await deviceBarrier(unknown);
    expect(unknown.pending("prompt")).toHaveLength(0);
    await unknown.close();
    const restored = await reconnect(token, [id]);
    const next = await restored.command("prompt", id);
    expect(next.payload.promptId).toBe(task);
    restored.ack(next.id);
    await deviceBarrier(restored);
    expect((await detail(id)).session.offlineSince).toBeNull();
    expect(restored.pending("prompt")).toHaveLength(0);
    expect(restored.pending("session.start")).toHaveLength(0);
  });

  it("starts a new conversation when the computer cannot prove the old one's folder", async () => {
    const { id, token, peer } = await create({ checkout: false });
    await peer.close();
    const recovery = await reconnect(token, [], { checkout: false });
    const launch = await recovery.command("session.start", id);
    expect(launch.payload).not.toHaveProperty("resumeRuntimeSessionId");
    recovery.ack(launch.id);
    await deviceBarrier(recovery);
    expect((await detail(id)).session).toMatchObject({ status: "idle", offlineSince: null });
  });

  it.each(["resume", "mode"] as const)(
    "waits for current %s evidence before a provider resume, and says so",
    async (kind) => {
      const opts = { [kind]: false };
      const { id, token, peer } = await create(opts);
      await peer.close();
      const recovery = await reconnect(token, [], opts);
      await eventually(async () => (await detail(id)).session.resuming?.state === "retrying");
      expect(recovery.pending("session.start")).toHaveLength(0);
      expect((await detail(id)).session).toMatchObject({
        status: "provisioning",
        resuming: { detail: "This session’s agent isn’t ready on the computer yet." },
      });
      expect(
        (
          await sql.query(
            "select count(*)::int n from app.device_commands where work_session_id=$1 and kind='session.start'",
            [id],
          )
        ).rows[0].n,
      ).toBe(1);
      await recovery.close();
      const ready = await reconnect(token, []);
      const launch = await ready.command("session.start", id);
      expect(launch.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
      ready.ack(launch.id);
      await deviceBarrier(ready);
      expect((await detail(id)).session).toMatchObject({ status: "idle", offlineSince: null });
    },
  );

  it("holds a queued provider launch after capabilities change and starts it again with evidence", async () => {
    const { id, peer, token } = await create();
    await peer.close();
    const restarting = await reconnect(token, []);
    const start = await restarting.command("session.start", id);
    await restarting.close();
    const incompatible = await reconnect(token, [], { resume: false });
    await eventually(async () => (await detail(id)).session.resuming?.state === "retrying");
    expect(incompatible.pending("session.start")).toHaveLength(0);
    await incompatible.close();
    const ready = await reconnect(token, []);
    const again = await ready.command("session.start", id);
    expect(again.id).not.toBe(start.id);
    expect(again.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
  });
});
describe("Command outcomes", () => {
  setup();
  it.each(["pending", "sent", "acked"] as const)(
    "reconciles a %s attempt, and says so when nobody knows whether it ran",
    async (state) => {
      const { id, peer, token } = await create();
      const hold =
        state === "pending"
          ? vi.spyOn(stack.built.deviceHub, "requestFlush").mockResolvedValue(undefined)
          : undefined;
      const task = await submit(id);
      if (state !== "pending") {
        const sent = await peer.command("prompt", id);
        if (state === "acked") peer.ack(sent.id);
      }
      const later = await submit(id);
      await deviceBarrier(peer);
      const before = await detail(id);
      const command = (
        await sql.query(
          "select id,status from app.device_commands where work_session_id=$1 and kind='prompt'",
          [id],
        )
      ).rows[0];
      expect(command.status).toBe(state);
      await peer.close();
      hold?.mockRestore();
      const next = await reconnect(token, []);
      const start = await next.command("session.start", id);
      expect(start.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
      expect(next.pending("prompt")).toHaveLength(0);
      const parked = await detail(id);
      expect(parked.prompts.find((p) => p.id === task)).toMatchObject({
        status: "queued",
        position: before.prompts[0]!.position,
        authorUserId: before.prompts[0]!.authorUserId,
      });
      expect(parked.prompts.find((p) => p.id === later)).toMatchObject({
        status: "queued",
        position: before.prompts[1]!.position,
      });
      next.ack(start.id);
      const only = await next.command("prompt", id);
      expect(only.id).not.toBe(command.id);
      expect(only.payload.promptId).toEqual(sentAgain(task));
      // ADR-0210: never the bare request again. The agent hears that it may already have had it.
      const unsure = /^The request below may or may not have reached you/;
      if (state === "pending") expect(only.payload.text).not.toMatch(unsure);
      else expect(only.payload.text).toMatch(unsure);
      next.ack(only.id);
      await deviceBarrier(next);
      expect(next.pending("prompt")).toHaveLength(0);
    },
  );

  it("retires an outstanding interrupt before a replacement can receive work", async () => {
    const { id, peer, token } = await create();
    const first = await submit(id);
    const command = await peer.command("prompt", id);
    peer.ack(command.id);
    peer.event(id, { type: "prompt.started", promptId: first });
    await deviceBarrier(peer);
    const later = await submit(id);
    expect((await owner.request("POST", `${root}/${id}/interrupt`)).status).toBe(200);
    const stop = await peer.command("interrupt", id);
    await peer.close();
    const next = await reconnect(token, []);
    const start = await next.command("session.start", id);
    expect(next.pending("interrupt")).toHaveLength(0);
    expect(
      (await sql.query("select status,error from app.device_commands where id=$1", [stop.id])).rows[0],
    ).toEqual({ status: "failed", error: "superseded: the device restarted" });
    next.ack(start.id);
    expect((await next.command("prompt", id)).payload.promptId).toBe(later);
  });
  it("keeps the fresh link online after the displaced socket's grace interval", async () => {
    const { id, peer, token } = await create();
    const current = await reconnect(token, [id]);
    await eventually(async () => peer.closed);
    const hub = stack.built.deviceHub;
    await new Promise((resolve) => setTimeout(resolve, hub.offlineGraceMs + 30));
    expect((await detail(id)).session).toMatchObject({ status: "idle", offlineSince: null });
    const task = await submit(id);
    const cmd = await current.command("prompt", id);
    expect(cmd.payload.promptId).toBe(task);
    expect(peer.pending("prompt")).toHaveLength(0);
  });
});

describe("Device refusals", () => {
  setup();
  it("keeps the first Codex prompt queued through sandbox refusal and dispatches it once on reopen", async () => {
    const { token } = await pairDevice(stack, owner, "Sandbox host");
    const { device, projectId } = await connectWithProject(
      stack,
      owner,
      token,
      { localId: "lp_codex", name: "Sandbox project" },
      { codexLoggedIn: true, codexVersion: "0.172.0" },
    );
    peers.add(device);
    const created = await owner.request("POST", root, {
      projectId,
      runtime: "codex",
      prompt: "Original request",
    });
    expect(created.status).toBe(200);
    const id = String(created.body!.id);
    const refused = await device.command("session.start", id);
    const error = "The Codex sandbox is unavailable on this device.";
    device.ack(refused.id, false, error);
    await deviceBarrier(device);
    const failed = await detail(id);
    expect(failed.session).toMatchObject({ status: "failed", lastError: error, queuedCount: 1 });
    expect(failed.prompts).toMatchObject([{ status: "queued" }]);
    expect(device.pending("prompt")).toHaveLength(0);
    const next = await submit(id);
    const reopened = await device.command("session.start", id);
    device.ack(reopened.id);
    const first = await device.command("prompt", id);
    expect(first.payload.promptId).toBe(failed.prompts[0]!.id);
    device.ack(first.id);
    device.event(id, { type: "prompt.started", promptId: failed.prompts[0]!.id });
    device.event(id, {
      type: "prompt.completed",
      promptId: failed.prompts[0]!.id,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    expect((await device.command("prompt", id)).payload.promptId).toBe(next);
    expect((await detail(id)).session.lastError).toBeNull();
    expect(device.pending("prompt")).toHaveLength(0);
  });

  it("does not resume an unbound thread on a pre-execution refusal", async () => {
    const { id, peer } = await create({ checkout: false });
    const task = await submit(id);
    const command = await peer.command("prompt", id);
    peer.ack(command.id, false, "session not active");
    const launch = await peer.command("session.start", id);
    expect(launch.payload).not.toHaveProperty("resumeRuntimeSessionId");
    expect((await detail(id)).prompts).toMatchObject([{ id: task, status: "queued" }]);
    peer.ack(launch.id);
    expect((await peer.command("prompt", id)).payload.promptId).toEqual(sentAgain(task));
  });
  it("goes on with a turn that started before a contradictory refusal, in a new process", async () => {
    const { id, peer } = await create();
    const task = await submit(id);
    const command = await peer.command("prompt", id);
    peer.event(id, { type: "prompt.started", promptId: task });
    await deviceBarrier(peer);
    expect((await detail(id)).prompts[0]?.status).toBe("running");
    peer.ack(command.id, false, "session is not active on this device");
    // ADR-0210: the computer is connected, so no other inventory follows.
    const launch = await peer.command("session.start", id);
    expect(launch.payload.resumeRuntimeSessionId).toBe(`rt-${id}`);
    expect((await detail(id)).prompts).toMatchObject([{ id: task, status: "queued" }]);
    expect(peer.pending("prompt")).toHaveLength(0);
    peer.ack(launch.id);
    const on = await peer.command("prompt", id);
    expect(on.payload.promptId).toEqual(sentAgain(task));
    expect(on.payload.text).toMatch(/^Go on with the request above/);
  });
  it("does not treat an inactive receipt as inventory for a parked session", async () => {
    const { id, peer, token } = await create();
    const task = await submit(id);
    const command = await peer.command("prompt", id);
    await peer.close();
    const unknown = await reconnect(token);
    unknown.ack(command.id, false, "session is not active on this device");
    await deviceBarrier(unknown);
    expect((await detail(id)).session.status).toBe("host_offline");
    expect(unknown.pending("session.start")).toHaveLength(0);
    expect(unknown.pending("prompt")).toHaveLength(0);
    expect((await detail(id)).prompts).toMatchObject([{ id: task, status: "queued" }]);
  });
});
