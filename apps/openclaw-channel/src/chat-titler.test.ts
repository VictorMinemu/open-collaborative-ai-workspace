/** ADR-0156: a chat's name asked of the bot's own model through OpenClaw, and its way back to the API. */
import { expect, it } from "vitest";
import type { AgentChannelChatTitleResult, CellAgent, CellSnapshot } from "./agent-channel-protocol.js";
import { AgentChannelEventTypes } from "./agent-channel-protocol.js";
import { type AgentChannelClient, createAgentChannelClient } from "./api-client.js";
import { type BridgeOptions, createBridge } from "./bridge.js";
import { type ChatTitler, createChatTitler, type LlmComplete } from "./chat-titler.js";
import { openClawAgentIdFor } from "./mention-mapper.js";

const NOVA = "0199a6f0-0000-7000-8000-00000000a156";
const CHAT = "0199a6f0-0000-7000-8000-00000000c156";
const REQUEST = "0199a6f0-0000-7000-8000-00000000d156";
const EVENT = {
  requestId: REQUEST,
  conversationId: CHAT,
  agentId: NOVA,
  instructions: "Answer with one emoji key and a title.",
  prompt: "Plan the launch",
};
const answered = { text: " rocket Plan the launch \n", provider: "fake", model: "mock-1" };

function titler(complete: LlmComplete, timeoutMs?: number) {
  const logs: string[] = [];
  const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
  const signal = new AbortController().signal;
  return { logs, t: createChatTitler({ complete, signal, log, ...(timeoutMs ? { timeoutMs } : {}) }) };
}

it("asks for one plain completion as the bot, without model, tools or session, and reports text and counts", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const { t } = titler(async (p) => {
    calls.push(p);
    return { ...answered, usage: { inputTokens: 90, outputTokens: 6, cacheReadTokens: 10 } };
  });
  const result = await t.title(EVENT);
  expect(result).toMatchObject({
    conversationId: CHAT,
    agentId: NOVA,
    text: "rocket Plan the launch",
    usage: { outputTokens: 6 },
  });
  expect(Object.keys(calls[0]!).sort()).toEqual(["agentId", "messages", "purpose", "signal", "systemPrompt"]);
  expect(calls[0]).toMatchObject({
    agentId: openClawAgentIdFor(NOVA),
    systemPrompt: EVENT.instructions,
    messages: [{ role: "user", content: EVENT.prompt }],
  });
});

it("a failure is nothing, and only its code is logged, never the provider's words", async () => {
  const { t, logs } = titler(async () => {
    throw Object.assign(new Error("bad request: Plan the launch"), { code: "LLM_DENIED" });
  });
  expect(await t.title(EVENT)).toEqual({ conversationId: CHAT, agentId: NOVA, text: null });
  expect(logs.join()).toContain("LLM_DENIED");
  expect(logs.join()).not.toContain("Plan the launch");
});

it("one at a time, and one that hangs is given up so the next goes on", async () => {
  let running = 0;
  let most = 0;
  const { t } = titler(async (p) => {
    most = Math.max(most, ++running);
    try {
      if (p.messages[0]?.content === "hang")
        await new Promise((_, reject) => p.signal.addEventListener("abort", () => reject(p.signal.reason)));
      return answered;
    } finally {
      running -= 1;
    }
  }, 30);
  const results = await Promise.all([t.title({ ...EVENT, prompt: "hang" }), t.title(EVENT)]);
  expect(results.map((r) => r.text)).toEqual([null, "rocket Plan the launch"]);
  expect(most).toBe(1);
});

function bridge(t?: ChatTitler) {
  const reports: Array<[string, AgentChannelChatTitleResult]> = [];
  const client = {
    getCell: async () =>
      ({
        protocolVersion: 1,
        cellId: "c1",
        organizationId: "o1",
        topic: "cell:o1",
        lastSeq: 1,
        agents: [{ id: NOVA, handle: "nova", status: "ready" } as unknown as CellAgent],
        providers: [],
      }) as unknown as CellSnapshot,
    async reportStatus() {},
    async chatTitleResult(id: string, body: AgentChannelChatTitleResult) {
      reports.push([id, body]);
    },
  } as unknown as AgentChannelClient;
  const port = {
    async dispatchMention() {},
    reconcile: async () => ({ changed: false, results: [] }),
  } as unknown as BridgeOptions["port"];
  const signal = new AbortController().signal;
  const b = createBridge({ client, port, signal, ...(t ? { titler: t } : {}) });
  const send = (data: unknown) =>
    b.handleFrame({ seq: 5, type: AgentChannelEventTypes.chatTitle, data } as Parameters<
      typeof b.handleFrame
    >[0]);
  return { b, send, reports };
}

it("the bridge answers the API in the background, only for its own bots", async () => {
  let release = () => {};
  const asked: string[] = [];
  const h = bridge({
    title: (event) => {
      asked.push(event.requestId);
      return new Promise((r) => {
        release = () => r({ conversationId: CHAT, agentId: NOVA, text: "rocket Launch plan" });
      });
    },
  });
  await h.b.refreshCell();
  await h.send(EVENT);
  expect(asked).toEqual([REQUEST]);
  expect(h.reports).toEqual([]);
  release();
  await expect
    .poll(() => h.reports)
    .toEqual([[REQUEST, { conversationId: CHAT, agentId: NOVA, text: "rocket Launch plan" }]]);
  await h.send({ ...EVENT, agentId: "0199a6f0-0000-7000-8000-00000000a999" });
  await h.send({ ...EVENT, prompt: "" });
  expect(asked).toHaveLength(1);

  const none = bridge();
  await none.b.refreshCell();
  await none.send(EVENT);
  expect(none.reports).toEqual([]);
});

it("the client posts the answer to its request", async () => {
  const seen: Array<{ url: string; body: unknown }> = [];
  const client = createAgentChannelClient({
    apiUrl: "http://api.test/",
    token: () => "cell-token",
    fetch: (async (url: string, init?: RequestInit) => {
      seen.push({ url, body: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch,
  });
  const body = { conversationId: CHAT, agentId: NOVA, text: null };
  await client.chatTitleResult(REQUEST, body);
  expect(seen).toEqual([{ url: `http://api.test/agent-channel/v1/chat-titles/${REQUEST}/result`, body }]);
});
