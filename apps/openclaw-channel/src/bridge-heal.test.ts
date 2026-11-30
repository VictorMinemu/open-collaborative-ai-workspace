/**
 * 07.13.1.1.1 (D-03): the bridge's self-heal for OpenClaw's stale agent-database owner.
 *   - Identity errors only from errors a dispatch throws: the same bot's turn is dispatched again after ~5 s (a new
 *     inbound id); the second consecutive identity error (the third when all are the admission one) asks for a heal; a
 *     successful dispatch of that bot or any other error resets its streak; reply text never starts one.
 *   - The heal drains the cell first: new turns wait undispatched, the restart happens only after every other turn has
 *     ended; a drain timeout resumes dispatching, kills nothing and answers RUNTIME_FAILURE_REPLY.
 *   - A restart posts RESTARTING_REPLY once; the triggering turn is acknowledged before the signal (review HI-03) and
 *     re-run once from the heal record by the fresh process; held turns rethrow on abort and are replayed. The drain
 *     also waits for forced refreshes in flight, and a running sign-in refuses the heal (review CR-02).
 * Driven against the fake Agent Channel API over HTTP, with OpenClaw replaced by a scripted port (short delays).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentChannelRuntimeHealReport, CellAgent, CellProvider } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import {
  type BridgeOptions,
  createBridge,
  FAILURE_REPLY,
  type OpenClawPort,
  RESTARTING_REPLY,
  RUNTIME_FAILURE_REPLY,
} from "./bridge.js";
import { createGatewayHeal, type GatewayHeal } from "./gateway-heal.js";
import type { MappedMention } from "./mention-mapper.js";
import { type FakeAgentChannelApi, startFakeAgentChannelApi } from "./testing/fake-agent-channel-api.js";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./testing/fixtures/openclaw-2026.9.7-failure-copies.json", import.meta.url), "utf8"),
) as { identityErrors: Array<{ id: string; message: string }> };
const messageOf = (id: string) => FIXTURE.identityErrors.find((e) => e.id === id)?.message ?? "missing";
const CREATION = messageOf("agent-creation-target");
const BORROWER = messageOf("agent-database-borrower");
const ADMISSION = messageOf("session-database-admission");

function bot(id: string, handle: string, displayName: string): CellAgent {
  return {
    id,
    handle,
    displayName,
    avatarUrl: null,
    description: null,
    instructions: "",
    status: "ready",
    modelRef: "fake/mock-1",
    model: { provider: "mock", providerId: "fake", id: "mock-1" },
    capabilities: { tools: ["ocw_agent_card"] },
  };
}
const A = bot("0a000000-0000-4000-8000-0000000000a1", "ana-bot", "Ana Bot");
const B = bot("0a000000-0000-4000-8000-0000000000b1", "bea-bot", "Bea Bot");
const C = bot("0a000000-0000-4000-8000-0000000000c1", "cai-bot", "Cai Bot");
const FAKE: CellProvider = {
  id: "fake",
  kind: "mock",
  api: "openai-completions",
  baseUrl: "http://fake-model:18999/v1",
  apiKey: "mock-key-not-secret",
  models: ["mock-1"],
};
const ANA = { kind: "user" as const, id: "u-ana", displayName: "Ana" };
const NONE = { untrustedOutput: false, sideEffecting: false };

function mention(n: number, agent: CellAgent) {
  return {
    eventId: `evt-${n}`,
    seq: n,
    type: "agent.mention.v1",
    organizationId: "cell-1",
    cellId: "cell-1",
    agent: { id: agent.id, handle: agent.handle, displayName: agent.displayName },
    conversation: { id: "conv-1", kind: "channel", name: "eng" },
    thread: { rootMessageId: "msg-root-1" },
    message: {
      id: `msg-${n}`,
      text: `@${agent.handle} hello`,
      createdAt: "2026-11-30T10:30:00.000Z",
      author: ANA,
      mentions: [{ kind: "agent", id: agent.id }],
    },
    threadHistory: [],
    roster: [{ ...ANA, role: "member" }],
    turn: {
      tools: ["ocw_agent_card"],
      toolFlags: { ocw_agent_card: NONE },
      memory: [],
      now: null,
      maxToolCalls: 8,
      maxWebCalls: 5,
    },
  };
}
const frame = (n: number, agent: CellAgent) => ({
  seq: n,
  type: "agent.mention.v1",
  data: mention(n, agent),
});

/** One scripted dispatch of a bot: it may wait, deliver texts, throw. */
type Step = { wait?: Promise<void>; texts?: string[]; throws?: Error };
type ScriptedPort = OpenClawPort & {
  dispatched: Array<{ agentId: string; inbound: string; at: number }>;
  scripts: Map<string, Step[]>;
};

function scriptedPort(): ScriptedPort {
  const port: ScriptedPort = {
    dispatched: [],
    scripts: new Map(),
    async dispatchMention(m: MappedMention, deliver) {
      port.dispatched.push({
        agentId: m.ocwAgentId,
        inbound: m.inboundMessageId ?? m.eventId,
        at: Date.now(),
      });
      const step = port.scripts.get(m.ocwAgentId)?.shift() ?? {
        texts: [`Hi from ${m.ocwAgentId.slice(-2)}.`],
      };
      if (step.wait) await step.wait;
      for (const text of step.texts ?? []) await deliver(text);
      if (step.throws) throw step.throws;
      return { task: null };
    },
    async reconcile(cell) {
      return {
        changed: false,
        results: cell.agents.map((a) => ({ agentId: a.id, status: "ready" as const })),
      };
    },
  };
  return port;
}

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

let api: FakeAgentChannelApi;
let port: ScriptedPort;
let logs: string[];
let stream: AbortController;
let dir: string;

async function bridge(over: Partial<BridgeOptions> = {}) {
  const client = createAgentChannelClient({
    apiUrl: api.url,
    token: () => api.token,
    backoff: { baseMs: 5, maxMs: 20 },
  });
  const b = createBridge({
    client,
    port,
    signal: stream.signal,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    typingIntervalMs: 50,
    retryDelayMs: 5,
    dispatchAttempts: 3,
    identityRetryMs: 40,
    healDrainMs: 300,
    healRestartWaitMs: 300,
    ...over,
  });
  await b.refreshCell();
  return b;
}

/** A heal that answers `outcome` without draining, recording each request. */
function fakeHeal(outcome: "restarting" | "refused") {
  const requests: string[] = [];
  const heal: GatewayHeal = {
    async request({ agentId }) {
      requests.push(agentId);
      return outcome;
    },
    async takeReplay() {
      return [];
    },
  };
  return { heal, requests };
}

/** The real heal (temp state dir, the flag on, no grace), with a fake kill and a captured report. */
function realHeal(onKill: () => void = () => undefined) {
  const kills: string[][] = [];
  const reports: AgentChannelRuntimeHealReport[] = [];
  const requests: string[] = [];
  const inner = createGatewayHeal({
    stateDir: dir,
    env: { OCW_CELL_RESTARTABLE: "1" },
    report: async (body) => {
      reports.push(body);
    },
    kill: () => {
      // What was posted when the signal went out.
      kills.push(api.messages.map((m) => m.text));
      onKill();
    },
    graceMs: 0,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  // Recorded when the drain starts (the gate is paused from then on), after the heal's own checks.
  const heal: GatewayHeal = {
    request(req) {
      return inner.request({
        ...req,
        drain: () => {
          requests.push(req.agentId);
          return req.drain();
        },
      });
    },
    takeReplay: () => inner.takeReplay(),
  };
  return { heal, kills, reports, requests };
}

/** A keep-alive whose pause resolves when the test says so (a refresh still running in OpenClaw). */
function heldKeepAlive() {
  let release: () => void = () => undefined;
  const idle = new Promise<void>((r) => {
    release = r;
  });
  const calls: string[] = [];
  const keepAlive: NonNullable<BridgeOptions["keepAlive"]> = {
    async handle() {},
    pause() {
      calls.push("pause");
      return idle;
    },
    resume() {
      calls.push("resume");
    },
  };
  return { keepAlive, calls, release };
}

const texts = () => api.messages.map((m) => m.text);
const keys = () => api.messages.map((m) => m.idempotencyKey);

beforeEach(async () => {
  api = await startFakeAgentChannelApi({
    agents: [structuredClone(A), structuredClone(B), structuredClone(C)],
    providers: [FAKE],
  });
  port = scriptedPort();
  logs = [];
  stream = new AbortController();
  dir = mkdtempSync(path.join(tmpdir(), "ocw-bridge-heal-"));
});

afterEach(async () => {
  stream.abort();
  await api.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the identity streak (D-03): same bot, consecutive dispatches, thrown errors only", () => {
  it("one identity error: the same turn again ~5 s later with a new inbound id; success → no heal (tracer)", async () => {
    const { heal, requests } = fakeHeal("refused");
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { texts: ["Back."] }]);
    const b = await bridge({ heal });
    await b.handleFrame(frame(1, A));

    expect(port.dispatched.map((d) => d.inbound)).toEqual(["evt-1", "evt-1:2"]);
    const [first, second] = port.dispatched;
    expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(35);
    expect(texts()).toEqual(["Back."]);
    expect(requests).toEqual([]);

    // The success reset A's streak: one more identity error is again only a retry.
    port.scripts.set(A.id, [{ throws: new Error(BORROWER) }, { texts: ["Again."] }]);
    await b.handleFrame(frame(2, A));
    expect(requests).toEqual([]);
    expect(texts()).toEqual(["Back.", "Again."]);
  });

  it("two consecutive identity errors ask for one heal for that bot; refused → RUNTIME_FAILURE_REPLY keyed :failed", async () => {
    const { heal, requests } = fakeHeal("refused");
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { throws: new Error(BORROWER) }]);
    const b = await bridge({ heal });
    await b.handleFrame(frame(1, A));

    expect(port.dispatched).toHaveLength(2);
    expect(requests).toEqual([A.id]);
    expect(texts()).toEqual([RUNTIME_FAILURE_REPLY]);
    expect(keys()).toEqual(["evt:evt-1:failed"]);
    expect(RUNTIME_FAILURE_REPLY).toBe(
      "Something went wrong in my runtime. Ask an admin to restart the bots runtime.",
    );
  });

  it("the admission error needs three in a row: a third dispatch first, then the heal", async () => {
    const { heal, requests } = fakeHeal("refused");
    port.scripts.set(A.id, [
      { throws: new Error(ADMISSION) },
      { throws: new Error(ADMISSION) },
      { throws: new Error(ADMISSION) },
    ]);
    const b = await bridge({ heal });
    await b.handleFrame(frame(1, A));
    expect(port.dispatched.map((d) => d.inbound)).toEqual(["evt-1", "evt-1:2", "evt-1:3"]);
    expect(requests).toEqual([A.id]);

    // Two admission errors, then a success: no heal.
    port.scripts.set(A.id, [
      { throws: new Error(ADMISSION) },
      { throws: new Error(ADMISSION) },
      { texts: ["Ok."] },
    ]);
    await b.handleFrame(frame(2, A));
    expect(requests).toEqual([A.id]);
    expect(texts().at(-1)).toBe("Ok.");
  });

  it("any other error in between resets the streak", async () => {
    const { heal, requests } = fakeHeal("refused");
    port.scripts.set(A.id, [
      { throws: new Error(CREATION) },
      { throws: new Error("the model timed out") },
      { throws: new Error(CREATION) },
      { texts: ["Fine."] },
    ]);
    const b = await bridge({ heal });
    await b.handleFrame(frame(1, A));
    expect(port.dispatched).toHaveLength(4);
    expect(requests).toEqual([]);
    expect(texts()).toEqual(["Fine."]);
  });

  it("another bot's identity error never counts toward this bot's streak", async () => {
    const { heal, requests } = fakeHeal("refused");
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { texts: ["A ok."] }]);
    port.scripts.set(B.id, [{ throws: new Error(CREATION) }, { texts: ["B ok."] }]);
    const b = await bridge({ heal });
    await Promise.all([b.handleFrame(frame(1, A)), b.handleFrame(frame(2, B))]);
    expect(requests).toEqual([]);
    expect(texts().sort()).toEqual(["A ok.", "B ok."]);
  });

  it("a reply text equal to an identity message is a normal reply and never starts a streak", async () => {
    const { heal, requests } = fakeHeal("refused");
    port.scripts.set(A.id, [{ texts: [CREATION] }]);
    const b = await bridge({ heal });
    await b.handleFrame(frame(1, A));
    expect(texts()).toEqual([CREATION]);

    // Had the text counted, this single thrown error would be the second of a streak.
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { texts: ["Ok."] }]);
    await b.handleFrame(frame(2, A));
    expect(requests).toEqual([]);
    expect(texts()).toEqual([CREATION, "Ok."]);
  });

  it("without a heal, identity errors take the usual retry path and FAILURE_REPLY", async () => {
    port.scripts.set(A.id, [
      { throws: new Error(CREATION) },
      { throws: new Error(CREATION) },
      { throws: new Error(CREATION) },
    ]);
    const b = await bridge();
    await b.handleFrame(frame(1, A));
    expect(port.dispatched).toHaveLength(3);
    expect(texts()).toEqual([FAILURE_REPLY]);
  });
});

describe("the drain and the restart (D-03): never cut another turn", () => {
  // Review HI-03: the trigger A is acknowledged (its handler returns, so its seq and every finished turn after it are
  // committed) BEFORE the signal, and kept in the heal record for one re-run; only the held C is left for the stream.
  it("B mid-turn, C held: the kill waits for B and for A's acknowledgement; A recorded for re-run, C left for replay", async () => {
    let aSettled = "";
    let aSettledAtKill = "";
    const { heal, kills, reports, requests } = realHeal(() => {
      aSettledAtKill = aSettled;
    });
    const bRelease = deferred();
    port.scripts.set(B.id, [{ wait: bRelease.promise, texts: ["B done."] }]);
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { throws: new Error(CREATION) }]);
    const b = await bridge({ heal, healDrainMs: 5_000, healRestartWaitMs: 5_000 });

    const bTurn = b.handleFrame(frame(1, B));
    await until(() => port.dispatched.some((d) => d.agentId === B.id));
    const aTurn = b.handleFrame(frame(2, A)).then(
      () => {
        aSettled = "resolved";
        return "resolved";
      },
      () => "rejected",
    );
    await until(() => requests.length === 1);
    const cTurn = b.handleFrame(frame(3, C)).then(
      () => "resolved",
      () => "rejected",
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(port.dispatched.some((d) => d.agentId === C.id)).toBe(false);
    expect(kills).toEqual([]);

    bRelease.resolve();
    await bTurn;
    await until(() => kills.length === 1);
    expect(kills[0]).toContain("B done.");
    expect(kills[0]).toContain(RESTARTING_REPLY);
    expect(aSettledAtKill).toBe("resolved");
    expect(await aTurn).toBe("resolved");
    expect(reports).toEqual([{ reason: "agent_db_identity", agentId: A.id, restarting: true }]);
    const record = JSON.parse(readFileSync(path.join(dir, "ocw-heal.json"), "utf8")) as {
      replay: Array<{ type: string; seq: number; data: { eventId: string } }>;
    };
    expect(record.replay.map((f) => [f.type, f.seq, f.data.eventId])).toEqual([
      ["agent.mention.v1", 2, "evt-2"],
    ]);

    // SIGTERM: OpenClaw stops the account, the stream signal aborts.
    stream.abort();
    expect(await cTurn).toBe("rejected");
    expect(port.dispatched.some((d) => d.agentId === C.id)).toBe(false);
    expect(texts().filter((t) => t === RESTARTING_REPLY)).toHaveLength(1);
    expect(keys()).toContain("evt:evt-2:restarting");
    expect(texts()).not.toContain(RUNTIME_FAILURE_REPLY);
    expect(texts()).not.toContain(FAILURE_REPLY);
    expect(RESTARTING_REPLY).toBe(
      "Something went wrong in my runtime. I'm restarting it and will answer here in a minute.",
    );
    expect(logs).toContain(
      `restarting the OpenClaw gateway process after repeated agent database identity errors (bot ${A.id})`,
    );
  });

  it("drain timeout: nothing killed, dispatching resumes (C answers), refused reported, A answers RUNTIME_FAILURE_REPLY", async () => {
    const { heal, kills, reports, requests } = realHeal();
    const bRelease = deferred();
    port.scripts.set(B.id, [{ wait: bRelease.promise, texts: ["B late."] }]);
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { throws: new Error(CREATION) }]);
    const b = await bridge({ heal, healDrainMs: 300 });

    const bTurn = b.handleFrame(frame(1, B));
    await until(() => port.dispatched.some((d) => d.agentId === B.id));
    const aTurn = b.handleFrame(frame(2, A));
    await until(() => requests.length === 1);
    const cTurn = b.handleFrame(frame(3, C));
    await new Promise((r) => setTimeout(r, 50));
    expect(port.dispatched.some((d) => d.agentId === C.id)).toBe(false);

    await aTurn;
    await cTurn;
    expect(kills).toEqual([]);
    expect(port.dispatched.some((d) => d.agentId === C.id)).toBe(true);
    expect(texts()).toContain("Hi from c1.");
    expect(api.messages.find((m) => m.text === RUNTIME_FAILURE_REPLY)?.idempotencyKey).toBe(
      "evt:evt-2:failed",
    );
    expect(texts()).not.toContain(RESTARTING_REPLY);
    expect(reports).toEqual([{ reason: "agent_db_identity", agentId: A.id, restarting: false }]);

    bRelease.resolve();
    await bTurn;
    expect(texts()).toContain("B late.");
  });

  it("restarting, but the process is not stopped in time: dispatching resumes and the trigger is answered here", async () => {
    const { heal } = fakeHeal("restarting");
    port.scripts.set(A.id, [
      { throws: new Error(CREATION) },
      { throws: new Error(CREATION) },
      { texts: ["A back."] },
    ]);
    const b = await bridge({ heal, healRestartWaitMs: 100 });
    await b.handleFrame(frame(1, A));
    expect(texts()).toEqual([RESTARTING_REPLY]);
    await until(() => texts().includes("A back."));
    expect(keys()).toEqual(["evt:evt-1:restarting", "evt:evt-1"]);
    expect(texts()).not.toContain(RUNTIME_FAILURE_REPLY);

    await b.handleFrame(frame(2, C));
    expect(texts().at(-1)).toBe("Hi from c1.");
  });

  // Review CR-02: a forced refresh OpenClaw is still running holds the signal; a sign-in refuses the heal.
  it("the kill waits for a refresh in flight (keep-alive paused first), and nothing is killed while it runs", async () => {
    const { heal, kills } = realHeal();
    const ka = heldKeepAlive();
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { throws: new Error(CREATION) }]);
    const b = await bridge({ heal, keepAlive: ka.keepAlive, healDrainMs: 5_000, healRestartWaitMs: 5_000 });
    const aTurn = b.handleFrame(frame(1, A));
    await until(() => ka.calls.includes("pause"));
    await new Promise((r) => setTimeout(r, 100));
    expect(kills).toEqual([]);
    expect(texts()).toEqual([]);
    ka.release();
    await aTurn;
    await until(() => kills.length === 1);
    expect(ka.calls).toEqual(["pause"]);
  });

  it("a refresh still running past the drain budget: refused, nothing killed, refreshes and dispatching resume", async () => {
    const { heal, kills } = realHeal();
    const ka = heldKeepAlive();
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { throws: new Error(CREATION) }]);
    const b = await bridge({ heal, keepAlive: ka.keepAlive, healDrainMs: 150 });
    await b.handleFrame(frame(1, A));
    expect(texts()).toEqual([RUNTIME_FAILURE_REPLY]);
    expect(ka.calls[0]).toBe("pause");
    expect(ka.calls.at(-1)).toBe("resume");
    await b.handleFrame(frame(2, C));
    expect(texts().at(-1)).toBe("Hi from c1.");
    await new Promise((r) => setTimeout(r, 20));
    expect(kills).toEqual([]);
  });

  it("a subscription sign-in in flight refuses the heal: nothing drained or killed", async () => {
    const { heal, kills, requests } = realHeal();
    const subscriptions = {
      running: () => [new Promise<void>(() => undefined)],
      sync: async () => new Set<string>(),
    } as unknown as NonNullable<BridgeOptions["subscriptions"]>;
    port.scripts.set(A.id, [{ throws: new Error(CREATION) }, { throws: new Error(CREATION) }]);
    const b = await bridge({ heal, subscriptions });
    await b.handleFrame(frame(1, A));
    expect(requests).toEqual([A.id]);
    expect(texts()).toEqual([RUNTIME_FAILURE_REPLY]);
    await new Promise((r) => setTimeout(r, 20));
    expect(kills).toEqual([]);
  });
});

// Review HI-03: the fresh process re-runs each acknowledged trigger once, and never a second time from the stream.
describe("after the restart: the acknowledged trigger is re-run once", () => {
  it("replayAfterHeal answers the recorded turn; the same event from the stream is skipped", async () => {
    writeFileSync(
      path.join(dir, "ocw-heal.json"),
      JSON.stringify({ restarts: ["2026-11-30T12:00:00.000Z"], replay: [frame(7, A)] }),
    );
    const { heal } = realHeal();
    port.scripts.set(A.id, [{ texts: ["Answered after the restart."] }]);
    const b = await bridge({ heal });
    await b.replayAfterHeal();
    expect(texts()).toEqual(["Answered after the restart."]);
    await b.handleFrame(frame(7, A));
    expect(port.dispatched).toHaveLength(1);
    expect(logs.some((l) => l.includes("seq=7") && l.includes("already re-run"))).toBe(true);
    // Taken once: a second start re-runs nothing.
    await b.replayAfterHeal();
    expect(port.dispatched).toHaveLength(1);
  });
});

describe("the fake Agent Channel API's POST /runtime-heal (the smoke's `runtimeHeal`)", () => {
  it("records what the client reports; a body the mirror refuses is a 400 and is not recorded", async () => {
    const client = createAgentChannelClient({ apiUrl: api.url, token: () => api.token });
    await client.reportRuntimeHeal({ reason: "agent_db_identity", agentId: A.id, restarting: true });
    const bad = await fetch(`${api.url}/agent-channel/v1/runtime-heal`, {
      method: "POST",
      headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
      body: JSON.stringify({ reason: "agent_db_identity", agentId: A.id, restarting: true, text: "x" }),
    });
    expect(bad.status).toBe(400);
    expect(api.runtimeHeal).toEqual([{ reason: "agent_db_identity", agentId: A.id, restarting: true }]);
    const state = (await (await fetch(`${api.url}/__test/state`)).json()) as { runtimeHeal: unknown[] };
    expect(state.runtimeHeal).toEqual(api.runtimeHeal);
  });
});
