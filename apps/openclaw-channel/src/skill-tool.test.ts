/**
 * `ocw_skill_read` (07.26 D-21, D-22, D-36). The tool runs on a real gate (Nova's turn for Ana) with a recording
 * client; the mirror's parity with the contracts is in plugin-contract.test.ts, the gate entries in tool-guard.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  type AgentChannelSkillRead,
  type AgentChannelSkillReadResponse,
  AgentChannelSkillReadResponse as AgentChannelSkillReadResponseSchema,
  SKILL_READ_TOOL_DESCRIPTION,
  SKILL_SENTENCES,
  SkillRefusalCode,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import {
  createSkillTool,
  registerSkillTool,
  renderSkillRead,
  SKILL_TOOL_NAME,
  SKILL_TOOL_SENTENCES,
  type SkillToolContext,
} from "./skill-tool.js";
import { createToolGuard } from "./tool-guard.js";

const NOVA = "0199a6f0-0000-7000-8000-00000000a026";
const CHAT = "0199a6f0-0000-7000-8000-00000000c026";
const SESSION = `agent:${openClawAgentIdFor(NOVA)}:ocw:direct:${CHAT}`;
const EVENT = "0199a6f0-0000-7000-8000-00000000e026";
const READ = { untrustedOutput: false, sideEffecting: false };
const VERSION = "ab12cd34ef56".padEnd(64, "0");
const SKILL_TEXT = "# Where to find things\n\n- Import: /agent/import\n";
const ANSWER: AgentChannelSkillReadResponse = {
  ok: true,
  name: "about-ocw",
  file: "where-to-find.md",
  version: VERSION,
  text: SKILL_TEXT,
  files: ["SKILL.md", "where-to-find.md"],
};

function turn(over: Partial<TurnContext> = {}): TurnContext {
  return {
    tools: ["ocw_agent_card", SKILL_TOOL_NAME],
    toolFlags: { [SKILL_TOOL_NAME]: READ },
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
  description: string;
  parameters: {
    additionalProperties: boolean;
    required?: string[];
    properties: Record<string, { type?: string; pattern?: string }>;
  };
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
};
type Factory = (ctx: SkillToolContext) => Tool;

const text = (r: ToolResult) => r.content.map((c) => c.text).join("");

function recording(respond?: (body: AgentChannelSkillRead) => Promise<AgentChannelSkillReadResponse>) {
  const calls: AgentChannelSkillRead[] = [];
  const client = {
    skillRead: async (body: AgentChannelSkillRead) => {
      calls.push(structuredClone(body));
      return respond ? respond(body) : ANSWER;
    },
  } as unknown as AgentChannelClient;
  const guard = createToolGuard({ client: () => client });
  const registered: Array<{ factory: Factory; opts: { name: string } }> = [];
  const logs: string[] = [];
  registerSkillTool(
    {
      registerTool: (factory: Factory, opts: { name: string }) => registered.push({ factory, opts }),
    } as never,
    { guard, client: () => client, logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } },
  );
  const tool = () => {
    const r = registered[0];
    if (!r) throw new Error("not registered");
    return r.factory({ sessionKey: SESSION, agentId: openClawAgentIdFor(NOVA) });
  };
  const begin = (t: TurnContext = turn(), tainted = false) =>
    guard.beginTurn(SESSION, { eventId: EVENT, agentId: NOVA, turn: t, conversationId: CHAT, tainted });
  return { calls, tool, begin, logs, guard, registered: registered.map((r) => r.opts) };
}

describe("ocw_skill_read: a thin, closed caller of /skills/read", () => {
  it("registers one tool whose closed schema takes the skill's name and an optional file, pattern-checked", () => {
    const { registered, tool } = recording();
    expect(registered).toEqual([{ name: SKILL_TOOL_NAME }]);
    const t = tool();
    expect(t.name).toBe("ocw_skill_read");
    expect(t.description).toBe(SKILL_READ_TOOL_DESCRIPTION);
    expect(t.parameters.additionalProperties).toBe(false);
    expect(Object.keys(t.parameters.properties)).toEqual(["name", "file"]);
    expect(t.parameters.required).toEqual(["name"]);
    expect(t.parameters.properties.name?.pattern).toBe("^[a-z0-9][a-z0-9-]{0,63}$");
    expect(t.parameters.properties.file?.pattern).toBe("^[A-Za-z0-9][A-Za-z0-9._-]{0,60}\\.md$");
  });

  it("calls /skills/read with the trusted turn id and a closed schema; the text is trusted (no untrusted wrapper)", async () => {
    const { calls, begin, tool, logs, guard } = recording();
    begin();
    const r = await tool().execute("call_1", { name: "about-ocw", file: "where-to-find.md" });
    expect(calls).toEqual([{ eventId: EVENT, name: "about-ocw", file: "where-to-find.md" }]);
    const out = text(r);
    expect(out).toContain("about-ocw");
    expect(out).toContain("ab12cd34ef56");
    expect(out).not.toContain(VERSION);
    expect(out).toContain("SKILL.md, where-to-find.md");
    expect(out).toContain(SKILL_TEXT);
    expect(out).not.toMatch(/untrusted/iu);
    expect(r.details).toEqual({ ok: true, name: "about-ocw", file: "where-to-find.md", version: VERSION });
    // Reading a skill never taints the turn.
    expect(guard.findTurn({ sessionKey: SESSION })?.tainted).toBe(false);
    const all = logs.join("\n");
    expect(all).toContain(EVENT);
    expect(all).not.toContain("Where to find");
    await tool().execute("call_2", { name: "about-ocw" });
    expect(calls[1]).toEqual({ eventId: EVENT, name: "about-ocw" });
  });

  it("extra keys, a bad name and a bad file are refused locally; nothing is sent", async () => {
    const { calls, begin, tool } = recording();
    begin();
    const cases: Array<[unknown, string, string]> = [
      [{ name: "about-ocw", eventId: EVENT }, SKILL_TOOL_SENTENCES.extra_keys, "extra_keys"],
      [{ name: "about-ocw", agentId: NOVA }, SKILL_TOOL_SENTENCES.extra_keys, "extra_keys"],
      [{ name: "about-ocw", path: "/etc/passwd" }, SKILL_TOOL_SENTENCES.extra_keys, "extra_keys"],
      [{ name: "About-OCW" }, SKILL_TOOL_SENTENCES.bad_name, "bad_name"],
      [{ name: "../onboarding" }, SKILL_TOOL_SENTENCES.bad_name, "bad_name"],
      [{ name: "-x" }, SKILL_TOOL_SENTENCES.bad_name, "bad_name"],
      [{}, SKILL_TOOL_SENTENCES.bad_name, "bad_name"],
      [{ name: "about-ocw", file: "../SKILL.md" }, SKILL_TOOL_SENTENCES.bad_file, "bad_file"],
      [{ name: "about-ocw", file: ".hidden.md" }, SKILL_TOOL_SENTENCES.bad_file, "bad_file"],
      [{ name: "about-ocw", file: "notes.txt" }, SKILL_TOOL_SENTENCES.bad_file, "bad_file"],
    ];
    for (const [params, sentence, code] of cases) {
      const r = await tool().execute("call_1", params);
      expect(text(r), JSON.stringify(params)).toBe(sentence);
      expect(r.details).toEqual({ ok: false, code });
    }
    expect(calls).toEqual([]);
  });

  it("no turn and a turn without the tool are refused locally", async () => {
    const { calls, begin, tool } = recording();
    expect(text(await tool().execute("call_1", { name: "about-ocw" }))).toBe(SKILL_TOOL_SENTENCES.no_turn);
    begin(turn({ tools: ["ocw_agent_card"] }));
    expect(text(await tool().execute("call_2", { name: "about-ocw" }))).toBe(
      SKILL_TOOL_SENTENCES.not_in_turn,
    );
    expect(calls).toEqual([]);
  });

  it("every refusal code maps to its fixed sentence, never the API's text; HTTP failures are fixed sentences", async () => {
    for (const code of SkillRefusalCode.options) {
      const { begin, tool } = recording(async () => ({ ok: false, code, sentence: "API TEXT" }));
      begin();
      const r = await tool().execute("call_1", { name: "about-ocw" });
      expect(text(r), code).toBe(SKILL_SENTENCES[code]);
      expect(r.details).toEqual({ ok: false, code });
    }
    const newer = recording(async () => ({ ok: false, code: "brand_new", sentence: "Later.\nOk." }));
    newer.begin();
    expect(text(await newer.tool().execute("call_1", { name: "about-ocw" }))).toBe("Later. Ok.");
    const ended = recording(async () => {
      throw new AgentChannelHttpError(404, "/skills/read", "404", "unknown_turn");
    });
    ended.begin();
    expect(text(await ended.tool().execute("call_1", { name: "about-ocw" }))).toBe(
      SKILL_TOOL_SENTENCES.unknown_turn,
    );
    const down = recording(async () => {
      throw new TypeError("fetch failed");
    });
    down.begin();
    expect(text(await down.tool().execute("call_1", { name: "about-ocw" }))).toBe(
      SKILL_TOOL_SENTENCES.unreachable,
    );
    const bad = recording(async () =>
      AgentChannelSkillReadResponseSchema.parse({ ok: true, name: "about-ocw" }),
    );
    bad.begin();
    expect(text(await bad.tool().execute("call_1", { name: "about-ocw" }))).toBe(
      SKILL_TOOL_SENTENCES.unreadable,
    );
  });

  it("renderSkillRead names the skill, the short version and the files before the text", () => {
    expect(text(renderSkillRead(ANSWER))).toBe(
      `Skill about-ocw, file where-to-find.md (version ab12cd34ef56). Files: SKILL.md, where-to-find.md.\n\n${SKILL_TEXT}`,
    );
  });
});

describe("createSkillTool (the registered factory)", () => {
  it("builds the same tool the registration registers", () => {
    const guard = createToolGuard({ client: () => null });
    const t = createSkillTool(
      { guard, client: () => null },
      { sessionKey: SESSION, agentId: openClawAgentIdFor(NOVA) },
    );
    expect(t.name).toBe(SKILL_TOOL_NAME);
  });
});
