/**
 * 07.27 (D-32, D-53): `/compact` in the cell. The API sends `AgentChannelEventTypes.conversationCompact` (ids only);
 * the bridge parses it, ignores a bot that is not this cell's, runs the compactor in the background (never holding the
 * cursor) and reports the outcome on `POST /compactions/:compactionId/result`. The compactor calls OpenClaw's own
 * `sessions.compact` gateway method on the conversation's session; OpenClaw's active-run refusal reads `busy`, any other
 * failure `failed`. OpenClaw's own skill loading stays off (`skills: []`).
 */
import { describe, expect, it } from "vitest";
import {
  type AgentChannelCompactionResult,
  AgentChannelEventTypes,
  type AgentConversationCompactEvent,
  type CellAgent,
  type CellSnapshot,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, createAgentChannelClient } from "./api-client.js";
import { type BridgeOptions, createBridge } from "./bridge.js";
import {
  type CompactionOutcome,
  type ConversationCompactor,
  conversationSessionKey,
  createConversationCompactor,
  handleConversationCompact,
} from "./compactor.js";
import { CHANNEL_ID, openClawAgentIdFor } from "./mention-mapper.js";
import { desiredAgentEntry } from "./reconciler.js";

const NOVA = "0199a6f0-0000-7000-8000-00000000a227";
const CHAT = "0199a6f0-0000-7000-8000-00000000c227";
const COMPACTION = "0199a6f0-0000-7000-8000-00000000d227";
const KEY = `agent:${openClawAgentIdFor(NOVA)}:ocw:channel:${CHAT}`;
const EVENT: AgentConversationCompactEvent = {
  compactionId: COMPACTION,
  conversationId: CHAT,
  agentId: NOVA,
};

type GatewayCall = {
  method: string;
  opts: { json?: boolean; timeout?: string };
  params: unknown;
  extra: unknown;
};

function gateway(answer: () => Promise<unknown>) {
  const calls: GatewayCall[] = [];
  const load = async () => ({
    callGatewayFromCli: async (
      method: string,
      opts: { json?: boolean; timeout?: string },
      params?: unknown,
      extra?: unknown,
    ) => {
      calls.push({ method, opts, params, extra });
      return answer();
    },
  });
  return { calls, load };
}

function compactor(answer: () => Promise<unknown>, busy?: (key: string) => boolean) {
  const g = gateway(answer);
  const logs: string[] = [];
  const c = createConversationCompactor({
    sessionKeyFor: (agentId, conversationId) =>
      `agent:${openClawAgentIdFor(agentId)}:ocw:channel:${conversationId}`,
    load: g.load,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    ...(busy ? { busy } : {}),
  });
  return { c, calls: g.calls, logs };
}

describe("the compactor: OpenClaw's own sessions.compact (07.27 D-32, D-53)", () => {
  it("agent.conversation_compact.v1 calls sessions.compact with sessionKeyFor(conversation, agent) and reports done", async () => {
    const { c, calls, logs } = compactor(async () => ({ ok: true, key: KEY, compacted: true }));
    expect(await c.compact(EVENT)).toBe("done");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("sessions.compact");
    expect(calls[0]?.opts.json).toBe(true);
    expect(Number(calls[0]?.opts.timeout)).toBeGreaterThan(0);
    // The session key only: no maxLines (OpenClaw then summarises with the model instead of trimming).
    expect(calls[0]?.params).toEqual({ key: KEY });
    expect(calls[0]?.extra).toEqual({ progress: false });
    expect(logs).toEqual([`compaction ${COMPACTION}: done`]);
    // Nothing to compact is still done (OpenClaw answers ok with compacted false).
    expect(
      await compactor(async () => ({ ok: true, compacted: false, reason: "too small" })).c.compact(EVENT),
    ).toBe("done");
  });

  it("OpenClaw's run-active refusal reports busy", async () => {
    for (const message of [
      `Session ${KEY} has an active run; retry after it finishes`,
      `Session ${KEY} has queued work; retry after it finishes`,
    ]) {
      const { c, logs } = compactor(async () => {
        throw new Error(message);
      });
      expect(await c.compact(EVENT), message).toBe("busy");
      expect(logs).toEqual([`compaction ${COMPACTION}: busy`]);
    }
    // The same refusal as an answer rather than an error.
    expect(
      await compactor(async () => ({
        ok: false,
        reason: "has an active run; retry after it finishes",
      })).c.compact(EVENT),
    ).toBe("busy");
    // A turn of this cell running on that session right now: busy without asking OpenClaw.
    const running = compactor(
      async () => ({ ok: true }),
      (key) => key === KEY,
    );
    expect(await running.c.compact(EVENT)).toBe("busy");
    expect(running.calls).toEqual([]);
  });

  it("a gateway error reports failed without text", async () => {
    const SECRET = "summary: the supplier owes 4,000 EUR";
    for (const answer of [
      async () => {
        throw new Error(`gateway closed (${SECRET})`);
      },
      async () => ({ ok: false, reason: SECRET }),
      async () => null,
      async () => "nope",
    ]) {
      const { c, logs } = compactor(answer);
      expect(await c.compact(EVENT)).toBe("failed");
      expect(logs).toEqual([`compaction ${COMPACTION}: failed`]);
      expect(logs.join("\n")).not.toContain("supplier");
    }
    // A module that does not load is a failure too, never a throw.
    const broken = createConversationCompactor({
      sessionKeyFor: () => KEY,
      load: async () => {
        throw new Error("no gateway runtime");
      },
    });
    expect(await broken.compact(EVENT)).toBe("failed");
  });

  it("the session key is the conversation's base key, built as the port builds it", () => {
    const seen: unknown[] = [];
    const keyFor = conversationSessionKey((p) => {
      seen.push(p);
      return `agent:${p.agentId}:ocw:channel:${p.peer?.id}`;
    }, "default");
    expect(keyFor(NOVA, CHAT)).toBe(KEY);
    expect(seen).toEqual([
      {
        agentId: openClawAgentIdFor(NOVA),
        channel: CHANNEL_ID,
        accountId: "default",
        peer: { kind: "channel", id: CHAT },
        dmScope: "main",
      },
    ]);
  });

  it("handleConversationCompact reports the outcome, and a failed report is logged by id only", async () => {
    const reports: CompactionOutcome[] = [];
    const logs: string[] = [];
    const fixed = (outcome: CompactionOutcome): ConversationCompactor => ({ compact: async () => outcome });
    const report = async (outcome: CompactionOutcome) => {
      reports.push(outcome);
    };
    for (const outcome of ["done", "busy", "failed"] as const) {
      await handleConversationCompact({ compactor: fixed(outcome), report }, EVENT);
    }
    expect(reports).toEqual(["done", "busy", "failed"]);
    await handleConversationCompact(
      {
        compactor: fixed("done"),
        report: async () => {
          throw new Error("POST /compactions/x/result → 500 secret body");
        },
        log: { warn: (m) => logs.push(m) },
      },
      EVENT,
    );
    expect(logs).toEqual([`compaction ${COMPACTION}: result not reported`]);
  });

  it("OpenClaw's own skill loading stays off: every bot entry has skills: []", () => {
    const agent = {
      id: NOVA,
      handle: "nova",
      displayName: "Nova",
      instructions: "",
      status: "ready",
      modelRef: "fake/mock-1",
      model: { provider: "mock", providerId: "fake", id: "mock-1" },
      capabilities: { tools: ["ocw_agent_card", "ocw_skill_read"] },
    } as CellAgent;
    expect(desiredAgentEntry(agent).skills).toEqual([]);
  });
});

// ---------------------------------------------------------------- the bridge's dispatch

const NOVA_AGENT = {
  id: NOVA,
  handle: "nova",
  displayName: "Nova",
  avatarUrl: null,
  description: null,
  instructions: "",
  status: "ready",
  modelRef: "fake/mock-1",
  model: { provider: "mock", providerId: "fake", id: "mock-1" },
} as CellAgent;

function bridgeHarness(compactorOpt?: ConversationCompactor | "none") {
  const reports: Array<[string, AgentChannelCompactionResult]> = [];
  const logs: string[] = [];
  const client = {
    async getCell() {
      return {
        protocolVersion: 1,
        cellId: "c1",
        organizationId: "o1",
        topic: "cell:o1",
        lastSeq: 1,
        agents: [NOVA_AGENT],
        providers: [],
      } as unknown as CellSnapshot;
    },
    async reportStatus() {},
    async compactionResult(id: string, body: AgentChannelCompactionResult) {
      reports.push([id, body]);
    },
  } as unknown as AgentChannelClient;
  const port = {
    async dispatchMention() {},
    async reconcile() {
      return { changed: false, results: [] };
    },
  } as unknown as BridgeOptions["port"];
  let release: (outcome: CompactionOutcome) => void = () => {};
  const runs: AgentConversationCompactEvent[] = [];
  const held: ConversationCompactor = {
    compact: (event) => {
      runs.push(event);
      return new Promise<CompactionOutcome>((r) => {
        release = r;
      });
    },
  };
  const bridge = createBridge({
    client,
    port,
    signal: new AbortController().signal,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    ...(compactorOpt === "none" ? {} : { compactor: compactorOpt ?? held }),
  });
  const frame = (seq: number, data: unknown) => ({
    seq,
    type: AgentChannelEventTypes.conversationCompact,
    data,
  });
  return { bridge, reports, logs, runs, release: (o: CompactionOutcome) => release(o), frame };
}

describe("the bridge's agent.conversation_compact.v1 dispatch (07.27 D-53)", () => {
  it("a valid frame for one of the cell's bots runs the compactor once in the background and reports its outcome", async () => {
    const h = bridgeHarness();
    await h.bridge.refreshCell();
    // The frame's handler returns while the compaction still runs: the cursor is never held by it.
    await h.bridge.handleFrame(h.frame(10, EVENT));
    expect(h.runs).toEqual([EVENT]);
    expect(h.reports).toEqual([]);
    h.release("done");
    await expect.poll(() => h.reports).toEqual([[COMPACTION, { outcome: "done" }]]);
    // An additive field the mirror does not know never silences the event (07.27-03's lenient mirror).
    await h.bridge.handleFrame(h.frame(11, { ...EVENT, requestedAt: "2026-12-12T10:00:00.000Z" }));
    expect(h.runs).toHaveLength(2);
    h.release("busy");
    await expect.poll(() => h.reports.length).toBe(2);
    expect(h.reports[1]).toEqual([COMPACTION, { outcome: "busy" }]);
  });

  it("a frame for an unknown bot or with an invalid payload is ignored and nothing is reported", async () => {
    const h = bridgeHarness();
    await h.bridge.refreshCell();
    const other = "0199a6f0-0000-7000-8000-00000000a228";
    await h.bridge.handleFrame(h.frame(20, { ...EVENT, agentId: other }));
    await h.bridge.handleFrame(h.frame(21, { compactionId: COMPACTION, conversationId: CHAT }));
    await h.bridge.handleFrame(h.frame(22, { ...EVENT, agentId: 7 }));
    await h.bridge.handleFrame(h.frame(23, null));
    expect(h.runs).toEqual([]);
    expect(h.reports).toEqual([]);
    expect(h.logs).toContain(
      `seq=20: ${AgentChannelEventTypes.conversationCompact} for unknown agent ${other}; ignored`,
    );
    expect(h.logs.filter((l) => l.includes("invalid"))).toHaveLength(3);
  });

  it("without a compactor nothing runs or is reported, and the frame is logged as ignored", async () => {
    const h = bridgeHarness("none");
    await h.bridge.refreshCell();
    await h.bridge.handleFrame(h.frame(30, EVENT));
    expect(h.reports).toEqual([]);
    expect(h.logs).toContain(
      `seq=30: ${AgentChannelEventTypes.conversationCompact} ignored (compaction not available)`,
    );
  });
});

describe("client.compactionResult (07.27 D-53)", () => {
  it("posts the strict outcome to /compactions/:id/result, retries a 5xx and never a refusal", async () => {
    const seen: Array<{ url: string; method?: string; body: unknown }> = [];
    const statuses = [503, 204, 404];
    const client = createAgentChannelClient({
      apiUrl: "http://api.test/",
      token: () => "cell-token",
      backoff: { baseMs: 1, maxMs: 2 },
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
        const status = statuses.shift() ?? 204;
        return new Response(status === 204 ? null : "{}", { status });
      }) as unknown as typeof fetch,
    });
    await client.compactionResult(COMPACTION, { outcome: "busy" });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toBe(`http://api.test/agent-channel/v1/compactions/${COMPACTION}/result`);
    expect(seen[0]?.body).toEqual({ outcome: "busy" });
    // A stale or foreign id is refused (404): one attempt, the error reaches the caller (logged by id there).
    await expect(client.compactionResult(COMPACTION, { outcome: "done" })).rejects.toThrow();
    expect(seen).toHaveLength(3);
    // The body is strict before it leaves: nothing but the outcome.
    await expect(
      client.compactionResult(COMPACTION, { outcome: "done", summary: "x" } as unknown as {
        outcome: "done";
      }),
    ).rejects.toThrow();
    expect(seen).toHaveLength(3);
  });
});
