/**
 * 07.23 (D-09, D-17, R7): the cell half of Stop.
 *   - Task 1: every turn's dispatch runs with its own AbortController; `abortTurn(eventId)` (what the stop frame calls)
 *     aborts exactly that turn's OpenClaw run (`AbortSignal.any([account, turn])`), never another turn or the account.
 *   - Task 2: a stopped turn ends silently and terminally (no retry, heal, failure reply or "no visible reply" error),
 *     typing stops at once and done reports `stopped`; every turn reports done and every typing post names its turn.
 *   - Task 3: the bridge routes `agent.turn_stop.v1` to `abortTurn` only for a bot of this cell.
 * Driven against the fake Agent Channel API over HTTP, with OpenClaw replaced by a port that waits on its signal.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentChannelEventTypes,
  type AgentChannelTurnDone,
  type AgentChannelTyping,
  AgentTurnStopEvent,
  type CellAgent,
  type CellProvider,
  type CellSnapshot,
} from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { type BridgeOptions, createBridge, type OpenClawPort, type TurnRun } from "./bridge.js";
import type { MappedMention } from "./mention-mapper.js";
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

function mention(n: number) {
  return {
    eventId: `evt-${n}`,
    seq: n,
    type: "agent.mention.v1",
    organizationId: "cell-1",
    cellId: "cell-1",
    agent: { id: BEL.id, handle: "bel", displayName: "Bel" },
    conversation: { id: "conv-1", kind: "channel", name: "eng" },
    thread: { rootMessageId: "msg-root-1" },
    message: {
      id: `msg-${n}`,
      text: "@bel hello",
      createdAt: "2026-12-09T10:30:00.000Z",
      author: ANA,
      mentions: [{ kind: "agent", id: BEL.id }],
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

/** One dispatch the port holds open until the test settles it (or its signal aborts). */
type Run = {
  mention: MappedMention;
  signal: AbortSignal;
  deliver: (text: string) => Promise<void>;
  /** Delivers these texts, then resolves the dispatch. */
  finish(texts?: string[]): Promise<void>;
  /** Rejects the dispatch with this error. */
  fail(error: Error): void;
};
/** How the port's dispatch ends when its signal aborts: OpenClaw rejects with the reason, or resolves silently. */
type OnAbort = "reject" | "resolve" | { throws: Error };
type WaitingPort = OpenClawPort & { runs: Run[]; onAbort: OnAbort };

function waitingPort(): WaitingPort {
  const port: WaitingPort = {
    runs: [],
    onAbort: "reject",
    dispatchMention(m, deliver, signal) {
      return new Promise<TurnRun | undefined>((resolve, reject) => {
        const onAbort = () => {
          const how = port.onAbort;
          if (how === "resolve") resolve({ task: null });
          else if (how === "reject") reject(signal.reason);
          else reject(how.throws);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        port.runs.push({
          mention: m,
          signal,
          deliver,
          async finish(texts = []) {
            for (const t of texts) await deliver(t);
            signal.removeEventListener("abort", onAbort);
            resolve({ task: null });
          },
          fail(error) {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        });
      });
    },
    async reconcile(cell: CellSnapshot) {
      return {
        changed: false,
        results: cell.agents.map((a) => ({ agentId: a.id, status: "ready" as const })),
      };
    },
  };
  return port;
}

let api: FakeAgentChannelApi;
let port: WaitingPort;
let logs: string[];
let account: AbortController;
/** Every turn a test started: settled after the account stops, so a turn still waiting never rejects unhandled. */
let started: Promise<unknown>[];

async function bridge(over: Partial<BridgeOptions> = {}) {
  const client = createAgentChannelClient({
    apiUrl: api.url,
    token: () => api.token,
    backoff: { baseMs: 5, maxMs: 20 },
  });
  const b = createBridge({
    client,
    port,
    signal: account.signal,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    typingIntervalMs: 50,
    retryDelayMs: 5,
    dispatchAttempts: 3,
    ...over,
  });
  await b.refreshCell();
  return b;
}

const runOf = (eventId: string, nth = 0) =>
  api.waitFor(() => port.runs.filter((r) => r.mention.eventId === eventId)[nth]);

beforeEach(async () => {
  api = await startFakeAgentChannelApi({ agents: [structuredClone(BEL)], providers: [FAKE] });
  port = waitingPort();
  logs = [];
  account = new AbortController();
  started = [];
});

afterEach(async () => {
  account.abort();
  await Promise.allSettled(started);
  await api.close();
});

/** Delivers mention `n` to the bridge as the stream would (its promise is tracked for afterEach). */
function turn(b: Awaited<ReturnType<typeof bridge>>, n: number, data: unknown = mention(n)) {
  const p = b.handleFrame({ seq: n, type: "agent.mention.v1", data });
  started.push(p);
  return p;
}

describe("Task 1 (D-09, D-17): a stop aborts exactly one running turn's OpenClaw dispatch", () => {
  it("two turns in flight: abortTurn(E1) aborts E1's signal with ocw_turn_stopped; E2 keeps running and replies (tracer)", async () => {
    const b = await bridge();
    const t1 = turn(b, 1);
    const t2 = turn(b, 2);
    const e1 = await runOf("evt-1");
    const e2 = await runOf("evt-2");

    expect(b.abortTurn("evt-1")).toBe(true);
    expect(e1.signal.aborted).toBe(true);
    expect(e1.signal.reason).toBeInstanceOf(Error);
    expect((e1.signal.reason as Error).message).toBe("ocw_turn_stopped");
    expect(e2.signal.aborted).toBe(false);
    expect(account.signal.aborted).toBe(false);
    await t1;

    await e2.finish(["Hi from E2."]);
    await t2;
    expect(api.messages.filter((m) => m.eventId === "evt-2").map((m) => m.text)).toEqual(["Hi from E2."]);
    expect(port.runs.map((r) => r.mention.eventId)).toEqual(["evt-1", "evt-2"]);
  });

  it("the signal given to OpenClaw also aborts when the account stops (shutdown)", async () => {
    const b = await bridge();
    const t1 = turn(b, 1);
    const e1 = await runOf("evt-1");
    account.abort(new Error("shutdown"));
    expect(e1.signal.aborted).toBe(true);
    await expect(t1).rejects.toBeDefined();
  });

  it("an unknown or finished turn is a no-op, and no controller is left behind", async () => {
    const b = await bridge();
    expect(b.abortTurn("evt-unknown")).toBe(false);
    const t1 = turn(b, 1);
    const t2 = turn(b, 2);
    const e1 = await runOf("evt-1");
    const e2 = await runOf("evt-2");
    expect(b.runningTurns()).toBe(2);
    await e1.finish(["One."]);
    await e2.finish(["Two."]);
    await Promise.all([t1, t2]);

    expect(() => b.abortTurn("evt-1")).not.toThrow();
    expect(b.abortTurn("evt-1")).toBe(false);
    expect(b.runningTurns()).toBe(0);
    expect(api.messages.map((m) => m.text)).toEqual(["One.", "Two."]);
  });

  it("a stop naming another bot than the turn's never aborts it", async () => {
    const b = await bridge();
    const t1 = turn(b, 1);
    const e1 = await runOf("evt-1");
    expect(b.abortTurn("evt-1", "agent-other")).toBe(false);
    expect(e1.signal.aborted).toBe(false);
    expect(b.abortTurn("evt-1", BEL.id)).toBe(true);
    expect(e1.signal.aborted).toBe(true);
    await t1;
  });

  it("the mirror reads agent.turn_stop.v1, a typing body with eventId and a done body with outcome stopped like the contracts", async () => {
    const contracts = (file: string) =>
      new URL(`../../../packages/contracts/src/${file}`, import.meta.url).href;
    type Schema = { safeParse: (v: unknown) => { success: boolean } };
    const ac = (await import(contracts("agent-channel.ts"))) as {
      AgentChannelEventTypes: Record<string, string>;
      AgentTurnStopCellEvent: Schema;
      AgentChannelTyping: Schema;
    };
    const chains = (await import(contracts("agent-chains.ts"))) as { AgentChannelTurnDone: Schema };
    const U = (n: number) => `0199a6f0-0000-7000-8000-${String(n).padStart(12, "0")}`;

    expect(AgentChannelEventTypes.turnStop).toBe("agent.turn_stop.v1");
    expect(ac.AgentChannelEventTypes.turnStop).toBe(AgentChannelEventTypes.turnStop);

    const stop = { eventId: U(1), agentId: U(2) };
    expect(AgentTurnStopEvent.safeParse(stop).success).toBe(true);
    expect(ac.AgentTurnStopCellEvent.safeParse(stop).success).toBe(true);
    expect(AgentTurnStopEvent.safeParse({ eventId: U(1) }).success).toBe(false);
    expect(AgentTurnStopEvent.safeParse({ agentId: U(2) }).success).toBe(false);
    expect(AgentTurnStopEvent.safeParse({ eventId: "", agentId: U(2) }).success).toBe(false);

    const typing: AgentChannelTyping = {
      agentId: U(2),
      conversationId: U(3),
      threadRootMessageId: null,
      typing: false,
      eventId: U(1),
    };
    expect(ac.AgentChannelTyping.safeParse(typing).success).toBe(true);
    const done: AgentChannelTurnDone = { agentId: U(2), outcome: "stopped" };
    expect(chains.AgentChannelTurnDone.safeParse(done).success).toBe(true);
  });
});
