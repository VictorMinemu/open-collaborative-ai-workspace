/**
 * `ocw_skill_draft` (07.27 D-11, D-38). The tool runs on a real gate (Nova's turn for Ana) with a recording client; the
 * mirror's parity with the contracts is in plugin-contract.test.ts, the gate entries in skill-taint.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  type AgentChannelSkillChange,
  type AgentChannelSkillDraft,
  type AgentChannelSkillDraftResponse,
  AgentChannelSkillDraftResponse as AgentChannelSkillDraftResponseSchema,
  SKILL_SENTENCES,
  SkillRefusalCode,
  STORE_SKILL_LIMITS,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import {
  createSkillDraftTool,
  registerSkillDraftTool,
  SKILL_DRAFT_TOOL_DESCRIPTION,
  SKILL_DRAFT_TOOL_NAME,
  SKILL_DRAFT_TOOL_SENTENCES,
  type SkillDraftToolContext,
  skillDraftOf,
  skillDraftPostedSentence,
} from "./skill-draft-tool.js";
import { createToolGuard } from "./tool-guard.js";

const NOVA = "0199a6f0-0000-7000-8000-00000000a027";
const CHAT = "0199a6f0-0000-7000-8000-00000000c027";
const SESSION = `agent:${openClawAgentIdFor(NOVA)}:ocw:direct:${CHAT}`;
const EVENT = "0199a6f0-0000-7000-8000-00000000e027";
const EVENT_2 = "0199a6f0-0000-7000-8000-00000000e028";
const DRAFT_ID = "0199a6f0-0000-7000-8000-00000000d027";
const MESSAGE_ID = "0199a6f0-0000-7000-8000-00000000b027";
const SKILL_ID = "0199a6f0-0000-7000-8000-00000000f027";
const DRAFT = {
  name: "supplier-emails",
  description: "Write supplier emails in our tone.",
  body: "# Supplier emails\n\nKeep it short and friendly.\n",
};
const PENDING: AgentChannelSkillDraftResponse = {
  ok: true,
  draftId: DRAFT_ID,
  messageId: MESSAGE_ID,
  state: "pending",
};

function turn(over: Partial<TurnContext> = {}): TurnContext {
  return {
    tools: ["ocw_agent_card", SKILL_DRAFT_TOOL_NAME],
    toolFlags: { [SKILL_DRAFT_TOOL_NAME]: { untrustedOutput: false, sideEffecting: true } },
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
    additionalProperties: boolean;
    required?: string[];
    properties: Record<string, { type?: string; maxItems?: number }>;
  };
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
};
type Factory = (ctx: SkillDraftToolContext) => Tool;

const text = (r: ToolResult) => r.content.map((c) => c.text).join("");

type Body = AgentChannelSkillDraft | AgentChannelSkillChange;
function recording(respond?: (body: Body) => Promise<AgentChannelSkillDraftResponse>) {
  const calls: Body[] = [];
  const client = {
    skillDraft: async (body: Body) => {
      calls.push(structuredClone(body));
      return respond ? respond(body) : PENDING;
    },
  } as unknown as AgentChannelClient;
  const guard = createToolGuard({ client: () => client });
  const registered: Array<{ factory: Factory; opts: { name: string } }> = [];
  const logs: string[] = [];
  registerSkillDraftTool(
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
  const begin = (t: TurnContext = turn(), eventId = EVENT, requesterName: string | null = "Ana") =>
    guard.beginTurn(SESSION, {
      eventId,
      agentId: NOVA,
      turn: t,
      conversationId: CHAT,
      ...(requesterName ? { requesterName } : {}),
    });
  return { calls, tool, begin, logs, guard, registered: registered.map((r) => r.opts) };
}

describe("ocw_skill_draft: a thin, closed caller of /skills/draft (07.27 D-11)", () => {
  it("registers one tool whose closed schema takes the draft's fields", () => {
    const { registered, tool } = recording();
    expect(registered).toEqual([{ name: SKILL_DRAFT_TOOL_NAME }]);
    const t = tool();
    expect(t.name).toBe("ocw_skill_draft");
    expect(t.description).toBe(SKILL_DRAFT_TOOL_DESCRIPTION);
    expect(t.parameters.additionalProperties).toBe(false);
    expect(Object.keys(t.parameters.properties)).toEqual([
      "skillId",
      "name",
      "title",
      "description",
      "body",
      "files",
      "changes",
      "undo",
      "changelog",
    ]);
    expect(t.parameters.required).toEqual(["name"]);
    expect(t.parameters.properties.files?.maxItems).toBe(STORE_SKILL_LIMITS.draftFiles);
  });

  it("ocw_skill_draft posts to /skills/draft with the turn's eventId and returns the fixed sentence on a refusal", async () => {
    const { calls, begin, tool, logs } = recording();
    begin();
    const r = await tool().execute("call_1", DRAFT);
    expect(calls).toEqual([{ eventId: EVENT, ...DRAFT }]);
    expect(text(r)).toBe(skillDraftPostedSentence("Ana"));
    expect(text(r)).toBe("Draft posted as a card for Ana. Nothing is saved until they save it.");
    expect(r.details).toEqual({ ok: true, draftId: DRAFT_ID, messageId: MESSAGE_ID, state: "pending" });
    const all = logs.join("\n");
    expect(all).toContain(EVENT);
    expect(all).not.toContain("Supplier");
    expect(all).not.toContain("supplier-emails");

    // A blocked draft is still a posted card: its own fixed sentence.
    const blocked = recording(async () => ({ ...PENDING, state: "blocked" }));
    blocked.begin();
    const b = await blocked.tool().execute("call_1", DRAFT);
    expect(text(b)).toBe("Draft posted, but it can't be saved as it is: the card shows why.");
    expect(text(b)).toBe(SKILL_DRAFT_TOOL_SENTENCES.blocked);
    expect(b.details).toMatchObject({ ok: true, state: "blocked" });

    // Every optional field passes through as the model gave it.
    const full = recording();
    full.begin();
    const files = [{ path: "references/tone.md", text: "Warm, short." }];
    await full.tool().execute("call_1", {
      ...DRAFT,
      skillId: SKILL_ID,
      title: "Supplier emails",
      files,
      changelog: "First draft",
    });
    expect(full.calls).toEqual([
      {
        eventId: EVENT,
        ...DRAFT,
        skillId: SKILL_ID,
        title: "Supplier emails",
        files,
        changelog: "First draft",
      },
    ]);

    // Without a name for the asker the sentence stays neutral.
    const anon = recording();
    anon.begin(turn(), EVENT, null);
    expect(text(await anon.tool().execute("call_1", DRAFT))).toBe(
      "Draft posted as a card for the person you work for. Nothing is saved until they save it.",
    );
  });

  it("every refusal code reads as its fixed sentence, never the API's text; HTTP failures are fixed sentences", async () => {
    expect(SkillRefusalCode.options).toHaveLength(14);
    for (const code of SkillRefusalCode.options) {
      const { begin, tool } = recording(async () => ({ ok: false, code, sentence: "API TEXT" }));
      begin();
      const r = await tool().execute("call_1", DRAFT);
      expect(text(r), code).toBe(SKILL_SENTENCES[code]);
      expect(r.details).toEqual({ ok: false, code });
    }
    const newer = recording(async () => ({ ok: false, code: "brand_new", sentence: "Later.\nOk." }));
    newer.begin();
    expect(text(await newer.tool().execute("call_1", DRAFT))).toBe("Later. Ok.");
    const ended = recording(async () => {
      throw new AgentChannelHttpError(404, "/skills/draft", "404", "unknown_turn");
    });
    ended.begin();
    expect(text(await ended.tool().execute("call_1", DRAFT))).toBe(SKILL_DRAFT_TOOL_SENTENCES.unknown_turn);
    const refusedBody = recording(async () => {
      throw new AgentChannelHttpError(
        429,
        "/skills/draft",
        "429",
        "skill_draft_daily_limit",
        undefined,
        undefined,
        {
          ok: false,
          code: "skill_draft_daily_limit",
          sentence: "API TEXT",
        },
      );
    });
    refusedBody.begin();
    expect(text(await refusedBody.tool().execute("call_1", DRAFT))).toBe(
      SKILL_SENTENCES.skill_draft_daily_limit,
    );
    const down = recording(async () => {
      throw new TypeError("fetch failed");
    });
    down.begin();
    expect(text(await down.tool().execute("call_1", DRAFT))).toBe(SKILL_DRAFT_TOOL_SENTENCES.unreachable);
    const bad = recording(async () => AgentChannelSkillDraftResponseSchema.parse({ ok: true }));
    bad.begin();
    expect(text(await bad.tool().execute("call_1", DRAFT))).toBe(SKILL_DRAFT_TOOL_SENTENCES.unreadable);
  });

  it("a second call in a turn is refused locally; a new turn may draft again", async () => {
    const { calls, begin, tool } = recording();
    begin();
    expect((await tool().execute("call_1", DRAFT)).details.ok).toBe(true);
    const second = await tool().execute("call_2", { ...DRAFT, name: "other-skill" });
    expect(text(second)).toBe(SKILL_DRAFT_TOOL_SENTENCES.one_per_turn);
    expect(second.details).toEqual({ ok: false, code: "one_per_turn" });
    expect(calls).toHaveLength(1);
    begin(turn(), EVENT_2);
    expect((await tool().execute("call_3", DRAFT)).details.ok).toBe(true);
    expect(calls.map((c) => c.eventId)).toEqual([EVENT, EVENT_2]);
  });

  it("two concurrent calls of one turn send one request; the same call shares the first one's answer (OCW-008)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { calls, begin, tool } = recording(async () => {
      await gate;
      return PENDING;
    });
    begin();
    const first = tool().execute("call_1", DRAFT);
    const other = await tool().execute("call_2", { ...DRAFT, name: "other-skill" });
    expect(other.details).toEqual({ ok: false, code: "one_per_turn" });
    const repeated = tool().execute("call_3", DRAFT);
    release();
    expect((await first).details.ok).toBe(true);
    expect(await repeated).toEqual(await first);
    expect(calls).toHaveLength(1);
  });

  it("the same call again after its card was posted answers the posted card, not 'already drafted' (OCW-008)", async () => {
    const { calls, begin, tool } = recording();
    begin();
    const first = await tool().execute("call_1", DRAFT);
    expect(first.details.ok).toBe(true);
    expect(await tool().execute("call_2", DRAFT)).toEqual(first);
    expect(calls).toHaveLength(1);
  });

  it("an answer that never came frees the turn: the same call is sent again (the API answers the staged draft)", async () => {
    const answers: Array<() => Promise<AgentChannelSkillDraftResponse>> = [
      async () => {
        throw new TypeError("fetch failed");
      },
      async () => PENDING,
    ];
    const lost = recording(async () => (answers.shift() ?? (async () => PENDING))());
    lost.begin();
    expect(text(await lost.tool().execute("call_1", DRAFT))).toBe(SKILL_DRAFT_TOOL_SENTENCES.unreachable);
    expect((await lost.tool().execute("call_2", DRAFT)).details.ok).toBe(true);
    expect(lost.calls).toHaveLength(2);
  });

  it("skill_draft_unavailable keeps the turn's draft taken", async () => {
    const off = recording(async () => ({ ok: false, code: "skill_draft_unavailable", sentence: "x" }));
    off.begin();
    expect(text(await off.tool().execute("call_1", DRAFT))).toBe(SKILL_SENTENCES.skill_draft_unavailable);
    expect(text(await off.tool().execute("call_2", { ...DRAFT, name: "other-skill" }))).toBe(
      SKILL_DRAFT_TOOL_SENTENCES.one_per_turn,
    );
    expect(off.calls).toHaveLength(1);
  });

  it("a refusal the model can fix frees the turn's draft; the API's own limits keep it taken", async () => {
    const answers: AgentChannelSkillDraftResponse[] = [
      { ok: false, code: "skill_name_reserved", sentence: "x" },
      PENDING,
    ];
    const fixable = recording(async () => answers.shift() ?? PENDING);
    fixable.begin();
    expect(text(await fixable.tool().execute("call_1", { ...DRAFT, name: "about-ocw" }))).toBe(
      SKILL_SENTENCES.skill_name_reserved,
    );
    expect((await fixable.tool().execute("call_2", DRAFT)).details.ok).toBe(true);
    expect(fixable.calls).toHaveLength(2);

    const limited = recording(async () => ({ ok: false, code: "skill_draft_turn_limit", sentence: "x" }));
    limited.begin();
    await limited.tool().execute("call_1", DRAFT);
    expect(text(await limited.tool().execute("call_2", DRAFT))).toBe(SKILL_DRAFT_TOOL_SENTENCES.one_per_turn);
    expect(limited.calls).toHaveLength(1);
  });

  it("no turn and a turn without the tool are refused locally", async () => {
    const { calls, begin, tool } = recording();
    expect(text(await tool().execute("call_1", DRAFT))).toBe(SKILL_DRAFT_TOOL_SENTENCES.no_turn);
    begin(turn({ tools: ["ocw_agent_card"] }));
    expect(text(await tool().execute("call_2", DRAFT))).toBe(SKILL_DRAFT_TOOL_SENTENCES.not_in_turn);
    expect(calls).toEqual([]);
  });

  it("extra keys (the model's own eventId included) and an invalid draft are refused locally; nothing is sent", async () => {
    const { calls, begin, tool } = recording();
    begin();
    const tooMany = Array.from({ length: STORE_SKILL_LIMITS.draftFiles + 1 }, (_, i) => ({
      path: `references/f${i}.md`,
      text: "x",
    }));
    const cases: Array<[unknown, string, string]> = [
      [{ ...DRAFT, eventId: EVENT }, SKILL_DRAFT_TOOL_SENTENCES.extra_keys, "extra_keys"],
      [{ ...DRAFT, agentId: NOVA }, SKILL_DRAFT_TOOL_SENTENCES.extra_keys, "extra_keys"],
      [{ ...DRAFT, ownerId: NOVA }, SKILL_DRAFT_TOOL_SENTENCES.extra_keys, "extra_keys"],
      [{ ...DRAFT, files: tooMany }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      [{ ...DRAFT, name: "Supplier Emails" }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      [{ ...DRAFT, name: "supplier-" }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      [{ ...DRAFT, description: "" }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      [
        { name: DRAFT.name, description: DRAFT.description },
        SKILL_DRAFT_TOOL_SENTENCES.bad_draft,
        "bad_draft",
      ],
      [
        { ...DRAFT, files: [{ path: "../escape.md", text: "x" }] },
        SKILL_DRAFT_TOOL_SENTENCES.bad_draft,
        "bad_draft",
      ],
      [
        { ...DRAFT, files: [{ path: "SKILL.md", text: "x" }] },
        SKILL_DRAFT_TOOL_SENTENCES.bad_draft,
        "bad_draft",
      ],
      [{ ...DRAFT, skillId: "" }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      [{ ...DRAFT, changelog: "x" }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      [
        { ...DRAFT, body: "x".repeat(STORE_SKILL_LIMITS.draftFileBytes + 1) },
        SKILL_DRAFT_TOOL_SENTENCES.bad_draft,
        "bad_draft",
      ],
      [{ name: DRAFT.name, changes: [] }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      [{ name: DRAFT.name, undo: false }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      [{ ...DRAFT, changes: [{ text: "x" }] }, SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
      ["not an object", SKILL_DRAFT_TOOL_SENTENCES.bad_draft, "bad_draft"],
    ];
    for (const [params, sentence, code] of cases) {
      const r = await tool().execute("call_1", params);
      expect(text(r), JSON.stringify(params).slice(0, 120)).toBe(sentence);
      expect(r.details).toEqual({ ok: false, code });
    }
    expect(calls).toEqual([]);
    // A local refusal never takes the turn's one draft.
    expect((await tool().execute("call_2", DRAFT)).details.ok).toBe(true);
  });

  it("changes or undoes a skill by its name, and says when it became the person's own copy (ADR-0160)", async () => {
    const change = {
      name: "supplier-emails",
      changes: [{ find: "short", text: "long" }, { text: "Sign as Ana." }],
    };
    const { calls, begin, tool } = recording(async () => ({ ...PENDING, copy: true }) as never);
    begin();
    const r = await tool().execute("call_1", change);
    expect(calls).toEqual([{ eventId: EVENT, ...change }]);
    expect(text(r)).toContain(SKILL_DRAFT_TOOL_SENTENCES.copy);
    expect(r.details).toMatchObject({ ok: true, note: SKILL_DRAFT_TOOL_SENTENCES.copy });
    begin(turn(), EVENT_2);
    await tool().execute("call_2", { name: "supplier-emails", undo: true });
    expect(calls[1]).toEqual({ eventId: EVENT_2, name: "supplier-emails", undo: true });
  });

  it("skillDraftOf adds the trusted turn's eventId, never the model's", () => {
    expect(skillDraftOf({ eventId: EVENT }, DRAFT)).toEqual({ body: { eventId: EVENT, ...DRAFT } });
    expect(skillDraftOf({ eventId: EVENT }, { ...DRAFT, eventId: EVENT_2 })).toEqual({
      error: SKILL_DRAFT_TOOL_SENTENCES.extra_keys,
      code: "extra_keys",
    });
  });

  it("createSkillDraftTool builds the same tool the registration registers", () => {
    const guard = createToolGuard({ client: () => null });
    const t = createSkillDraftTool(
      { guard, client: () => null },
      { sessionKey: SESSION, agentId: openClawAgentIdFor(NOVA) },
    );
    expect(t.name).toBe(SKILL_DRAFT_TOOL_NAME);
  });
});
