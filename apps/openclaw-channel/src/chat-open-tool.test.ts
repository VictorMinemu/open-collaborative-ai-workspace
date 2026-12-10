/**
 * `ocw_chat_open` (07.23 D-03, D-12, D-14). The tracer drives the registered tool through a real Agent Channel client
 * against the fake Agent Channel API over HTTP; the renderings and the local refusals use a recording client. The
 * mirror parity block parses the same fixtures with the contracts' schemas (`packages/contracts/src/agent-chats.ts`).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_CHAT_EMOJI_KEYS,
  AGENT_CHAT_OPEN_DAILY_CAP,
  AGENT_CHAT_TITLE_MAX,
  type AgentChannelChatOpen,
  type AgentChannelChatOpenResponse,
  AgentChannelChatOpenResponse as AgentChannelChatOpenResponseSchema,
  AgentChannelChatOpen as AgentChannelChatOpenSchema,
  CHAT_OPEN_FLAGS,
  CHAT_OPEN_MESSAGE_MAX,
  CHAT_OPEN_SENTENCES,
  CHAT_OPEN_TOOL_DESCRIPTION,
  ChatOpenRefusal,
  CHAT_OPEN_TOOL as MIRROR_CHAT_OPEN_TOOL,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError, createAgentChannelClient } from "./api-client.js";
import {
  CHAT_OPEN_TOOL,
  CHAT_OPEN_TOOL_SENTENCES,
  type ChatOpenToolContext,
  chatOpenKey,
  registerChatOpenTool,
  renderChatOpen,
} from "./chat-open-tool.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import {
  FAKE_ERROR_CANARY,
  FAKE_OPENED_CHAT,
  type FakeAgentChannelApi,
  startFakeAgentChannelApi,
} from "./testing/fake-agent-channel-api.js";
import { loadRegistry, type PluginEntry } from "./testing/openclaw-host.js";
import { createToolGuard, setToolGuardClient, toolGuard } from "./tool-guard.js";
import { withTurnScopedTools } from "./turn-scoped-tools.js";

vi.mock(
  "openclaw/plugin-sdk/channel-core",
  async () => (await import("./testing/openclaw-host.js")).channelCoreModule,
);

const { default: entry } = (await import("./index.js")) as unknown as { default: PluginEntry };
const manifest = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "..", "openclaw.plugin.json"), "utf8"),
) as { id: string; contracts?: { tools?: string[] } };

const BOT = "0199a6f0-0000-7000-8000-00000000a023";
const DM = "0199a6f0-0000-7000-8000-00000000c023";
const SESSION = `agent:${openClawAgentIdFor(BOT)}:ocw:direct:${DM}`;
const EVENT = "0199a6f0-0000-7000-8000-00000000e023";
const CHAT = "0199a6f0-0000-7000-8000-00000000c0c1";
const SIDE = { untrustedOutput: false, sideEffecting: true };
const NO_TURN = "There is no active conversation turn, so I can't use this tool now.";

const PLAN = { title: "Q1 launch plan", emoji: "target", message: "Here is the plan for the Q1 launch." };

/** A personal bot's turn for its owner: the card tool and the chat-open tool. */
function ownerTurn(over: Partial<TurnContext> = {}): TurnContext {
  return {
    tools: ["ocw_agent_card", CHAT_OPEN_TOOL],
    toolFlags: { ocw_agent_card: SIDE, [CHAT_OPEN_TOOL]: SIDE },
    memory: [],
    now: null,
    maxToolCalls: 8,
    maxWebCalls: 5,
    ...over,
  };
}

type ToolResult = { content: Array<{ type: string; text: string }>; details: Record<string, unknown> };
type Tool = {
  name: string;
  label: string;
  description: string;
  parameters: {
    type: string;
    additionalProperties: boolean;
    required?: string[];
    properties: Record<string, { type?: string; minLength?: number; maxLength?: number; enum?: string[] }>;
  };
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
};
type Factory = (ctx: ChatOpenToolContext) => Tool;

const text = (r: ToolResult) => r.content.map((c) => c.text).join("");

function setup(client: () => AgentChannelClient | null): {
  tool: () => Tool;
  begin: (t?: TurnContext, tainted?: boolean) => void;
  registered: Array<{ name: string }>;
  logs: string[];
} {
  const guard = createToolGuard({ client });
  const registered: Array<{ factory: Factory; opts: { name: string } }> = [];
  const logs: string[] = [];
  registerChatOpenTool(
    {
      registerTool: (factory: Factory, opts: { name: string }) => registered.push({ factory, opts }),
    } as never,
    { guard, client, logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } },
  );
  const tool = () => {
    const r = registered[0];
    if (!r) throw new Error("not registered");
    return r.factory({ sessionKey: SESSION, agentId: openClawAgentIdFor(BOT) });
  };
  const begin = (t: TurnContext = ownerTurn(), tainted = false) =>
    guard.beginTurn(SESSION, { eventId: EVENT, agentId: BOT, turn: t, conversationId: DM, tainted });
  return { tool, begin, registered: registered.map((r) => r.opts), logs };
}

describe("ocw_chat_open through a real client and the fake Agent Channel API (tracer)", () => {
  let api: FakeAgentChannelApi;

  beforeEach(async () => {
    api = await startFakeAgentChannelApi({ agents: [], providers: [] });
  });

  afterEach(async () => {
    await api.close();
  });

  const real = () => {
    const client = createAgentChannelClient({ apiUrl: api.url, token: () => api.token });
    return setup(() => client);
  };

  it("posts exactly {eventId, agentId, key, title, emoji, message} to /chats/open and tells the model the chat opened", async () => {
    const { tool, begin } = real();
    begin();
    const r = await tool().execute("call_1", PLAN);
    expect(api.chatOpens).toEqual([
      { eventId: EVENT, agentId: BOT, key: chatOpenKey(PLAN.title, PLAN.message), ...PLAN },
    ]);
    const body = api.chatOpens[0] as AgentChannelChatOpen;
    expect(Object.keys(body).sort()).toEqual(["agentId", "emoji", "eventId", "key", "message", "title"]);
    expect(body.key).toMatch(/^[A-Za-z0-9_-]{1,64}$/u);
    expect(text(r)).toBe("Opened chat «Q1 launch plan».");
    expect(r.details).toEqual({ ok: true, conversationId: FAKE_OPENED_CHAT, created: true });
    // Never a URL to the chat (D-03): the model reads the title only.
    expect(text(r)).not.toMatch(/https?:|\/chats?\//u);
  });

  it("the same call retried (another dispatch attempt) carries the same key; two different calls in one turn carry two keys", async () => {
    const { tool, begin } = real();
    begin();
    await tool().execute("call_1", PLAN);
    begin();
    await tool().execute("call_9", PLAN);
    await tool().execute("call_2", { title: "Hiring pipeline", message: "Let's track the open roles here." });
    const keys = api.chatOpens.map((b) => b.key);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    // The emoji is cosmetic: it never changes which chat a call opens.
    expect(chatOpenKey("Q1 launch plan", "Here is the plan.")).toBe(
      chatOpenKey("  Q1  launch plan ", "Here is the plan."),
    );
  });

  it("a refusal answer is the contracts' fixed sentence; a 5xx and an ended turn are fixed sentences, never the API's body", async () => {
    const { tool, begin } = real();
    begin();
    await fetch(`${api.url}/__test/chats`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        answer: { ok: false, code: "cap_reached", sentence: CHAT_OPEN_SENTENCES.cap_reached },
      }),
    });
    const capped = await tool().execute("call_1", PLAN);
    expect(text(capped)).toBe(
      `You already opened ${AGENT_CHAT_OPEN_DAILY_CAP} chats today. Continue in this chat instead.`,
    );
    expect(capped.details).toEqual({ ok: false, code: "cap_reached" });
    await fetch(`${api.url}/__test/chats`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: 503 }),
    });
    const down = await tool().execute("call_2", PLAN);
    expect(text(down)).toBe(CHAT_OPEN_TOOL_SENTENCES.unreachable);
    expect(JSON.stringify(down)).not.toContain(FAKE_ERROR_CANARY);
    await fetch(`${api.url}/__test/chats`, { method: "POST", body: "{}" });
    api.endTurn(EVENT);
    const gone = await tool().execute("call_3", PLAN);
    expect(text(gone)).toBe(CHAT_OPEN_TOOL_SENTENCES.unknown_turn);
    expect(JSON.stringify(gone)).not.toContain(FAKE_ERROR_CANARY);
    expect(api.chatOpens).toHaveLength(3);
  });

  it("through the real entry and the real gate: after outside content tainted the turn, the call still reaches /chats/open (D-14), never /tool-calls", async () => {
    setToolGuardClient(createAgentChannelClient({ apiUrl: api.url, token: () => api.token }));
    const ctx = { sessionKey: SESSION, agentId: openClawAgentIdFor(BOT) };
    try {
      toolGuard.beginTurn(SESSION, {
        eventId: EVENT,
        agentId: BOT,
        turn: ownerTurn(),
        conversationId: DM,
        tainted: true,
      });
      const call = { toolName: CHAT_OPEN_TOOL, toolCallId: "call_1", params: PLAN };
      expect(await toolGuard.beforeToolCall(call, ctx)).toBeUndefined();
      expect(api.toolCalls).toEqual([]);
      const owned = loadRegistry(entry, manifest, { mode: "full" }).tools.find((t) =>
        t.names.includes(CHAT_OPEN_TOOL),
      );
      if (!owned) throw new Error(`${CHAT_OPEN_TOOL} is not registered`);
      const r = await (owned.factory as Factory)(ctx).execute("call_1", PLAN);
      expect(text(r)).toBe("Opened chat «Q1 launch plan».");
      expect(api.chatOpens).toEqual([
        { eventId: EVENT, agentId: BOT, key: chatOpenKey(PLAN.title, PLAN.message), ...PLAN },
      ]);
      // A turn that does not offer it never reaches the route.
      toolGuard.beginTurn(SESSION, {
        eventId: EVENT,
        agentId: BOT,
        turn: ownerTurn({ tools: ["ocw_agent_card"] }),
        conversationId: DM,
      });
      expect(await toolGuard.beforeToolCall(call, ctx)).toMatchObject({ block: true });
      expect(api.chatOpens).toHaveLength(1);
    } finally {
      toolGuard.endTurn(SESSION);
      setToolGuardClient(null);
    }
  });

  it("the fake route is strict like the real one: a person or a conversation in the body is a 400", async () => {
    for (const extra of [{ userId: CHAT }, { conversationId: CHAT }]) {
      const res = await fetch(`${api.url}/agent-channel/v1/chats/open`, {
        method: "POST",
        headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
        body: JSON.stringify({ eventId: EVENT, agentId: BOT, key: "k1", ...PLAN, ...extra }),
      });
      expect(res.status).toBe(400);
    }
    expect(api.chatOpens).toHaveLength(2);
  });
});

/** A client that records the bodies and answers `respond` (default: a new chat). */
function recording(respond?: (body: AgentChannelChatOpen) => Promise<AgentChannelChatOpenResponse>) {
  const calls: AgentChannelChatOpen[] = [];
  const client = {
    chatOpen: async (body: AgentChannelChatOpen) => {
      calls.push(structuredClone(body));
      if (respond) return respond(body);
      return { ok: true, conversationId: CHAT, created: true } satisfies AgentChannelChatOpenResponse;
    },
  } as unknown as AgentChannelClient;
  return { calls, ...setup(() => client) };
}

describe("ocw_chat_open: the schema, the renderings and the local refusals", () => {
  it("registers one tool whose closed schema takes only a title (≤ 80), an emoji key from the list and the first message", () => {
    const { registered, tool } = recording();
    expect(registered).toEqual([{ name: CHAT_OPEN_TOOL }]);
    const t = tool();
    expect(t.name).toBe("ocw_chat_open");
    expect(t.description).toBe(CHAT_OPEN_TOOL_DESCRIPTION);
    expect(t.parameters.additionalProperties).toBe(false);
    expect(Object.keys(t.parameters.properties)).toEqual(["title", "emoji", "message"]);
    expect(t.parameters.required).toEqual(["title", "message"]);
    expect(t.parameters.properties.title?.maxLength).toBe(AGENT_CHAT_TITLE_MAX);
    expect(t.parameters.properties.emoji?.enum).toEqual([...AGENT_CHAT_EMOJI_KEYS]);
    expect(t.parameters.properties.message?.maxLength).toBe(CHAT_OPEN_MESSAGE_MAX);
  });

  it("sends the trimmed title and message, no emoji when none was given, and logs ids only", async () => {
    const { calls, begin, tool, logs } = recording();
    begin();
    const r = await tool().execute("call_1", {
      title: "  Weekly report ",
      message: " Draft attached below. ",
    });
    expect(calls).toEqual([
      {
        eventId: EVENT,
        agentId: BOT,
        key: chatOpenKey("Weekly report", "Draft attached below."),
        title: "Weekly report",
        message: "Draft attached below.",
      },
    ]);
    expect(text(r)).toBe("Opened chat «Weekly report».");
    const all = logs.join("\n");
    expect(all).toContain(EVENT);
    for (const secret of ["Weekly", "Draft", calls[0]?.key ?? "?"]) expect(all).not.toContain(secret);
  });

  it("an emoji that is not a key of the list is left out (the chat gets the default), never refused", async () => {
    const { calls, begin, tool } = recording();
    begin();
    for (const emoji of ["pig", "🎯", "", null]) await tool().execute("call_1", { ...PLAN, emoji });
    for (const body of calls) expect(body).not.toHaveProperty("emoji");
    expect(calls).toHaveLength(4);
  });

  it("an answer for a chat opened earlier by the same call (created: false) reads the same", async () => {
    const { begin, tool } = recording(async () => ({ ok: true, conversationId: CHAT, created: false }));
    begin();
    const r = await tool().execute("call_1", PLAN);
    expect(text(r)).toBe("Opened chat «Q1 launch plan».");
    expect(r.details).toEqual({ ok: true, conversationId: CHAT, created: false });
  });

  it("every refusal renders exactly its fixed sentence; an unknown code from a newer API reads the API's one-line sentence", async () => {
    for (const code of ChatOpenRefusal.options) {
      const { begin, tool } = recording(async () => ({ ok: false, code, sentence: "the API's own words" }));
      begin();
      const r = await tool().execute("call_1", PLAN);
      expect(text(r), code).toBe(CHAT_OPEN_SENTENCES[code]);
      expect(r.details).toEqual({ ok: false, code });
    }
    const newer = recording(async () => ({
      ok: false,
      code: "brand_new" as never,
      sentence: "Not now.\nReally <b>not</b>.",
    }));
    newer.begin();
    expect(text(await newer.tool().execute("call_1", PLAN))).toBe("Not now. Really bnot/b.");
  });

  it("a refusal thrown with the API's {ok: false, code, sentence} body renders the same fixed sentence", async () => {
    const { begin, tool } = recording(async () => {
      throw new AgentChannelHttpError(403, "/chats/open", "403", "not_owner_turn", undefined, undefined, {
        ok: false,
        code: "not_owner_turn",
        sentence: "ignored",
      });
    });
    begin();
    expect(text(await tool().execute("call_1", PLAN))).toBe(CHAT_OPEN_SENTENCES.not_owner_turn);
  });

  it("refused locally without a request: no turn, the tool not on the turn, a missing or empty field, a long title or message, an extra key", async () => {
    const { calls, begin, tool } = recording();
    expect(text(await tool().execute("call_1", PLAN))).toBe(NO_TURN);
    begin(ownerTurn({ tools: ["ocw_agent_card"] }));
    expect(text(await tool().execute("call_2", PLAN))).toBe(CHAT_OPEN_SENTENCES.not_in_turn);
    begin();
    const cases: Array<[unknown, string]> = [
      [{ title: PLAN.title }, CHAT_OPEN_TOOL_SENTENCES.bad_message],
      [{ ...PLAN, message: "   " }, CHAT_OPEN_TOOL_SENTENCES.bad_message],
      [{ ...PLAN, message: "x".repeat(CHAT_OPEN_MESSAGE_MAX + 1) }, CHAT_OPEN_TOOL_SENTENCES.bad_message],
      [{ ...PLAN, message: 42 }, CHAT_OPEN_TOOL_SENTENCES.bad_message],
      [{ message: PLAN.message }, CHAT_OPEN_TOOL_SENTENCES.bad_title],
      [{ ...PLAN, title: " " }, CHAT_OPEN_TOOL_SENTENCES.bad_title],
      [{ ...PLAN, title: "t".repeat(AGENT_CHAT_TITLE_MAX + 1) }, CHAT_OPEN_TOOL_SENTENCES.bad_title],
      [{ ...PLAN, userId: CHAT }, CHAT_OPEN_TOOL_SENTENCES.extra_keys],
      [{ ...PLAN, conversationId: CHAT }, CHAT_OPEN_TOOL_SENTENCES.extra_keys],
      [{ ...PLAN, key: "mine" }, CHAT_OPEN_TOOL_SENTENCES.extra_keys],
      ["Q1 launch plan", CHAT_OPEN_TOOL_SENTENCES.bad_title],
    ];
    for (const [params, sentence] of cases) {
      expect(text(await tool().execute("call_3", params)), JSON.stringify(params).slice(0, 80)).toBe(
        sentence,
      );
    }
    expect(calls).toEqual([]);
  });

  it("a network failure is the unreachable sentence; an answer it cannot read is the unreadable sentence; no client is unreachable", async () => {
    const down = recording(async () => {
      throw new TypeError("fetch failed");
    });
    down.begin();
    expect(text(await down.tool().execute("call_1", PLAN))).toBe(CHAT_OPEN_TOOL_SENTENCES.unreachable);
    const bad = recording(async () => AgentChannelChatOpenResponseSchema.parse({ ok: true }));
    bad.begin();
    expect(text(await bad.tool().execute("call_1", PLAN))).toBe(CHAT_OPEN_TOOL_SENTENCES.unreadable);
    const none = setup(() => null);
    none.begin();
    expect(text(await none.tool().execute("call_1", PLAN))).toBe(CHAT_OPEN_TOOL_SENTENCES.unreachable);
  });

  it("the title is shown on one line, without markup characters", () => {
    const r = renderChatOpen({ ok: true, conversationId: CHAT, created: true }, "Plan\n<b>Q1</b> `x`");
    expect(text(r)).toBe("Opened chat «Plan bQ1/b x».");
  });
});

describe("turn scoping and the contracts mirror (07.23 D-03)", () => {
  // Non-literal specifier: the contracts package lives outside this package (and is not type-checked from here).
  const contracts = (file: string) =>
    new URL(`../../../packages/contracts/src/${file}`, import.meta.url).href;
  type Schema = { safeParse: (v: unknown) => { success: boolean; data?: unknown } };
  const load = async () => ({
    chats: (await import(contracts("agent-chats.ts"))) as Record<string, unknown> & {
      AgentChannelChatOpen: Schema;
      AgentChannelChatOpenResponse: Schema;
      ChatOpenRefusal: { options: string[] };
      CHAT_OPEN_SENTENCES: Record<string, string>;
      AGENT_CHAT_EMOJI: ReadonlyArray<{ key: string }>;
      AGENT_CHAT_TITLE_MAX: number;
      AGENT_CHAT_OPEN_DAILY_CAP: number;
      MessageBody?: unknown;
    },
    caps: (await import(contracts("bot-capabilities.ts"))) as {
      BUILTIN_TOOLS: Record<string, string>;
      CHAT_OPEN_FLAGS: unknown;
      CHAT_OPEN_TOOL_DESCRIPTION: string;
    },
    chat: (await import(contracts("chat.ts"))) as { MessageBody: Schema },
  });

  it("is configured for every bot served delivered-turn tools, never from GET /cell alone", () => {
    expect(withTurnScopedTools(["ocw_agent_card"])).toContain(CHAT_OPEN_TOOL);
    expect(withTurnScopedTools(["web_search"])).toEqual(["web_search"]);
  });

  it("the tool name, its flags, its description, the limits, the emoji keys, the refusal codes and sentences are the contracts'", async () => {
    const { chats, caps, chat } = await load();
    expect(CHAT_OPEN_TOOL).toBe(MIRROR_CHAT_OPEN_TOOL);
    expect(CHAT_OPEN_TOOL).toBe(caps.BUILTIN_TOOLS.chatOpen);
    expect({ ...CHAT_OPEN_FLAGS }).toEqual(caps.CHAT_OPEN_FLAGS);
    expect(CHAT_OPEN_TOOL_DESCRIPTION).toBe(caps.CHAT_OPEN_TOOL_DESCRIPTION);
    expect(AGENT_CHAT_TITLE_MAX).toBe(chats.AGENT_CHAT_TITLE_MAX);
    expect(AGENT_CHAT_OPEN_DAILY_CAP).toBe(chats.AGENT_CHAT_OPEN_DAILY_CAP);
    expect([...AGENT_CHAT_EMOJI_KEYS]).toEqual(chats.AGENT_CHAT_EMOJI.map((e) => e.key));
    expect(chat.MessageBody.safeParse("x".repeat(CHAT_OPEN_MESSAGE_MAX)).success).toBe(true);
    expect(chat.MessageBody.safeParse("x".repeat(CHAT_OPEN_MESSAGE_MAX + 1)).success).toBe(false);
    expect([...ChatOpenRefusal.options]).toEqual([...chats.ChatOpenRefusal.options]);
    expect({ ...CHAT_OPEN_SENTENCES }).toEqual({ ...chats.CHAT_OPEN_SENTENCES });
  });

  it("the request the cell sends and every answer variant parse identically in both copies", async () => {
    const { chats } = await load();
    const U = (n: number) => `0199b1c2-d3e4-7f5a-8b9c-${String(n).padStart(12, "0")}`;
    const request = { eventId: U(1), agentId: U(2), key: chatOpenKey(PLAN.title, PLAN.message), ...PLAN };
    expect(AgentChannelChatOpenSchema.parse(request)).toEqual(request);
    expect(chats.AgentChannelChatOpen.safeParse(request).data).toEqual(request);
    const { emoji: _emoji, ...noEmoji } = request;
    const variants: unknown[] = [
      request,
      noEmoji,
      { ...request, title: "  Padded  " },
      { ...request, title: " " },
      { ...request, title: "t".repeat(AGENT_CHAT_TITLE_MAX + 1) },
      { ...request, emoji: "pig" },
      { ...request, message: "" },
      { ...request, message: "m".repeat(CHAT_OPEN_MESSAGE_MAX + 1) },
      { ...request, key: "" },
      { ...request, key: "k".repeat(65) },
      { ...request, key: "has space" },
      { ...request, userId: U(3) },
      { ...request, conversationId: U(4) },
    ];
    for (const v of variants) {
      const mine = AgentChannelChatOpenSchema.safeParse(v);
      const theirs = chats.AgentChannelChatOpen.safeParse(v);
      expect(mine.success, JSON.stringify(v).slice(0, 120)).toBe(theirs.success);
      if (mine.success) expect(mine.data).toEqual(theirs.data);
    }
    const answers = [
      { ok: true, conversationId: U(5), created: true },
      { ok: true, conversationId: U(5), created: false },
      ...Object.entries(chats.CHAT_OPEN_SENTENCES).map(([code, sentence]) => ({ ok: false, code, sentence })),
    ];
    for (const answer of answers) {
      expect(AgentChannelChatOpenResponseSchema.parse(answer)).toEqual(answer);
      expect(chats.AgentChannelChatOpenResponse.safeParse(answer).data).toEqual(answer);
    }
  });
});
