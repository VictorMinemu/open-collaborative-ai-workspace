import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  MeResponse,
  RuntimeUsageGrant,
  RuntimeUsageReceipt,
  WorkPrompt,
  WorkSession,
  WorkSessionDetail,
} from "@ocw/contracts";
import { ServerToDeviceFrame } from "@ocw/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, resumeCapabilities, sentAgain } from "../../testing-device";
import { grantSessionActions } from "../../testing-work-session-core";
import { invite, pairDevice, setAudience, shareDevice, startSession } from "../../testing-workzone";

let stack: TestStack;
let owner: TestClient;
let db: pg.Client;
const live = new Set<FakeDevice>();
const root = "/api/v1/work-sessions";
function setup() {
  beforeAll(async () => {
    stack = await startTestStack();
    owner = new TestClient(stack.baseUrl);
    const setup = await owner.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Resume owner",
      email: "owner@resume-work.example.test",
      password: "synthetic-fixture-only",
      orgName: "Work resume",
    });
    expect(setup.status).toBe(200);
    const me = MeResponse.parse((await owner.request("GET", "/api/v1/me")).body);
    await grantSessionActions(owner, me.user.id, [G.QUEUE]);
    db = new pg.Client({ connectionString: stack.db.superuserUrl });
    await db.connect();
  }, 180_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([...live].map((peer) => peer.close()));
    live.clear();
  });
  afterAll(async () => {
    await db?.end();
    await stack?.stop();
  });
}

async function barrier(peer: FakeDevice) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}
async function connect(token: string, sessions?: string[]) {
  const peer = await FakeDevice.openPaired(stack.baseUrl, token);
  live.add(peer);
  peer.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    park: 1,
    checkout: 1,
    eventReceipts: 1,
    usageReceipts: { version: 1, "claude-code": "aggregate", codex: "partial" },
    device: { name: "Wake fixture", platform: "darwin", host: "desktop" },
    runtimes: [
      {
        id: "claude-code",
        installed: true,
        version: "2.1.287",
        loggedIn: true,
        capabilities: resumeCapabilities,
      },
    ],
  });
  const offer = ServerToDeviceFrame.parse(await peer.next(() => true));
  if (offer.type !== "welcome" || !offer.park || !offer.resume || !offer.eventReceipts)
    throw new Error("Expected a negotiated resume");
  peer.send({ type: "resume", sessions });
  const reply = ServerToDeviceFrame.parse(await peer.next(() => true));
  if (reply.type !== "resume.ack" || !reply.cursors)
    throw new Error("Expected committed cursors before any command");
  for (const cursor of reply.cursors) peer.seq = Math.max(peer.seq, cursor.localSeq);
  await barrier(peer);
  return { peer, requestId: offer.park.requestId, cursors: reply.cursors };
}
async function workspace(name: string, count = 1) {
  const { token, deviceId } = await pairDevice(stack, owner, name);
  const link = await connect(token, []);
  link.peer.send({
    type: "projects.sync",
    projects: Array.from({ length: count }, (_, i) => ({
      localId: `repo-${i}`,
      name: `${name} ${i}`,
      defaultBranch: "main",
      gitRemote: null,
    })),
  });
  const synced = ServerToDeviceFrame.parse(
    await link.peer.next((f) => f.type === "projects.ack" || f.type === "error"),
  );
  if (synced.type !== "projects.ack" || synced.projects.length !== count)
    throw new Error("Missing test projects");
  const project = (index = 0) => synced.projects[index]!.projectId;
  async function start(index = 0) {
    const id = await startSession(owner, link.peer, project(index), {}, { checkout: true });
    await barrier(link.peer);
    for (const seq of [link.peer.seq - 1, link.peer.seq]) await receipt(link.peer, id, seq);
    return id;
  }
  return { ...link, token, deviceId, project, start };
}
async function detail(id: string) {
  const r = await owner.request("GET", `${root}/${id}`);
  expect(r.status).toBe(200);
  return WorkSessionDetail.parse(r.body);
}
async function suspend({ peer, requestId }: { peer: FakeDevice; requestId: string }, ...sessions: string[]) {
  peer.send({ type: "park", requestId });
  expect(await peer.next((f) => f.type === "park.ack" || f.type === "error")).toEqual({
    type: "park.ack",
    requestId,
  });
  for (const id of sessions) expect((await detail(id)).session.status).toBe("host_offline");
  await eventually(async () => peer.closed);
}
async function queue(id: string, body: string, author = owner) {
  const r = await author.request("POST", `${root}/${id}/prompts`, { body });
  expect(r.status).toBe(200);
  return WorkPrompt.parse(r.body);
}
async function receipt(peer: FakeDevice, id: string, localSeq: number) {
  expect(await peer.next((f) => f.type === "event.ack" || f.type === "error")).toEqual({
    type: "event.ack",
    sessionId: id,
    localSeq,
  });
}
async function event(peer: FakeDevice, id: string, body: Record<string, unknown>) {
  peer.event(id, body);
  await receipt(peer, id, peer.seq);
}
async function run(peer: FakeDevice, id: string) {
  const prompt = await queue(id, "First turn");
  const command = await peer.command("prompt", id);
  expect(command.payload.promptId).toBe(prompt.id);
  peer.ack(command.id);
  await event(peer, id, { type: "prompt.started", promptId: prompt.id });
  return { prompt, command };
}
async function approval(peer: FakeDevice, id: string) {
  const approvalId = randomUUID();
  await event(peer, id, {
    type: "approval.requested",
    approvalId,
    tool: "Edit",
    summary: "Edit a fixture",
    paths: ["src/example.ts"],
  });
  expect((await detail(id)).session.status).toBe("waiting_approval");
  return approvalId;
}

describe("Negotiated parking", () => {
  setup();
  it("keeps an unconfirmed start ahead of queued work when the waking peer omits inventory", async () => {
    const w = await workspace("Unconfirmed start");
    const created = await owner.request("POST", root, { projectId: w.project() });
    expect(created.status).toBe(200);
    const { id } = WorkSession.parse(created.body);
    const start = await w.peer.command("session.start", id);
    await suspend(w, id);
    const intent = await queue(id, "After provisioning");
    const { peer } = await connect(w.token);
    const pending = await detail(id);
    expect(pending.session.status).toBe("host_offline");
    expect(pending.prompts).toMatchObject([{ id: intent.id, position: intent.position, status: "queued" }]);
    expect(peer.pending("prompt")).toHaveLength(0);
    expect(peer.pending("session.start")).toHaveLength(0);
    await peer.close();
    const resumed = await connect(w.token, []);
    const replay = await resumed.peer.command("session.start", id);
    expect(replay.id).toBe(start.id);
    expect((await detail(id)).session.offlineSince).toBe(pending.session.offlineSince);
    resumed.peer.ack(replay.id);
    const next = await resumed.peer.command("prompt", id);
    expect(next.payload.promptId).toBe(intent.id);
    resumed.peer.ack(next.id);
    await barrier(resumed.peer);
    expect((await detail(id)).session.offlineSince).toBeNull();
    expect(resumed.peer.pending("prompt")).toHaveLength(0);
    expect(resumed.peer.pending("session.start")).toHaveLength(0);
  });

  it("releases one queued prompt after the last approval and its turn end on wake", async () => {
    const w = await workspace("Pending decisions");
    const id = await w.start();
    const active = await run(w.peer, id);
    const first = await approval(w.peer, id);
    const second = await approval(w.peer, id);
    await suspend(w, id);
    const intent = await queue(id, "After decisions");
    const { peer } = await connect(w.token, [id]);
    for (const item of [first, second]) {
      expect((await detail(id)).session.status).toBe("waiting_approval");
      expect(peer.pending("prompt")).toHaveLength(0);
      await event(peer, id, { type: "approval.resolved", approvalId: item, decision: "expired" });
    }
    expect(peer.pending("prompt")).toHaveLength(0);
    await event(peer, id, {
      type: "prompt.completed",
      promptId: active.prompt.id,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    const resumed = await detail(id);
    expect(resumed.approvals.map((a) => a.status)).toEqual(["expired", "expired"]);
    expect(resumed.prompts).toMatchObject([
      { id: active.prompt.id, status: "completed" },
      { id: intent.id, status: "dispatched", position: intent.position },
    ]);
    const next = await peer.command("prompt", id);
    expect(next.payload.promptId).toBe(intent.id);
    peer.ack(next.id);
    await barrier(peer);
    expect(peer.pending("prompt")).toHaveLength(0);
  });

  it("restores running, waiting and idle together, with one metered turn and one authorized follow-up", async () => {
    const w = await workspace("Live sessions", 3);
    const running = await w.start(0),
      waiting = await w.start(1),
      idle = await w.start(2);
    const a = await run(w.peer, running);
    const grant = RuntimeUsageGrant.parse(a.command.payload.executionGrant);
    const usage = RuntimeUsageReceipt.parse({
      version: 1,
      id: grant.id,
      grantId: grant.id,
      ordinal: 1,
      sessionId: running,
      promptId: a.prompt.id,
      model: grant.model,
      runtime: "claude-code",
      result: "completed",
      evidence: { coverage: "aggregate", inputTokens: 31, outputTokens: 7 },
    });
    async function deliver(peer: FakeDevice) {
      peer.send({ type: "usage.receipt", receipt: usage });
      expect(await peer.next((f) => f.type === "usage.ack" || f.type === "error")).toMatchObject({
        type: "usage.ack",
        id: grant.id,
        accepted: true,
      });
    }
    await deliver(w.peer);
    const firstCursor = w.peer.seq;
    await run(w.peer, waiting);
    const approvalId = await approval(w.peer, waiting);
    const secondCursor = w.peer.seq;
    const writer = await invite(stack, owner, "writer@resume-work.example.test", "Writer", "developer");
    await grantSessionActions(owner, writer.userId, [G.QUEUE]);
    await shareDevice(owner, w.deviceId, writer.userId);
    await setAudience(owner, running, { kind: "people", userIds: [writer.userId] });
    await suspend(w, running, waiting, idle);
    const rejected = await queue(running, "Former author", writer.client);
    const next = await queue(running, "Follow-up");
    await setAudience(owner, running, { kind: "owner" });
    const wake = await connect(w.token, [running, waiting, idle]);
    expect(wake.cursors).toEqual(
      expect.arrayContaining([
        { sessionId: running, localSeq: firstCursor },
        { sessionId: waiting, localSeq: secondCursor },
      ]),
    );
    expect(wake.cursors).toHaveLength(3);
    expect((await detail(running)).session.status).toBe("running");
    expect((await detail(idle)).session.status).toBe("idle");
    const pending = await detail(waiting);
    expect(pending.session.status).toBe("waiting_approval");
    expect(pending.approvals).toMatchObject([{ id: approvalId, status: "pending" }]);
    const { peer } = wake;
    expect(peer.pending("prompt")).toHaveLength(0);
    expect(peer.pending("session.start")).toHaveLength(0);
    await deliver(peer);
    const completed = {
      type: "prompt.completed",
      promptId: a.prompt.id,
      usage: { inputTokens: 54, outputTokens: 20 },
    };
    await event(peer, running, completed);
    peer.event(running, completed, peer.seq);
    const sent = await peer.command("prompt", running);
    expect(sent.payload.promptId).toBe(next.id);
    peer.ack(sent.id);
    await barrier(peer);
    const state = await detail(running);
    expect(state.prompts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: a.prompt.id, status: "completed" }),
        expect.objectContaining({ id: rejected.id, status: "failed", position: rejected.position }),
        expect.objectContaining({ id: next.id, status: "dispatched", position: next.position }),
      ]),
    );
    expect(state.events.filter((e) => e.event.type === "prompt.completed")).toHaveLength(1);
    expect(peer.pending("prompt")).toHaveLength(0);
    expect(
      (
        await db.query(
          "select a.state,a.coverage,u.input_tokens from app.usage_attempts a join app.ai_usage_records u on u.id=a.ledger_id where u.work_session_id=$1",
          [running],
        )
      ).rows,
    ).toEqual([{ state: "settled", coverage: "aggregate", input_tokens: 31 }]);
    const path = `${root}/${waiting}/approvals/${approvalId}`;
    expect((await owner.request("POST", path, { decision: "deny" })).status).toBe(200);
    expect((await owner.request("POST", path, { decision: "once" })).status).toBe(409);
    const answer = await peer.command("approval.resolve", waiting);
    expect(answer.payload).toMatchObject({ approvalId, decision: "deny" });
    peer.ack(answer.id);
    await event(peer, waiting, { type: "approval.resolved", approvalId, decision: "deny" });
    expect((await detail(waiting)).session.status).toBe("running");
    expect(peer.pending("approval.resolve")).toHaveLength(0);
  });
});
describe("Session recovery", () => {
  setup();
  it("retains an unknown inventory and only requeues unstarted work on confirmed death", async () => {
    const w = await workspace("Unknown inventory", 2);
    const unstarted = await w.start(0),
      active = await w.start(1);
    const running = await run(w.peer, active);
    const waiting = await approval(w.peer, active);
    const hold = vi.spyOn(stack.built.deviceHub, "requestFlush").mockResolvedValue(undefined);
    const queued = await queue(unstarted, "Keep my place");
    const later = await queue(unstarted, "After the first");
    const [original] = (
      await db.query(
        "select id, status from app.device_commands where work_session_id=$1 and kind='prompt'",
        [unstarted],
      )
    ).rows;
    expect(original.status).toBe("pending");
    await suspend(w, unstarted, active);
    hold.mockRestore();
    const unknown = await connect(w.token);
    expect(unknown.peer.pending("session.start")).toHaveLength(0);
    expect((await detail(active)).session.status).toBe("host_offline");
    expect(unknown.peer.pending("prompt")).toHaveLength(0);
    await suspend(unknown, unstarted, active);
    const { peer } = await connect(w.token, []);
    const first = await peer.command("session.start", unstarted);
    expect(first.payload.resumeRuntimeSessionId).toBe(`rt-${unstarted}`);
    const other = await peer.command("session.start", active);
    expect(other.payload.resumeRuntimeSessionId).toBe(`rt-${active}`);
    expect(peer.pending("prompt")).toHaveLength(0);
    const stopped = await detail(active);
    expect(stopped.prompts).toMatchObject([{ id: running.prompt.id, status: "queued" }]);
    expect(stopped.approvals).toMatchObject([{ id: waiting, status: "expired" }]);
    expect((await detail(unstarted)).prompts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: queued.id, status: "queued", position: queued.position }),
        expect.objectContaining({ id: later.id, status: "queued", position: later.position }),
      ]),
    );
    peer.ack(first.id);
    const retry = await peer.command("prompt", unstarted);
    expect(retry.id).not.toBe(original.id);
    expect(retry.payload.promptId).toEqual(sentAgain(queued.id));
    peer.ack(retry.id);
    peer.ack(other.id);
    // ADR-0200: the turn that was cut goes on in the same conversation, without the approval of before.
    const on = await peer.command("prompt", active);
    expect(on.payload).toMatchObject({
      promptId: sentAgain(running.prompt.id),
      text: expect.stringMatching(/^Go on with the request above/),
    });
    peer.ack(on.id);
    await barrier(peer);
    expect(peer.pending("prompt")).toHaveLength(0);
    expect(peer.pending("session.start")).toHaveLength(0);
  });

  it("makes a revocation terminal even when the previous socket has already parked", async () => {
    const w = await workspace("Revoked host");
    const id = await w.start();
    const { prompt } = await run(w.peer, id);
    const approvalId = await approval(w.peer, id);
    await suspend(w, id);
    expect((await owner.request("DELETE", `/api/v1/devices/${w.deviceId}`)).status).toBe(200);
    await eventually(
      async () =>
        (await db.query("select status from app.work_sessions where id=$1", [id])).rows[0].status ===
        "failed",
    );
    expect((await db.query("select status from app.work_prompts where id=$1", [prompt.id])).rows).toEqual([
      { status: "failed" },
    ]);
    expect((await db.query("select status from app.work_approvals where id=$1", [approvalId])).rows).toEqual([
      { status: "expired" },
    ]);
    await expect(FakeDevice.openPaired(stack.baseUrl, w.token).then((peer) => peer.close())).rejects.toThrow(
      /HTTP (401|403)/,
    );
  });

  it("same-process sleep preserves a running approval and queued prompts", async () => {
    const w = await workspace("Retained state");
    const id = await w.start();
    const current = await run(w.peer, id);
    const waiting = await approval(w.peer, id);
    const queued = await queue(id, "Second");
    await suspend(w, id);
    const parked = (await detail(id)).session;
    expect(parked.offlineSince).toEqual(expect.any(String));
    const unknown = await connect(w.token);
    expect((await detail(id)).session).toMatchObject({
      status: "host_offline",
      offlineSince: parked.offlineSince,
    });
    const later = await queue(id, "Third");
    await suspend(unknown, id);
    expect((await detail(id)).session.offlineSince).toBe(parked.offlineSince);
    const wake = await connect(w.token, [id]);
    const d = await detail(id);
    expect(d.session).toMatchObject({ status: "waiting_approval", offlineSince: null });
    expect(d.approvals).toMatchObject([{ id: waiting, status: "pending" }]);
    expect(wake.peer.pending("session.start")).toHaveLength(0);
    expect(wake.peer.pending("prompt")).toHaveLength(0);
    await event(wake.peer, id, { type: "approval.resolved", approvalId: waiting, decision: "expired" });
    await event(wake.peer, id, {
      type: "prompt.completed",
      promptId: current.prompt.id,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    const next = await wake.peer.command("prompt", id);
    expect(next.payload.promptId).toBe(queued.id);
    wake.peer.ack(next.id);
    await barrier(wake.peer);
    expect((await detail(id)).prompts.find((p) => p.id === later.id)).toMatchObject({
      status: "queued",
      position: later.position,
    });
    expect(wake.peer.pending("prompt")).toHaveLength(0);
  });
});
