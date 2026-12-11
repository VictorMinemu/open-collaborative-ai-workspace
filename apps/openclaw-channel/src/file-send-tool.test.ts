/**
 * `ocw_file_send` (07.25 D-06, D-46). The tracer drives the registered tool through a real Agent Channel client against
 * the fake Agent Channel API over HTTP; the renderings and the local refusals use a recording client. The mirror's
 * parity with the contracts is in plugin-contract.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentChannelFileSend,
  type AgentChannelFileSendResponse,
  AgentChannelFileSendResponse as AgentChannelFileSendResponseSchema,
  FILE_SEND_LIMITS,
  FILE_SEND_SENTENCES,
  FILE_SEND_TOOL_DESCRIPTION,
  FileSendRefusal,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError, createAgentChannelClient } from "./api-client.js";
import {
  createFileSendTool,
  FILE_SEND_TOOL,
  FILE_SEND_TOOL_SENTENCES,
  type FileSendToolContext,
  registerFileSendTool,
} from "./file-send-tool.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import {
  FAKE_ERROR_CANARY,
  FAKE_FILE_SEND_ID,
  type FakeAgentChannelApi,
  startFakeAgentChannelApi,
} from "./testing/fake-agent-channel-api.js";
import { createToolGuard } from "./tool-guard.js";

const BOT = "0199a6f0-0000-7000-8000-00000000a725"; // Nova
const DM = "0199a6f0-0000-7000-8000-00000000c725"; // Sam's DM with Nova
const SESSION = `agent:${openClawAgentIdFor(BOT)}:ocw:direct:${DM}`;
const EVENT = "0199a6f0-0000-7000-8000-00000000e725";
const ATTACHMENT = "0199a6f0-0000-7000-8000-00000000f725";
const SIDE = { untrustedOutput: false, sideEffecting: true };
const NO_TURN = "There is no active conversation turn, so I can't use this tool now.";

const CONTENT = "# Q3 report\n\nRevenue grew 12 % — mostly in Madrid.\n";
const FILE = { name: "report.md", content: CONTENT };
const SECRET_NAME = "salaries-q3.md";
const SECRET_CONTENT = "Sam earns 4,200 a month.";

/** Sam's turn with Nova: the card tool and `ocw_file_send`. */
function samTurn(over: Partial<TurnContext> = {}): TurnContext {
  return {
    tools: ["ocw_agent_card", FILE_SEND_TOOL],
    toolFlags: { ocw_agent_card: SIDE, [FILE_SEND_TOOL]: SIDE },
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
type Factory = (ctx: FileSendToolContext) => Tool;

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
  registerFileSendTool(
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
  const begin = (t: TurnContext = samTurn(), tainted = false) =>
    guard.beginTurn(SESSION, { eventId: EVENT, agentId: BOT, turn: t, conversationId: DM, tainted });
  return { tool, begin, registered: registered.map((r) => r.opts), logs };
}

describe("ocw_file_send through a real client and the fake Agent Channel API (tracer)", () => {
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
  const knobs = (body: unknown) =>
    fetch(`${api.url}/__test/file-sends`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("Nova sends report.md in Sam's turn: the fake API records exactly { eventId, agentId, name, content } and the tool answers that report.md was attached to the reply with its size", async () => {
    const { tool, begin } = real();
    begin();
    const sent = await tool().execute("call_1", FILE);
    expect(api.fileSends).toEqual([{ eventId: EVENT, agentId: BOT, name: "report.md", content: CONTENT }]);
    expect(Object.keys(api.fileSends[0] ?? {}).sort()).toEqual(["agentId", "content", "eventId", "name"]);
    const size = Buffer.byteLength(CONTENT, "utf8");
    expect(text(sent)).toBe(`Attached report.md (${size} bytes) to your reply.`);
    expect(sent.details).toEqual({ ok: true, attachmentId: FAKE_FILE_SEND_ID, name: "report.md", size });
  });

  it("content over 1 MiB in UTF-8 bytes is refused before any request; exactly 1 MiB is sent", async () => {
    const { tool, begin } = real();
    begin();
    const exact = "é".repeat(FILE_SEND_LIMITS.maxBytes / 2);
    expect(Buffer.byteLength(exact, "utf8")).toBe(1_048_576);
    for (const content of [`${exact}é`, "a".repeat(FILE_SEND_LIMITS.maxBytes + 1)]) {
      const r = await tool().execute("call_1", { name: "big.txt", content });
      expect(text(r)).toBe(FILE_SEND_SENTENCES.too_large);
      expect(r.details).toEqual({ ok: false, code: "too_large" });
    }
    expect(api.fileSends).toEqual([]);
    const ok = await tool().execute("call_2", { name: "big.txt", content: exact });
    expect(text(ok)).toBe("Attached big.txt (1048576 bytes) to your reply.");
    expect(api.fileSends).toHaveLength(1);
    expect(api.fileSends[0]?.content).toBe(exact);
  });

  it("a refusal returns the API's sentence for a known code (the contracts' one) and the API's own only for a newer code", async () => {
    const { tool, begin } = real();
    begin();
    await knobs({ answer: { ok: false, code: "turn_limit", sentence: "x" } });
    const capped = await tool().execute("call_1", FILE);
    expect(text(capped)).toBe(FILE_SEND_SENTENCES.turn_limit);
    expect(capped.details).toEqual({ ok: false, code: "turn_limit" });
    await knobs({ answer: { ok: false, code: "future_code", sentence: "Try later." } });
    const newer = await tool().execute("call_2", FILE);
    expect(text(newer)).toBe("Try later.");
    expect(newer.details).toEqual({ ok: false, code: "future_code" });
    expect(api.fileSends).toHaveLength(2);
  });

  it("an ended turn and a 500 answer fixed sentences and never the API's message", async () => {
    const { tool, begin } = real();
    begin();
    await knobs({ status: 500 });
    const down = await tool().execute("call_1", FILE);
    expect(text(down)).toBe(FILE_SEND_TOOL_SENTENCES.unreachable);
    expect(JSON.stringify(down)).not.toContain(FAKE_ERROR_CANARY);
    await knobs({});
    api.endTurn(EVENT);
    const gone = await tool().execute("call_2", FILE);
    expect(text(gone)).toBe(FILE_SEND_TOOL_SENTENCES.unknown_turn);
    expect(gone.details).toEqual({ ok: false, code: "unknown_turn" });
    expect(JSON.stringify(gone)).not.toContain(FAKE_ERROR_CANARY);
    expect(api.fileSends).toHaveLength(2);
  });

  it("the fake route is strict like the real one: a conversation, a message or a content type in the body is a 400", async () => {
    for (const extra of [{ conversationId: DM }, { messageId: EVENT }, { contentType: "text/markdown" }]) {
      const res = await fetch(`${api.url}/agent-channel/v1/files/send`, {
        method: "POST",
        headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
        body: JSON.stringify({ eventId: EVENT, agentId: BOT, ...FILE, ...extra }),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(FAKE_ERROR_CANARY);
    }
    expect(api.fileSends).toHaveLength(3);
  });
});

/** A client that records the bodies and answers `respond` (default: the file attached). */
function recording(respond?: (body: AgentChannelFileSend) => Promise<AgentChannelFileSendResponse>) {
  const calls: AgentChannelFileSend[] = [];
  const client = {
    fileSend: async (body: AgentChannelFileSend) => {
      calls.push(structuredClone(body));
      if (respond) return respond(body);
      return {
        ok: true,
        attachmentId: ATTACHMENT,
        name: body.name,
        size: Buffer.byteLength(body.content, "utf8"),
      } satisfies AgentChannelFileSendResponse;
    },
  } as unknown as AgentChannelClient;
  return { calls, ...setup(() => client) };
}

describe("ocw_file_send: the schema, the renderings and the local refusals", () => {
  it("registers one tool whose closed schema takes only the name and the content", () => {
    const { registered, tool } = recording();
    expect(registered).toEqual([{ name: FILE_SEND_TOOL }]);
    const t = tool();
    expect(t.name).toBe("ocw_file_send");
    expect(t.description).toBe(FILE_SEND_TOOL_DESCRIPTION);
    expect(t.parameters.additionalProperties).toBe(false);
    expect(Object.keys(t.parameters.properties)).toEqual(["name", "content"]);
    expect(t.parameters.required).toEqual(["name", "content"]);
    expect(t.parameters.properties.name?.maxLength).toBe(255);
  });

  it("sends the trimmed name with the content untouched, accepts any case of a listed extension, and logs ids only", async () => {
    const { calls, begin, tool, logs } = recording();
    begin();
    const r = await tool().execute("call_1", { name: `  ${SECRET_NAME}  `, content: SECRET_CONTENT });
    expect(calls).toEqual([{ eventId: EVENT, agentId: BOT, name: SECRET_NAME, content: SECRET_CONTENT }]);
    expect(r.details).toEqual({
      ok: true,
      attachmentId: ATTACHMENT,
      name: SECRET_NAME,
      size: Buffer.byteLength(SECRET_CONTENT, "utf8"),
    });
    for (const name of ["DATA.CSV", "page.HTM", "notes.Markdown", "a.b.json", "table.tsv", "readme.txt"]) {
      expect(text(await tool().execute("call_2", { name, content: "x" })), name).toMatch(/^Attached /u);
    }
    // A refusal is logged with its code, never the name or the content either.
    const refusing = recording(async () => ({ ok: false, code: "daily_limit", sentence: "x" }));
    refusing.begin();
    await refusing.tool().execute("call_3", { name: SECRET_NAME, content: SECRET_CONTENT });
    const all = [...logs, ...refusing.logs].join("\n");
    expect(all).toContain(EVENT);
    expect(all).toContain("daily_limit");
    expect(all).not.toContain("salaries");
    expect(all).not.toContain("4,200");
  });

  it("a lone surrogate is refused as not_utf8 before any request", async () => {
    const { calls, begin, tool } = recording();
    begin();
    for (const content of ["abc\uD800def", "\uDC00", `ok ${"\uD83D"}`]) {
      const r = await tool().execute("call_1", { name: "notes.md", content });
      expect(text(r)).toBe(FILE_SEND_SENTENCES.not_utf8);
      expect(r.details).toEqual({ ok: false, code: "not_utf8" });
    }
    // A well-formed pair is fine.
    expect(text(await tool().execute("call_2", { name: "notes.md", content: "ok 😀" }))).toMatch(
      /^Attached /u,
    );
    expect(calls).toHaveLength(1);
  });

  it("a name with / or \\, an empty name, a 256-character name and report.pdf are refused locally with the contracts sentence", async () => {
    const { calls, begin, tool } = recording();
    begin();
    const cases: Array<[string, FileSendRefusal]> = [
      ["reports/q3.md", "invalid_name"],
      ["..\\q3.md", "invalid_name"],
      ["", "invalid_name"],
      ["   ", "invalid_name"],
      [`${"n".repeat(253)}.md`, "invalid_name"],
      ["report.pdf", "invalid_extension"],
      ["report", "invalid_extension"],
      ["report.", "invalid_extension"],
      ["archive.md.zip", "invalid_extension"],
    ];
    for (const [name, code] of cases) {
      const r = await tool().execute("call_1", { name, content: CONTENT });
      expect(text(r), name.slice(0, 40)).toBe(FILE_SEND_SENTENCES[code]);
      expect(r.details, name.slice(0, 40)).toEqual({ ok: false, code });
    }
    // 255 characters is the most a name may have.
    expect(text(await tool().execute("call_2", { name: `${"n".repeat(252)}.md`, content: "x" }))).toMatch(
      /^Attached /u,
    );
    expect(calls).toHaveLength(1);
  });

  it("a missing or non-string content, a non-string name or an extra key answers the usage sentence", async () => {
    const { calls, begin, tool } = recording();
    begin();
    for (const params of [
      { name: "report.md" },
      { name: "report.md", content: 42 },
      { name: "report.md", content: null },
      { content: CONTENT },
      { name: 7, content: CONTENT },
      { ...FILE, conversationId: DM },
      "report.md",
      null,
    ]) {
      const r = await tool().execute("call_1", params);
      expect(text(r), JSON.stringify(params)).toBe(FILE_SEND_TOOL_SENTENCES.usage);
      expect(r.details).toEqual({ ok: false, code: "bad_params" });
    }
    expect(calls).toEqual([]);
  });

  it("offered only when the turn carries the tool: no turn and a turn without it send nothing", async () => {
    const { calls, begin, tool } = recording();
    expect(text(await tool().execute("call_1", FILE))).toBe(NO_TURN);
    begin(samTurn({ tools: ["ocw_agent_card"] }));
    const r = await tool().execute("call_2", FILE);
    expect(text(r)).toBe(FILE_SEND_SENTENCES.not_offered);
    expect(r.details).toEqual({ ok: false, code: "not_offered" });
    expect(calls).toEqual([]);
  });

  it("every refusal renders exactly its fixed sentence; an unknown code from a newer API reads the API's one-line sentence", async () => {
    for (const code of FileSendRefusal.options) {
      const { begin, tool } = recording(async () => ({ ok: false, code, sentence: "the API's own words" }));
      begin();
      const r = await tool().execute("call_1", FILE);
      expect(text(r), code).toBe(FILE_SEND_SENTENCES[code]);
      expect(r.details).toEqual({ ok: false, code });
    }
    const newer = recording(async () => ({ ok: false, code: "brand_new", sentence: "Not now.\nReally." }));
    newer.begin();
    expect(text(await newer.tool().execute("call_1", FILE))).toBe("Not now. Really.");
  });

  it("a refusal thrown with the API's {ok: false, code, sentence} body renders the same fixed sentence", async () => {
    const { begin, tool } = recording(async () => {
      throw new AgentChannelHttpError(409, "/files/send", "409", "turn_stopped", undefined, undefined, {
        ok: false,
        code: "turn_stopped",
        sentence: "ignored",
      });
    });
    begin();
    expect(text(await tool().execute("call_1", FILE))).toBe(FILE_SEND_SENTENCES.turn_stopped);
  });

  it("a timeout and a network failure are the unreachable sentence; an answer it cannot read is the unreadable sentence; no client is unreachable", async () => {
    const slow = recording(async () => {
      throw new DOMException(`The operation timed out. ${FAKE_ERROR_CANARY}`, "TimeoutError");
    });
    slow.begin();
    const timedOut = await slow.tool().execute("call_1", FILE);
    expect(text(timedOut)).toBe(FILE_SEND_TOOL_SENTENCES.unreachable);
    expect(JSON.stringify(timedOut)).not.toContain(FAKE_ERROR_CANARY);
    expect(slow.logs.join("\n")).toContain("TimeoutError");
    const down = recording(async () => {
      throw new TypeError("fetch failed");
    });
    down.begin();
    expect(text(await down.tool().execute("call_1", FILE))).toBe(FILE_SEND_TOOL_SENTENCES.unreachable);
    const bad = recording(async () =>
      AgentChannelFileSendResponseSchema.parse({ ok: true, attachmentId: ATTACHMENT }),
    );
    bad.begin();
    expect(text(await bad.tool().execute("call_1", FILE))).toBe(FILE_SEND_TOOL_SENTENCES.unreadable);
    const none = setup(() => null);
    none.begin();
    expect(text(await none.tool().execute("call_1", FILE))).toBe(FILE_SEND_TOOL_SENTENCES.unreachable);
  });
});

describe("createFileSendTool (the registered factory)", () => {
  it("builds the same tool the registration registers, for one tool context", () => {
    const guard = createToolGuard({ client: () => null });
    const ctx: FileSendToolContext = { sessionKey: SESSION, agentId: openClawAgentIdFor(BOT) };
    const t = createFileSendTool({ guard, client: () => null }, ctx);
    expect(t.name).toBe(FILE_SEND_TOOL);
    expect(t.description).toBe(setup(() => null).tool().description);
  });
});
