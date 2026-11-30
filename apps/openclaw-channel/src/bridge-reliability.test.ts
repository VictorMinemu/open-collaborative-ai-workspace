/**
 * 07.13.1.1.1 (D-01, D-03, D-04, D-05): the bridge's reliability rules for bots that cannot answer.
 *   - Task 1: a bot in `error` never reaches OpenClaw; it answers with its status sentence (`evt:<eventId>:status`) after
 *     at most one cell re-sync a minute.
 *   - Task 2: a credential OpenClaw refused (its auth state, not the reply text) ends the turn with AUTH_FAILURE_REPLY;
 *     a renewed ChatGPT profile gets one more attempt; refused again → reported as auth_failed.
 * Driven against the fake Agent Channel API over HTTP, with OpenClaw replaced by a scripted port.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CellAgent, CellProvider, CellSnapshot } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import {
  AUTH_FAILURE_REPLY,
  type BridgeOptions,
  createBridge,
  FAILURE_REPLY,
  type OpenClawPort,
  PROVIDER_MISSING_REPLY,
  UNAVAILABLE_REPLY,
} from "./bridge.js";
import type { MappedMention } from "./mention-mapper.js";
import {
  type AgentProvisioningResult,
  providerNotConfiguredDetail,
  SUBSCRIPTION_NOT_SIGNED_IN,
  SUBSCRIPTION_WITHHELD,
} from "./reconciler.js";
import { type FakeAgentChannelApi, startFakeAgentChannelApi } from "./testing/fake-agent-channel-api.js";

const BEL: CellAgent = {
  id: "agent-bel",
  handle: "bel",
  displayName: "Bel",
  avatarUrl: null,
  description: null,
  instructions: "",
  status: "ready",
  modelRef: "fake/mock-1",
  model: { provider: "mock", providerId: "fake", id: "mock-1" },
  capabilities: { tools: ["ocw_agent_card"] },
};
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

function base(n: number, type: string, tools: string[] = []) {
  return {
    eventId: `evt-${n}`,
    seq: n,
    type,
    organizationId: "cell-1",
    cellId: "cell-1",
    agent: { id: BEL.id, handle: "bel", displayName: "Bel" },
    conversation: { id: "conv-1", kind: "channel", name: "eng" },
    thread: { rootMessageId: "msg-root-1" },
    message: {
      id: `msg-${n}`,
      text: "@bel hello",
      createdAt: "2026-11-30T10:30:00.000Z",
      author: ANA,
      mentions: [{ kind: "agent", id: BEL.id }],
    },
    threadHistory: [],
    roster: [{ ...ANA, role: "member" }],
    turn: {
      tools: ["ocw_agent_card", ...tools],
      toolFlags: Object.fromEntries(["ocw_agent_card", ...tools].map((t) => [t, NONE])),
      memory: [],
      now: null,
      maxToolCalls: 8,
      maxWebCalls: 5,
    },
  };
}
const mention = (n: number, tools: string[] = []) => base(n, "agent.mention.v1", tools);
function taskEvent(n: number) {
  const tools = ["ocw_task_continue", "ocw_task_finish"];
  const event = base(n, "agent.task.v1", tools);
  return {
    ...event,
    turn: {
      ...event.turn,
      task: {
        taskId: "task-1",
        status: "running",
        goal: "Summarise the pack",
        progress: "",
        nextStep: "",
        turnsUsed: 1,
        maxTurns: 40,
        startedAt: "2026-11-30T10:00:00.000Z",
        deadlineAt: "2026-11-30T18:00:00.000Z",
        requesterId: ANA.id,
        waiting: null,
        finishedProcesses: [],
      },
    },
    task: { taskId: "task-1", reason: "continue" },
  };
}

/** One scripted attempt: what it delivers, whether the model ran, what it throws. */
type Attempt = { texts?: string[]; ran?: boolean; throws?: Error };
type ScriptedPort = OpenClawPort & {
  dispatched: MappedMention[];
  script: Attempt[];
  /** The next reconcile results (default: every bot ready). */
  results: AgentProvisioningResult[] | null;
  reconciles: number;
};

function scriptedPort(): ScriptedPort {
  const port: ScriptedPort = {
    dispatched: [],
    script: [],
    results: null,
    reconciles: 0,
    async dispatchMention(m, deliver) {
      port.dispatched.push(m);
      const attempt = port.script.shift() ?? { texts: ["Hi."] };
      for (const text of attempt.texts ?? []) await deliver(text);
      if (attempt.throws) throw attempt.throws;
      return { task: null, ...(attempt.ran !== undefined ? { ran: attempt.ran } : {}) };
    },
    async reconcile(cell: CellSnapshot) {
      port.reconciles += 1;
      const results = port.results ?? cell.agents.map((a) => ({ agentId: a.id, status: "ready" as const }));
      return { changed: false, results };
    },
  };
  return port;
}

let api: FakeAgentChannelApi;
let port: ScriptedPort;
let logs: string[];
let clock: number;

async function bridge(over: Partial<BridgeOptions> = {}) {
  const client = createAgentChannelClient({
    apiUrl: api.url,
    token: () => api.token,
    backoff: { baseMs: 5, maxMs: 20 },
  });
  const b = createBridge({
    client,
    port,
    signal: new AbortController().signal,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    typingIntervalMs: 50,
    retryDelayMs: 5,
    dispatchAttempts: 2,
    now: () => clock,
    ...over,
  });
  await b.refreshCell();
  return b;
}

const errorResult = (detail?: string): AgentProvisioningResult[] => [
  { agentId: BEL.id, status: "error", ...(detail !== undefined ? { detail } : {}) },
];

beforeEach(async () => {
  api = await startFakeAgentChannelApi({ agents: [structuredClone(BEL)], providers: [FAKE] });
  port = scriptedPort();
  logs = [];
  clock = 1_000_000;
});

afterEach(async () => {
  await api.close();
});

describe("Task 1 (D-01, D-03): a bot in error answers why instead of reaching OpenClaw", () => {
  it("not signed in: never dispatched, re-synced once, AUTH_FAILURE_REPLY keyed evt:<id>:status, typing on and off (tracer)", async () => {
    port.results = errorResult(SUBSCRIPTION_NOT_SIGNED_IN);
    const b = await bridge();
    const before = port.reconciles;
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });

    expect(port.dispatched).toEqual([]);
    expect(port.reconciles - before).toBe(1);
    expect(api.messages.map((m) => [m.text, m.idempotencyKey])).toEqual([
      [AUTH_FAILURE_REPLY, "evt:evt-1:status"],
    ]);
    expect(api.messages[0]).toMatchObject({
      agentId: BEL.id,
      conversationId: "conv-1",
      threadRootMessageId: "msg-root-1",
      inReplyToMessageId: "msg-1",
      eventId: "evt-1",
    });
    expect(api.typing.map((t) => t.typing)).toEqual([true, false]);
    expect(logs).toContain(`mention evt-1 for bot ${BEL.id} in error; answered with its status`);
  });

  it("withheld by the pool → AUTH_FAILURE_REPLY; provider missing → PROVIDER_MISSING_REPLY; anything else → UNAVAILABLE_REPLY", async () => {
    const cases: Array<[AgentProvisioningResult[], string]> = [
      [errorResult(SUBSCRIPTION_WITHHELD), AUTH_FAILURE_REPLY],
      [errorResult(providerNotConfiguredDetail("fake")), PROVIDER_MISSING_REPLY],
      // Another provider's detail is not this bot's: the generic sentence.
      [errorResult(providerNotConfiguredDetail("anthropic")), UNAVAILABLE_REPLY],
      [errorResult("Something else entirely"), UNAVAILABLE_REPLY],
      [errorResult(), UNAVAILABLE_REPLY],
    ];
    let n = 0;
    for (const [results, reply] of cases) {
      n += 1;
      port.results = results;
      clock += 120_000;
      const b = await bridge();
      await b.handleFrame({ seq: n, type: "agent.mention.v1", data: mention(n) });
      expect(api.messages.at(-1)?.text).toBe(reply);
      expect(api.messages.at(-1)?.idempotencyKey).toBe(`evt:evt-${n}:status`);
    }
    expect(port.dispatched).toEqual([]);
    expect(PROVIDER_MISSING_REPLY).toBe(
      "I'm not set up yet: my model provider isn't configured. An admin can fix it in Settings › Models.",
    );
    expect(UNAVAILABLE_REPLY).toBe(
      "I can't answer right now. An admin needs to check me in Settings › Bots.",
    );
  });

  it("a re-sync that finds the bot ready dispatches the turn as usual", async () => {
    port.results = errorResult(SUBSCRIPTION_NOT_SIGNED_IN);
    const b = await bridge();
    port.results = null; // the sign-in landed: the next reconcile says ready
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });

    expect(port.dispatched.map((m) => m.eventId)).toEqual(["evt-1"]);
    expect(api.messages.map((m) => m.text)).toEqual(["Hi."]);
  });

  it("two mentions within a minute re-sync at most once; after a minute it re-syncs again", async () => {
    port.results = errorResult(SUBSCRIPTION_NOT_SIGNED_IN);
    const b = await bridge();
    const before = port.reconciles;
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    clock += 30_000;
    await b.handleFrame({ seq: 2, type: "agent.mention.v1", data: mention(2) });
    expect(port.reconciles - before).toBe(1);
    clock += 31_000;
    await b.handleFrame({ seq: 3, type: "agent.mention.v1", data: mention(3) });
    expect(port.reconciles - before).toBe(2);
    expect(api.messages.map((m) => m.idempotencyKey)).toEqual([
      "evt:evt-1:status",
      "evt:evt-2:status",
      "evt:evt-3:status",
    ]);
    expect(port.dispatched).toEqual([]);
  });

  it("a chain turn and a task turn for a bot in error post the sentence and report done as failed", async () => {
    port.results = errorResult(SUBSCRIPTION_WITHHELD);
    const b = await bridge();
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1, ["ocw_consult_agent"]) });
    await b.handleFrame({ seq: 2, type: "agent.task.v1", data: taskEvent(2) });

    expect(port.dispatched).toEqual([]);
    expect(api.messages.map((m) => [m.text, m.idempotencyKey])).toEqual([
      [AUTH_FAILURE_REPLY, "evt:evt-1:status"],
      [AUTH_FAILURE_REPLY, "evt:evt-2:status"],
    ]);
    expect(api.turnsDone.map((d) => [d.eventId, d.outcome])).toEqual([
      ["evt-1", "failed"],
      ["evt-2", "failed"],
    ]);
  });

  it("the API's own error status (no reconcile result for the bot) gates too; a disabled bot is still skipped silently", async () => {
    api.agents = [{ ...structuredClone(BEL), status: "error" }];
    port.results = [];
    const b = await bridge();
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(api.messages.map((m) => m.text)).toEqual([UNAVAILABLE_REPLY]);

    api.agents = [{ ...structuredClone(BEL), status: "disabled" }];
    await b.refreshCell();
    await b.handleFrame({ seq: 2, type: "agent.mention.v1", data: mention(2) });
    expect(api.messages).toHaveLength(1);
    expect(port.dispatched).toEqual([]);
  });

  it("a ready bot is unaffected: dispatched once, no re-sync, its reply posted", async () => {
    const b = await bridge();
    const before = port.reconciles;
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(port.reconciles).toBe(before);
    expect(port.dispatched).toHaveLength(1);
    expect(api.messages.map((m) => m.text)).toEqual(["Hi."]);
    expect(api.messages.map((m) => m.text)).not.toContain(FAILURE_REPLY);
  });
});
