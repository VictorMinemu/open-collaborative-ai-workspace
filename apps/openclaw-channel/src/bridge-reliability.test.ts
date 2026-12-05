/**
 * 07.13.1.1.1 (D-01, D-03, D-04, D-05): the bridge's reliability rules for bots that cannot answer.
 *   - Task 1: a bot in `error` never reaches OpenClaw; it answers with its status sentence (`evt:<eventId>:status`) after
 *     at most one cell re-sync a minute.
 *   - Task 2: a credential OpenClaw refused (its auth state, not the reply text) ends the turn with AUTH_FAILURE_REPLY;
 *     a renewed ChatGPT profile gets one more attempt; refused again → reported as auth_failed.
 * Driven against the fake Agent Channel API over HTTP, with OpenClaw replaced by a scripted port.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CellAgent, CellProvider, CellSnapshot } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import {
  AUTH_FAILURE_REPLY,
  type BridgeOptions,
  createBridge,
  FAILURE_REPLY,
  isOpenClawAuthFailure,
  type OpenClawPort,
  POOL_WITHHELD_REPLY,
  PROVIDER_MISSING_REPLY,
  TurnRanError,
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
import type { TurnAuth, TurnAuthVerdict } from "./turn-auth.js";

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
    // On, then off once; a slow host may add keep-alive pings (every 50 ms here) in between.
    const typing = api.typing.map((t) => t.typing);
    expect(typing.at(0)).toBe(true);
    expect(typing.at(-1)).toBe(false);
    expect(typing.filter((on) => !on)).toHaveLength(1);
    expect(logs).toContain(`mention evt-1 for bot ${BEL.id} in error; answered with its status`);
  });

  // Review LO-03 and the coordinator's wording: the refusal sentence points to the account pool first; a provider the
  // pool withholds (every bot account off or needing a sign-in) says so instead of "rejected my credentials".
  it("the fixed sentences name the account pool", () => {
    expect(AUTH_FAILURE_REPLY).toBe(
      "I couldn't reach my model: the provider rejected my credentials. An admin can reconnect it in Settings › Account pool (or Settings › Models).",
    );
    expect(POOL_WITHHELD_REPLY).toBe(
      "I couldn't reach my model: every bot account for it is off or needs a new sign-in. An admin can fix it in Settings › Account pool.",
    );
  });

  it("withheld by the pool → POOL_WITHHELD_REPLY; provider missing → PROVIDER_MISSING_REPLY; anything else → UNAVAILABLE_REPLY", async () => {
    const cases: Array<[AgentProvisioningResult[], string]> = [
      [errorResult(SUBSCRIPTION_WITHHELD), POOL_WITHHELD_REPLY],
      [errorResult(SUBSCRIPTION_NOT_SIGNED_IN), AUTH_FAILURE_REPLY],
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
      [POOL_WITHHELD_REPLY, "evt:evt-1:status"],
      [POOL_WITHHELD_REPLY, "evt:evt-2:status"],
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

type CopyEntry = { id: string; samples: string[] };
const COPIES = JSON.parse(
  readFileSync(new URL("./testing/fixtures/openclaw-2026.9.7-failure-copies.json", import.meta.url), "utf8"),
) as { auth: CopyEntry[]; notAuth: CopyEntry[]; identityErrors: Array<{ message: string }> };

describe("Task 2 (D-04): the delivered-text fallback knows OpenClaw 2026.9.7's real auth copies (fixture from /app/dist)", () => {
  it("every auth copy matches", () => {
    const samples = COPIES.auth.flatMap((e) => e.samples.map((s) => [e.id, s] as const));
    expect(samples.length).toBeGreaterThanOrEqual(10);
    for (const [id, text] of samples) {
      expect({ id, text, auth: isOpenClawAuthFailure(text) }).toMatchObject({ auth: true });
    }
  });

  it("rate-limit, overload, billing, unavailable copies, model prose and identity errors do not", () => {
    const samples = [
      ...COPIES.notAuth.flatMap((e) => e.samples.map((s) => [e.id, s] as const)),
      ...COPIES.identityErrors.map((e) => ["identity", e.message] as const),
    ];
    for (const [id, text] of samples) {
      expect({ id, text, auth: isOpenClawAuthFailure(text) }).toMatchObject({ auth: false });
    }
  });
});

/** A scripted turn-auth: one verdict per call (then none), every call recorded. */
function scriptedTurnAuth(verdicts: Array<TurnAuthVerdict | Error>) {
  const calls: Array<{ agentId: string; sinceMs: number; refresh: boolean | undefined }> = [];
  const reported: string[][] = [];
  const later: string[][] = [];
  const turnAuth: TurnAuth = {
    async after({ agent, sinceMs, refresh }) {
      calls.push({ agentId: agent.id, sinceMs, refresh });
      const next = verdicts.shift() ?? { verdict: "none" };
      if (next instanceof Error) throw next;
      return next;
    },
    async reportAuthFailed(ids) {
      reported.push([...ids]);
    },
    refreshLater(ids) {
      later.push([...ids]);
    },
  };
  return { turnAuth, calls, reported, later };
}

const REFRESHED: TurnAuthVerdict = { verdict: "refreshed", profiles: ["openai:pool-a"] };
const REFUSED: TurnAuthVerdict = { verdict: "refused", profiles: ["openai:pool-a"] };

describe("Task 2 (D-04, D-05, D-08): refused credentials are read from OpenClaw's state, renewed once, answered right", () => {
  it("silent attempt + renewed → one more attempt (`<eventId>:2`, outside the attempt budget) whose reply is posted", async () => {
    const ta = scriptedTurnAuth([REFRESHED]);
    const b = await bridge({ turnAuth: ta.turnAuth, dispatchAttempts: 1 });
    port.script = [{ texts: [], ran: false }, { texts: ["Hi again."] }];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });

    expect(port.dispatched.map((m) => m.inboundMessageId)).toEqual(["evt-1", "evt-1:2"]);
    expect(api.messages.map((m) => m.text)).toEqual(["Hi again."]);
    expect(ta.calls).toEqual([{ agentId: BEL.id, sinceMs: clock, refresh: true }]);
    expect(ta.reported).toEqual([]);
  });

  it("refused again after the renewal → reportAuthFailed once, AUTH_FAILURE_REPLY, no third attempt", async () => {
    const ta = scriptedTurnAuth([REFRESHED, REFUSED]);
    const b = await bridge({ turnAuth: ta.turnAuth, dispatchAttempts: 3 });
    port.script = [{ texts: [] }, { throws: new Error("401") }];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });

    expect(port.dispatched.map((m) => m.inboundMessageId)).toEqual(["evt-1", "evt-1:2"]);
    expect(ta.calls.map((c) => c.refresh)).toEqual([true, false]);
    expect(ta.reported).toEqual([["openai:pool-a"]]);
    expect(api.messages.map((m) => [m.text, m.idempotencyKey])).toEqual([
      [AUTH_FAILURE_REPLY, "evt:evt-1:failed"],
    ]);
  });

  // Review HI-01: only a profile THIS turn renewed and that was refused again is reported auth_failed. One refused for
  // the first time on the retry (OpenClaw failed over to it, or another bot's turn) gets its one forced refresh in the
  // background instead; nothing is reported when the retry's refusals are all such first-time ones.
  it("refused on the retry: only the profile this turn renewed is reported; a first-time refusal is refreshed later", async () => {
    const ta = scriptedTurnAuth([
      REFRESHED,
      { verdict: "refused", profiles: ["openai:pool-a", "openai:pool-b"] },
    ]);
    const b = await bridge({ turnAuth: ta.turnAuth, dispatchAttempts: 3 });
    port.script = [{ texts: [] }, { throws: new Error("401") }];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(ta.reported).toEqual([["openai:pool-a"]]);
    expect(ta.later).toEqual([["openai:pool-b"]]);
    expect(api.messages.map((m) => m.text)).toEqual([AUTH_FAILURE_REPLY]);
  });

  it("refused on the retry by profiles this turn never renewed: nothing reported auth_failed", async () => {
    const ta = scriptedTurnAuth([REFRESHED, { verdict: "refused", profiles: ["openai:pool-b"] }]);
    const b = await bridge({ turnAuth: ta.turnAuth, dispatchAttempts: 3 });
    port.script = [{ texts: [] }, { throws: new Error("401") }];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(ta.reported).toEqual([]);
    expect(ta.later).toEqual([["openai:pool-b"]]);
  });

  it("a plain Error with a refused credential → AUTH_FAILURE_REPLY (not FAILURE_REPLY), no further attempt", async () => {
    const ta = scriptedTurnAuth([REFUSED]);
    const b = await bridge({ turnAuth: ta.turnAuth, dispatchAttempts: 3 });
    port.script = [{ throws: new Error("run failed") }];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });

    expect(port.dispatched).toHaveLength(1);
    expect(ta.reported).toEqual([]);
    expect(api.messages.map((m) => [m.text, m.idempotencyKey])).toEqual([
      [AUTH_FAILURE_REPLY, "evt:evt-1:failed"],
    ]);
  });

  it("the model ran a tool (TurnRanError): never re-dispatched, even when renewed; the reply is AUTH_FAILURE_REPLY", async () => {
    let n = 0;
    for (const verdict of [REFUSED, REFRESHED]) {
      n += 1;
      const ta = scriptedTurnAuth([verdict]);
      const b = await bridge({ turnAuth: ta.turnAuth, dispatchAttempts: 3 });
      port.dispatched = [];
      port.script = [{ throws: new TurnRanError(new Error("401"), null) }];
      await b.handleFrame({ seq: n, type: "agent.mention.v1", data: mention(n) });
      expect(port.dispatched).toHaveLength(1);
      expect(api.messages.at(-1)?.text).toBe(AUTH_FAILURE_REPLY);
    }
  });

  it("a silent run whose model ran, refused → AUTH_FAILURE_REPLY, not re-dispatched", async () => {
    const ta = scriptedTurnAuth([REFRESHED]);
    const b = await bridge({ turnAuth: ta.turnAuth });
    port.script = [{ texts: [], ran: true }];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(port.dispatched).toHaveLength(1);
    expect(api.messages.map((m) => m.text)).toEqual([AUTH_FAILURE_REPLY]);
  });

  it("OpenClaw's delivered auth copy + renewed → retried once and answered", async () => {
    const ta = scriptedTurnAuth([REFRESHED]);
    const b = await bridge({ turnAuth: ta.turnAuth });
    port.script = [
      {
        texts: [
          "⚠️ openai/gpt-6-astra request failed (authentication failed, HTTP 401). Re-authenticate the provider and try again.",
        ],
      },
      { texts: ["Back."] },
    ];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(port.dispatched).toHaveLength(2);
    expect(api.messages.map((m) => m.text)).toEqual(["Back."]);
  });

  it("without a turn-auth, OpenClaw's 2026.9.7 auth copy still ends the turn with AUTH_FAILURE_REPLY", async () => {
    const b = await bridge();
    port.script = [
      {
        texts: [
          "⚠️ Agent failed before reply: OAuth token refresh failed for openai: invalid_grant. Please try again.",
        ],
      },
    ];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(port.dispatched).toHaveLength(1);
    expect(api.messages.map((m) => m.text)).toEqual([AUTH_FAILURE_REPLY]);
  });

  it("a turn-auth that throws reads as none: the usual retry, then FAILURE_REPLY", async () => {
    const ta = scriptedTurnAuth([new Error("store busy"), new Error("store busy")]);
    const b = await bridge({ turnAuth: ta.turnAuth, dispatchAttempts: 2 });
    port.script = [{ throws: new Error("x") }, { throws: new Error("y") }];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(port.dispatched).toHaveLength(2);
    expect(api.messages.map((m) => m.text)).toEqual([FAILURE_REPLY]);
    expect(ta.reported).toEqual([]);
  });

  it("nothing refused: the existing retry path is unchanged; logs carry ids and verdicts only", async () => {
    const ta = scriptedTurnAuth([]);
    const b = await bridge({ turnAuth: ta.turnAuth, dispatchAttempts: 2 });
    port.script = [{ texts: [] }, { texts: ["Fine."] }];
    await b.handleFrame({ seq: 1, type: "agent.mention.v1", data: mention(1) });
    expect(port.dispatched).toHaveLength(2);
    expect(api.messages.map((m) => m.text)).toEqual(["Fine."]);
    expect(logs.join("\n")).not.toContain("pool-a");
  });
});
