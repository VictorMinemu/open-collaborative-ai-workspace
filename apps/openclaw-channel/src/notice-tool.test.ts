/**
 * `ocw_notice` (07.24 D-05, D-06, D-31). The tracer drives the registered tool through a real Agent Channel client
 * against the fake Agent Channel API over HTTP; the renderings and the local refusals use a recording client. The
 * mirror's parity with the contracts is in plugin-contract.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentChannelNotice,
  type AgentChannelNoticeResponse,
  AgentChannelNoticeResponse as AgentChannelNoticeResponseSchema,
  NOTICE_SENTENCES,
  NOTICE_TEXT_MAX,
  NOTICE_TOOL_DESCRIPTION,
  NoticeRefusal,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError, createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import {
  createNoticeTool,
  NOTICE_TOOL,
  NOTICE_TOOL_SENTENCES,
  type NoticeToolContext,
  registerNoticeTool,
} from "./notice-tool.js";
import {
  FAKE_ERROR_CANARY,
  FAKE_NOTICE_ID,
  type FakeAgentChannelApi,
  startFakeAgentChannelApi,
} from "./testing/fake-agent-channel-api.js";
import { createToolGuard } from "./tool-guard.js";

const BOT = "0199a6f0-0000-7000-8000-00000000a025";
const DM = "0199a6f0-0000-7000-8000-00000000c025";
const SESSION = `agent:${openClawAgentIdFor(BOT)}:ocw:direct:${DM}`;
const EVENT = "0199a6f0-0000-7000-8000-00000000e025";
const NOTICE = "0199a6f0-0000-7000-8000-00000000a7e9";
const SIDE = { untrustedOutput: false, sideEffecting: true };
const NO_TURN = "There is no active conversation turn, so I can't use this tool now.";
const NOT_DELIVERED = "Not delivered (muted, duplicate or no longer a member).";

const NOTE = { text: "Your invoice is ready.\nCheck it today." };

/** A personal bot's turn for its owner: the card tool and `ocw_notice`. */
function ownerTurn(over: Partial<TurnContext> = {}): TurnContext {
  return {
    tools: ["ocw_agent_card", NOTICE_TOOL],
    toolFlags: { ocw_agent_card: SIDE, [NOTICE_TOOL]: SIDE },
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
    properties: Record<string, { type?: string; minLength?: number; maxLength?: number }>;
  };
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
};
type Factory = (ctx: NoticeToolContext) => Tool;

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
  registerNoticeTool(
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

describe("ocw_notice through a real client and the fake Agent Channel API (tracer)", () => {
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

  it("the tool sends only the model's text + the turn's eventId and agentId; delivered and not delivered read as fixed sentences", async () => {
    const { tool, begin } = real();
    begin();
    const sent = await tool().execute("call_1", NOTE);
    expect(api.notices).toEqual([{ eventId: EVENT, agentId: BOT, text: NOTE.text }]);
    expect(Object.keys(api.notices[0] ?? {}).sort()).toEqual(["agentId", "eventId", "text"]);
    expect(text(sent)).toBe("Sent the note to your owner's notices.");
    expect(sent.details).toEqual({ ok: true, noticeId: FAKE_NOTICE_ID, delivered: true });
    // Plan 14: nothing written (a muted kind, a duplicate, no longer a member) is a neutral sentence, never "muted".
    await fetch(`${api.url}/__test/notices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer: { ok: true, noticeId: null, delivered: false } }),
    });
    const dropped = await tool().execute("call_2", NOTE);
    expect(text(dropped)).toBe(NOT_DELIVERED);
    expect(dropped.details).toEqual({ ok: true, noticeId: null, delivered: false });
  });

  it("a refusal is its fixed sentence; a 5xx and an ended turn are fixed sentences, never the API's body", async () => {
    const { tool, begin } = real();
    begin();
    await fetch(`${api.url}/__test/notices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        answer: { ok: false, code: "notice_cap", sentence: NOTICE_SENTENCES.notice_cap },
      }),
    });
    const capped = await tool().execute("call_1", NOTE);
    expect(text(capped)).toBe(NOTICE_SENTENCES.notice_cap);
    expect(capped.details).toEqual({ ok: false, code: "notice_cap" });
    await fetch(`${api.url}/__test/notices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: 503 }),
    });
    const down = await tool().execute("call_2", NOTE);
    expect(text(down)).toBe(NOTICE_TOOL_SENTENCES.unreachable);
    expect(JSON.stringify(down)).not.toContain(FAKE_ERROR_CANARY);
    await fetch(`${api.url}/__test/notices`, { method: "POST", body: "{}" });
    api.endTurn(EVENT);
    const gone = await tool().execute("call_3", NOTE);
    expect(text(gone)).toBe(NOTICE_TOOL_SENTENCES.unknown_turn);
    expect(JSON.stringify(gone)).not.toContain(FAKE_ERROR_CANARY);
    expect(api.notices).toHaveLength(3);
  });

  it("the fake route is strict like the real one: an owner, a title or a kind in the body is a 400", async () => {
    for (const extra of [{ userId: BOT }, { title: "Note" }, { kind: "reminder" }]) {
      const res = await fetch(`${api.url}/agent-channel/v1/notices`, {
        method: "POST",
        headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
        body: JSON.stringify({ eventId: EVENT, agentId: BOT, ...NOTE, ...extra }),
      });
      expect(res.status).toBe(400);
    }
    expect(api.notices).toHaveLength(3);
  });
});

/** A client that records the bodies and answers `respond` (default: a delivered notice). */
function recording(respond?: (body: AgentChannelNotice) => Promise<AgentChannelNoticeResponse>) {
  const calls: AgentChannelNotice[] = [];
  const client = {
    notice: async (body: AgentChannelNotice) => {
      calls.push(structuredClone(body));
      if (respond) return respond(body);
      return { ok: true, noticeId: NOTICE, delivered: true } satisfies AgentChannelNoticeResponse;
    },
  } as unknown as AgentChannelClient;
  return { calls, ...setup(() => client) };
}

describe("ocw_notice: the schema, the renderings and the local refusals", () => {
  it("registers one tool whose closed schema takes only the text (≤ 500)", () => {
    const { registered, tool } = recording();
    expect(registered).toEqual([{ name: NOTICE_TOOL }]);
    const t = tool();
    expect(t.name).toBe("ocw_notice");
    expect(t.description).toBe(NOTICE_TOOL_DESCRIPTION);
    expect(t.parameters.additionalProperties).toBe(false);
    expect(Object.keys(t.parameters.properties)).toEqual(["text"]);
    expect(t.parameters.required).toEqual(["text"]);
    expect(t.parameters.properties.text?.maxLength).toBe(NOTICE_TEXT_MAX);
  });

  it("sends the trimmed text and logs ids only, never the text", async () => {
    const { calls, begin, tool, logs } = recording();
    begin();
    const r = await tool().execute("call_1", { text: "  Report attached.  " });
    expect(calls).toEqual([{ eventId: EVENT, agentId: BOT, text: "Report attached." }]);
    expect(text(r)).toBe(NOTICE_TOOL_SENTENCES.sent);
    const all = logs.join("\n");
    expect(all).toContain(EVENT);
    expect(all).not.toContain("Report");
  });

  it("delivered: true and delivered: false both read; not delivered never claims the person muted it", async () => {
    const yes = recording(async () => ({ ok: true, noticeId: NOTICE, delivered: true }));
    yes.begin();
    const r1 = await yes.tool().execute("call_1", NOTE);
    expect(text(r1)).toBe(NOTICE_TOOL_SENTENCES.sent);
    expect(r1.details).toEqual({ ok: true, noticeId: NOTICE, delivered: true });
    const no = recording(async () => ({ ok: true, noticeId: null, delivered: false }));
    no.begin();
    const r2 = await no.tool().execute("call_1", NOTE);
    expect(text(r2)).toBe(NOT_DELIVERED);
    expect(text(r2)).not.toMatch(/\b(?:you|they|your owner|the person) muted\b/iu);
    expect(r2.details).toEqual({ ok: true, noticeId: null, delivered: false });
    // A contradictory answer (delivered without an id) is read as not delivered, never as sent.
    const odd = recording(async () => ({ ok: true, noticeId: null, delivered: true }));
    odd.begin();
    expect(text(await odd.tool().execute("call_1", NOTE))).toBe(NOT_DELIVERED);
  });

  it("every refusal renders exactly its fixed sentence; an unknown code from a newer API reads the API's one-line sentence", async () => {
    for (const code of NoticeRefusal.options) {
      const { begin, tool } = recording(async () => ({ ok: false, code, sentence: "the API's own words" }));
      begin();
      const r = await tool().execute("call_1", NOTE);
      expect(text(r), code).toBe(NOTICE_SENTENCES[code]);
      expect(r.details).toEqual({ ok: false, code });
    }
    const newer = recording(async () => ({ ok: false, code: "brand_new", sentence: "Not now.\nReally." }));
    newer.begin();
    expect(text(await newer.tool().execute("call_1", NOTE))).toBe("Not now. Really.");
  });

  it("a refusal thrown with the API's {ok: false, code, sentence} body renders the same fixed sentence", async () => {
    const { begin, tool } = recording(async () => {
      throw new AgentChannelHttpError(403, "/notices", "403", "not_owner_turn", undefined, undefined, {
        ok: false,
        code: "not_owner_turn",
        sentence: "ignored",
      });
    });
    begin();
    expect(text(await tool().execute("call_1", NOTE))).toBe(NOTICE_SENTENCES.not_owner_turn);
  });

  it("a schema failure is refused locally with the schema message and sends nothing", async () => {
    const { calls, begin, tool } = recording();
    expect(text(await tool().execute("call_1", NOTE))).toBe(NO_TURN);
    begin(ownerTurn({ tools: ["ocw_agent_card"] }));
    expect(text(await tool().execute("call_2", NOTE))).toBe(NOTICE_SENTENCES.not_in_turn);
    begin();
    const cases: Array<[unknown, string]> = [
      [{ text: "" }, NOTICE_TOOL_SENTENCES.bad_text],
      [{ text: " \n " }, NOTICE_TOOL_SENTENCES.bad_text],
      [{ text: "t".repeat(NOTICE_TEXT_MAX + 1) }, NOTICE_TOOL_SENTENCES.bad_text],
      [{ text: 42 }, NOTICE_TOOL_SENTENCES.bad_text],
      [{}, NOTICE_TOOL_SENTENCES.bad_text],
      ["Report attached.", NOTICE_TOOL_SENTENCES.bad_text],
      [{ ...NOTE, userId: BOT }, NOTICE_TOOL_SENTENCES.extra_keys],
      [{ ...NOTE, title: "Note" }, NOTICE_TOOL_SENTENCES.extra_keys],
      [{ ...NOTE, kind: "reminder" }, NOTICE_TOOL_SENTENCES.extra_keys],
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
    expect(text(await down.tool().execute("call_1", NOTE))).toBe(NOTICE_TOOL_SENTENCES.unreachable);
    const bad = recording(async () => AgentChannelNoticeResponseSchema.parse({ ok: true, noticeId: NOTICE }));
    bad.begin();
    expect(text(await bad.tool().execute("call_1", NOTE))).toBe(NOTICE_TOOL_SENTENCES.unreadable);
    const none = setup(() => null);
    none.begin();
    expect(text(await none.tool().execute("call_1", NOTE))).toBe(NOTICE_TOOL_SENTENCES.unreachable);
  });
});

describe("createNoticeTool (the registered factory)", () => {
  it("builds the same tool the registration registers, for one tool context", () => {
    const guard = createToolGuard({ client: () => null });
    const ctx: NoticeToolContext = { sessionKey: SESSION, agentId: openClawAgentIdFor(BOT) };
    const t = createNoticeTool({ guard, client: () => null }, ctx);
    expect(t.name).toBe(NOTICE_TOOL);
    expect(t.description).toBe(setup(() => null).tool().description);
  });
});
