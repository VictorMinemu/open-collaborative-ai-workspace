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
import {
  type BridgeOptions,
  createBridge,
  FAILURE_REPLY,
  type OpenClawPort,
  type TurnRun,
} from "./bridge.js";
import { AGENT_DB_IDENTITY_ERRORS, type GatewayHeal } from "./gateway-heal.js";
import type { MappedMention } from "./mention-mapper.js";
import { type FakeAgentChannelApi, startFakeAgentChannelApi } from "./testing/fake-agent-channel-api.js";
import type { TurnAuth } from "./turn-auth.js";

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
/**
 * How the port's dispatch ends when its signal aborts: OpenClaw rejects with the reason, resolves silently, rejects with
 * another error, or keeps unwinding until the test settles it (`ignore`).
 */
type OnAbort = "reject" | "resolve" | "ignore" | { throws: Error };
type WaitingPort = OpenClawPort & {
  runs: Run[];
  onAbort: OnAbort;
  /** Every dispatch call, aborted ones included. */
  calls: number;
  /** When set, `reconcile` waits for it (a slow cell sync). */
  reconcileGate: Promise<void> | null;
};

function waitingPort(): WaitingPort {
  const port: WaitingPort = {
    runs: [],
    onAbort: "reject",
    calls: 0,
    reconcileGate: null,
    dispatchMention(m, deliver, signal) {
      port.calls += 1;
      return new Promise<TurnRun | undefined>((resolve, reject) => {
        const onAbort = () => {
          const how = port.onAbort;
          if (how === "ignore") return;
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
      if (port.reconcileGate) await port.reconcileGate;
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

describe("Task 2 (D-17, R7): a stopped turn ends silently as stopped; every turn reports done and names its turn", () => {
  /** A heal and an auth check that only record they were asked (a stopped turn must reach neither). */
  function recorders() {
    const healAsked: string[] = [];
    const authAsked: string[] = [];
    const heal: GatewayHeal = {
      async request({ agentId }) {
        healAsked.push(agentId);
        return "refused";
      },
      async takeReplay() {
        return [];
      },
    };
    const turnAuth: TurnAuth = {
      async after({ agent }) {
        authAsked.push(agent.id);
        return { verdict: "none" };
      },
      async reportAuthFailed() {},
    };
    return { healAsked, authAsked, over: { heal, turnAuth, identityRetryMs: 5 } };
  }
  const offs = (eventId: string) => api.typing.filter((t) => t.eventId === eventId && t.typing === false);
  const failureLogs = () =>
    logs.filter((l) => /no visible reply|turn failed|retrying|dispatching again|credential/u.test(l));

  const endings: Array<[string, OnAbort]> = [
    ["rejects with the abort reason", "reject"],
    ["resolves without a reply", "resolve"],
    ["rejects with an agent-database identity error", { throws: new Error(AGENT_DB_IDENTITY_ERRORS[0]) }],
    ["rejects with another error", { throws: new Error("socket hang up") }],
  ];
  for (const [how, onAbort] of endings) {
    it(`stopped while dispatching (OpenClaw ${how}): no retry, heal, auth check or post; typing off once; done stopped`, async () => {
      const { healAsked, authAsked, over } = recorders();
      port.onAbort = onAbort;
      const b = await bridge(over);
      const t1 = turn(b, 1);
      await runOf("evt-1");
      expect(b.abortTurn("evt-1")).toBe(true);
      await t1;

      expect(port.calls).toBe(1);
      expect(healAsked).toEqual([]);
      expect(authAsked).toEqual([]);
      expect(api.messages).toEqual([]);
      expect(failureLogs()).toEqual([]);
      expect(offs("evt-1")).toHaveLength(1);
      expect(api.typing.at(-1)).toMatchObject({ eventId: "evt-1", typing: false });
      expect(api.turnsDone).toEqual([{ eventId: "evt-1", agentId: BEL.id, outcome: "stopped", status: 204 }]);
      expect(logs).toContain("mention evt-1: stopped");
      expect(b.runningTurns()).toBe(0);
    });
  }

  it("stopped while waiting to retry: it ends at once, never dispatched again, done stopped", async () => {
    const b = await bridge({ retryDelayMs: 60_000 });
    const t1 = turn(b, 1);
    (await runOf("evt-1")).fail(new Error("socket hang up"));
    await api.waitFor(() => logs.some((l) => l.includes("retrying")));
    expect(b.abortTurn("evt-1")).toBe(true);
    await t1;

    expect(port.calls).toBe(1);
    expect(api.messages).toEqual([]);
    expect(api.turnsDone.map((d) => [d.eventId, d.outcome])).toEqual([["evt-1", "stopped"]]);
  });

  it("stopped before its dispatch (a slow cell sync): OpenClaw never runs it, done stopped", async () => {
    const b = await bridge();
    let release: () => void = () => undefined;
    port.reconcileGate = new Promise<void>((r) => {
      release = r;
    });
    b.agents.clear(); // an unknown bot: the turn re-syncs the cell first
    const t1 = turn(b, 1);
    await api.waitFor(() => b.runningTurns() === 1);
    expect(b.abortTurn("evt-1")).toBe(true);
    release();
    await t1;

    expect(port.calls).toBe(0);
    expect(api.messages).toEqual([]);
    expect(api.turnsDone.map((d) => [d.eventId, d.outcome])).toEqual([["evt-1", "stopped"]]);
  });

  it("what it posted before the stop stays; nothing it delivers after is posted; done stopped", async () => {
    port.onAbort = "ignore";
    const b = await bridge();
    const t1 = turn(b, 1);
    const e1 = await runOf("evt-1");
    await e1.deliver("Part one.");
    expect(b.abortTurn("evt-1")).toBe(true);
    await e1.finish(["Part two."]);
    await t1;

    expect(api.messages.map((m) => m.text)).toEqual(["Part one."]);
    expect(api.turnsDone.map((d) => [d.eventId, d.outcome])).toEqual([["evt-1", "stopped"]]);
    expect(failureLogs()).toEqual([]);
  });

  it("typing stops as soon as the turn is stopped, even while OpenClaw is still unwinding, and only once", async () => {
    port.onAbort = "ignore";
    const b = await bridge();
    const t1 = turn(b, 1);
    const e1 = await runOf("evt-1");
    expect(b.abortTurn("evt-1")).toBe(true);
    await api.waitFor(() => offs("evt-1").length === 1);
    expect(api.turnsDone).toEqual([]);
    await new Promise((r) => setTimeout(r, 120)); // past two keep-alive intervals: no typing ping after the stop
    const after = api.typing.length;
    await e1.finish([]);
    await t1;

    expect(api.typing.length).toBe(after);
    expect(offs("evt-1")).toHaveLength(1);
    expect(api.turnsDone.map((d) => [d.eventId, d.outcome])).toEqual([["evt-1", "stopped"]]);
  });

  it("the account stopping (shutdown) is not a stop: no done, no reply, the event is left for replay", async () => {
    const b = await bridge();
    const t1 = turn(b, 1);
    await runOf("evt-1");
    account.abort(new Error("shutdown"));
    await expect(t1).rejects.toBeDefined();

    expect(api.messages).toEqual([]);
    expect(api.turnsDone).toEqual([]);
  });

  it("an ordinary turn (no chain, no task) that replies reports done replied; one that fails reports failed after its failure reply", async () => {
    const b = await bridge();
    const t1 = turn(b, 1);
    await (await runOf("evt-1")).finish(["Hello."]);
    await t1;
    const t2 = turn(b, 2);
    for (let i = 0; i < 3; i++) (await runOf("evt-2", i)).fail(new Error("socket hang up"));
    await t2;

    expect(api.messages.map((m) => [m.eventId, m.text])).toEqual([
      ["evt-1", "Hello."],
      ["evt-2", FAILURE_REPLY],
    ]);
    expect(api.turnsDone).toEqual([
      { eventId: "evt-1", agentId: BEL.id, outcome: "replied", status: 204 },
      { eventId: "evt-2", agentId: BEL.id, outcome: "failed", status: 204 },
    ]);
  });

  it("every typing post, start and stop, carries the turn's eventId", async () => {
    const b = await bridge();
    const t1 = turn(b, 1);
    const e1 = await runOf("evt-1");
    await api.waitFor(() => api.typing.length >= 2); // the first ping and at least one keep-alive
    await e1.finish(["Hello."]);
    await t1;

    expect(api.typing.length).toBeGreaterThanOrEqual(3);
    expect(api.typing.every((t) => t.eventId === "evt-1")).toBe(true);
    expect(api.typing.at(-1)?.typing).toBe(false);
  });
});
