/**
 * `ocw_profile_propose` (07.26 D-06, D-07, D-36). The tool runs on a real gate (Nova's turn for Ana) with a recording
 * client; the mirror's parity with the contracts is in plugin-contract.test.ts, the gate entries in tool-guard.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  type AgentChannelProfilePropose,
  type AgentChannelProfileProposeResponse,
  AgentChannelProfileProposeResponse as AgentChannelProfileProposeResponseSchema,
  MEMORY_LIMITS,
  PROFILE_PROPOSE_TOOL_DESCRIPTION,
  PROFILE_SECTION_MAX,
  PROFILE_SECTIONS,
  PROFILE_SENTENCES,
  ProfileRefusalCode,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import {
  createProfileTool,
  PROFILE_TOOL_NAME,
  PROFILE_TOOL_SENTENCES,
  type ProfileToolContext,
  registerProfileTool,
} from "./profile-tool.js";
import { createToolGuard } from "./tool-guard.js";

/** Nova, Ana's personal agent, in Ana's agent chat. */
const NOVA = "0199a6f0-0000-7000-8000-00000000a026";
const CHAT = "0199a6f0-0000-7000-8000-00000000c026";
const SESSION = `agent:${openClawAgentIdFor(NOVA)}:ocw:direct:${CHAT}`;
const EVENT = "0199a6f0-0000-7000-8000-00000000e026";
const MESSAGE = "0199a6f0-0000-7000-8000-00000000f026";
const APPROVAL = "0199a6f0-0000-7000-8000-00000000a7a1";
const SIDE = { untrustedOutput: false, sideEffecting: true };

const SECTIONS = {
  whoYouAre: "Ana, sales lead in Madrid.",
  whatYouDo: "Runs the Iberia pipeline and weekly forecasts.",
  toolsYouUse: "Holded, HubSpot and Google Sheets.",
  howToTalkToYou: "Spanish, short, no emojis.",
  onMyOwn: "Draft replies and summaries.",
  alwaysAskFirst: "Anything sent to a client.",
  goals: "Close Q1 at 120% of target.",
};
const PROPOSAL = { agentName: "Nova", sections: SECTIONS };

function ownerTurn(over: Partial<TurnContext> = {}): TurnContext {
  return {
    tools: ["ocw_agent_card", PROFILE_TOOL_NAME],
    toolFlags: { ocw_agent_card: SIDE, [PROFILE_TOOL_NAME]: SIDE },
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
    properties: Record<
      string,
      {
        type?: string;
        minLength?: number;
        maxLength?: number;
        additionalProperties?: boolean;
        minProperties?: number;
        properties?: Record<string, { type?: string; minLength?: number; maxLength?: number }>;
      }
    >;
  };
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
};
type Factory = (ctx: ProfileToolContext) => Tool;

const text = (r: ToolResult) => r.content.map((c) => c.text).join("");

/** A client that records the bodies and answers `respond` (default: a posted card). */
function recording(
  respond?: (body: AgentChannelProfilePropose) => Promise<AgentChannelProfileProposeResponse>,
  noClient = false,
) {
  const calls: AgentChannelProfilePropose[] = [];
  const client = {
    profilePropose: async (body: AgentChannelProfilePropose) => {
      calls.push(structuredClone(body));
      if (respond) return respond(body);
      return {
        ok: true,
        messageId: MESSAGE,
        approvalId: APPROVAL,
      } satisfies AgentChannelProfileProposeResponse;
    },
  } as unknown as AgentChannelClient;
  const guard = createToolGuard({ client: () => client });
  const registered: Array<{ factory: Factory; opts: { name: string } }> = [];
  const logs: string[] = [];
  registerProfileTool(
    {
      registerTool: (factory: Factory, opts: { name: string }) => registered.push({ factory, opts }),
    } as never,
    {
      guard,
      client: () => (noClient ? null : client),
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    },
  );
  const tool = () => {
    const r = registered[0];
    if (!r) throw new Error("not registered");
    return r.factory({ sessionKey: SESSION, agentId: openClawAgentIdFor(NOVA) });
  };
  const begin = (t: TurnContext = ownerTurn(), tainted = false) =>
    guard.beginTurn(SESSION, { eventId: EVENT, agentId: NOVA, turn: t, conversationId: CHAT, tainted });
  return { calls, tool, begin, logs, registered: registered.map((r) => r.opts) };
}

describe("ocw_profile_propose: a thin, closed caller of /profile/propose", () => {
  it("registers one tool whose closed schema takes an optional name and the ten sections in order", () => {
    const { registered, tool } = recording();
    expect(registered).toEqual([{ name: PROFILE_TOOL_NAME }]);
    const t = tool();
    expect(t.name).toBe("ocw_profile_propose");
    expect(t.description).toBe(PROFILE_PROPOSE_TOOL_DESCRIPTION);
    expect(t.parameters.additionalProperties).toBe(false);
    expect(Object.keys(t.parameters.properties)).toEqual(["agentName", "sections"]);
    expect(t.parameters.required).toEqual(["sections"]);
    expect(t.parameters.properties.agentName?.maxLength).toBe(40);
    const sections = t.parameters.properties.sections;
    expect(sections?.additionalProperties).toBe(false);
    expect(sections?.minProperties).toBe(1);
    const keys = Object.keys(sections?.properties ?? {});
    expect(keys).toEqual(PROFILE_SECTIONS.map((s) => s.key));
    // Phase 33 D-03: ten sections, people third and whenToReachYou last.
    expect(keys).toHaveLength(10);
    expect(keys[2]).toBe("people");
    expect(keys.at(-1)).toBe("whenToReachYou");
    for (const s of Object.values(sections?.properties ?? {})) expect(s.maxLength).toBe(PROFILE_SECTION_MAX);
  });

  it("calls /profile/propose with the trusted turn id and a closed schema; the model reads a fixed sentence", async () => {
    const { calls, begin, tool, logs } = recording();
    begin();
    const r = await tool().execute("call_1", PROPOSAL);
    expect(calls).toEqual([{ eventId: EVENT, agentName: "Nova", sections: SECTIONS }]);
    expect(Object.keys(calls[0] ?? {}).sort()).toEqual(["agentName", "eventId", "sections"]);
    expect(text(r)).toBe(
      "Posted your profile for your owner to review. Nothing is saved until they save it.",
    );
    expect(text(r)).toBe(PROFILE_TOOL_SENTENCES.proposed);
    expect(r.details).toEqual({ ok: true, messageId: MESSAGE, approvalId: APPROVAL });
    // Logs carry ids and codes only, never a section's text or the name.
    const all = logs.join("\n");
    expect(all).toContain(EVENT);
    for (const value of [...Object.values(SECTIONS), "Nova"]) expect(all).not.toContain(value);
  });

  it("sends trimmed sections and no agentName when the model gives none", async () => {
    const { calls, begin, tool } = recording();
    begin();
    await tool().execute("call_1", { sections: { whoYouAre: "  Ana.  " } });
    expect(calls).toEqual([{ eventId: EVENT, sections: { whoYouAre: "Ana." } }]);
  });

  it("a model-sent eventId, agentId, userId or any unknown key is refused locally with extra_keys; nothing is sent", async () => {
    const { calls, begin, tool } = recording();
    begin();
    for (const extra of [
      { eventId: EVENT },
      { agentId: NOVA },
      { userId: NOVA },
      { owner: "Ana" },
      { content: "# Profile" },
    ]) {
      const r = await tool().execute("call_1", { ...PROPOSAL, ...extra });
      expect(text(r), JSON.stringify(extra)).toBe(PROFILE_TOOL_SENTENCES.extra_keys);
      expect(r.details).toEqual({ ok: false, code: "extra_keys" });
    }
    expect(calls).toEqual([]);
  });

  it("WR-08: a section with a level-two heading line is refused with its own plain sentence; nothing is sent", async () => {
    const { calls, begin, tool } = recording();
    begin();
    for (const howYouWrite of [
      "## Work mail\nShort and direct.",
      "Team chat: emoji.\n  ## Clients\nFormal.",
    ]) {
      const r = await tool().execute("call_1", { sections: { whoYouAre: "Ana.", howYouWrite } });
      expect(text(r)).toBe(PROFILE_TOOL_SENTENCES.heading_line);
      expect(r.details).toEqual({ ok: false, code: "heading_line" });
    }
    expect(PROFILE_TOOL_SENTENCES.heading_line).toBe(
      'Section text can\'t contain a line starting with "## ". Use plain lines, or "###" for a sub-heading, and propose again.',
    );
    expect(calls).toEqual([]);
    const sections = tool().parameters.properties.sections as { description?: string } | undefined;
    expect(String(sections?.description)).toContain('No line may start with "## "');
    // The rest of WR-08: the tool description says it, and the API's refusal (version skew) reads the same sentence.
    expect(tool().description).toContain(
      'No line of a section may start with "## "; use plain lines or "###".',
    );
    expect(PROFILE_SENTENCES.profile_heading_line).toBe(PROFILE_TOOL_SENTENCES.heading_line);
  });

  it("IN-02: a section with a control character is refused with its own plain sentence; nothing is sent", async () => {
    const { calls, begin, tool } = recording();
    begin();
    for (const goals of ["Close Q1.\u001b[2J", "Close\u0000 Q1.", "Close\u007f Q1."]) {
      const r = await tool().execute("call_1", { sections: { whoYouAre: "Ana.", goals } });
      expect(text(r), JSON.stringify(goals)).toBe(PROFILE_TOOL_SENTENCES.control_character);
      expect(r.details).toEqual({ ok: false, code: "control_character" });
    }
    expect(PROFILE_TOOL_SENTENCES.control_character).toBe(
      "Section text can't contain control characters (such as escape or null). Use plain text and propose again.",
    );
    // A heading line and a control character together are not one fixable thing: the general sentence.
    const both = await tool().execute("call_1", { sections: { whoYouAre: "## Ana", goals: "Q1\u0000" } });
    expect(both.details).toEqual({ ok: false, code: "bad_sections" });
    expect(calls).toEqual([]);
  });

  it("bad sections and a bad name are refused locally (bad_sections, bad_name); nothing is sent", async () => {
    const { calls, begin, tool } = recording();
    begin();
    const sectionCases: unknown[] = [
      { sections: { whoYouAre: "x".repeat(PROFILE_SECTION_MAX + 1) } },
      { sections: {} },
      { sections: { whoYouAre: "   " } },
      { sections: { salary: "40k" } },
      { sections: { whoYouAre: 42 } },
      { sections: "Ana, sales lead" },
      // Ten sections of 1,500 characters are over the 6 KiB file.
      { sections: Object.fromEntries(PROFILE_SECTIONS.map((s) => [s.key, "y".repeat(PROFILE_SECTION_MAX)])) },
      {},
      "Ana, sales lead",
    ];
    for (const params of sectionCases) {
      const r = await tool().execute("call_1", params);
      expect(text(r), JSON.stringify(params).slice(0, 80)).toBe(PROFILE_TOOL_SENTENCES.bad_sections);
      expect(r.details).toEqual({ ok: false, code: "bad_sections" });
    }
    // The refusal states the file bound the contract sets (6 KB since Phase 33, D-03).
    expect(PROFILE_TOOL_SENTENCES.bad_sections).toContain(`${MEMORY_LIMITS.profileBytes / 1024} KB in all`);
    expect(PROFILE_TOOL_SENTENCES.bad_sections).toContain("6 KB in all");
    for (const agentName of ["", "   ", "n".repeat(41), 7]) {
      const r = await tool().execute("call_1", { ...PROPOSAL, agentName });
      expect(text(r), String(agentName)).toBe(PROFILE_TOOL_SENTENCES.bad_name);
      expect(r.details).toEqual({ ok: false, code: "bad_name" });
    }
    expect(calls).toEqual([]);
  });

  it("no turn, a turn without the tool and no client are refused locally", async () => {
    const { calls, begin, tool } = recording();
    expect(text(await tool().execute("call_1", PROPOSAL))).toBe(PROFILE_TOOL_SENTENCES.no_turn);
    begin(ownerTurn({ tools: ["ocw_agent_card"] }));
    const off = await tool().execute("call_2", PROPOSAL);
    expect(text(off)).toBe(PROFILE_TOOL_SENTENCES.not_in_turn);
    expect(off.details).toEqual({ ok: false, code: "not_in_turn" });
    expect(calls).toEqual([]);
    const none = recording(undefined, true);
    none.begin();
    expect(text(await none.tool().execute("call_1", PROPOSAL))).toBe(PROFILE_TOOL_SENTENCES.unreachable);
  });

  it("a tainted turn still reaches the route (the person decides and sees every word, D-06)", async () => {
    const { calls, begin, tool } = recording();
    begin(ownerTurn(), true);
    expect(text(await tool().execute("call_1", PROPOSAL))).toBe(PROFILE_TOOL_SENTENCES.proposed);
    expect(calls).toHaveLength(1);
  });

  it("every refusal code maps to its fixed sentence, never the API's text; an unknown code reads the API's bounded sentence", async () => {
    for (const code of ProfileRefusalCode.options) {
      const { begin, tool, logs } = recording(async () => ({ ok: false, code, sentence: "API TEXT" }));
      begin();
      const r = await tool().execute("call_1", PROPOSAL);
      expect(text(r), code).toBe(PROFILE_SENTENCES[code]);
      expect(text(r)).not.toContain("API TEXT");
      expect(r.details).toEqual({ ok: false, code });
      expect(logs.join("\n")).toContain(code);
    }
    const newer = recording(async () => ({
      ok: false,
      code: "brand_new",
      sentence: "Not now.\nReally <b>.",
    }));
    newer.begin();
    expect(text(await newer.tool().execute("call_1", PROPOSAL))).toBe("Not now. Really b.");
  });

  it("a refusal body on an HTTP error renders the same fixed sentence; 404 unknown_turn is the ended-turn sentence", async () => {
    const coded = recording(async () => {
      throw new AgentChannelHttpError(
        403,
        "/profile/propose",
        "403",
        "profile_not_allowed",
        undefined,
        undefined,
        {
          ok: false,
          code: "profile_not_allowed",
          sentence: "ignored",
        },
      );
    });
    coded.begin();
    expect(text(await coded.tool().execute("call_1", PROPOSAL))).toBe(PROFILE_SENTENCES.profile_not_allowed);
    const ended = recording(async () => {
      throw new AgentChannelHttpError(404, "/profile/propose", "404", "unknown_turn");
    });
    ended.begin();
    const gone = await ended.tool().execute("call_1", PROPOSAL);
    expect(text(gone)).toBe(PROFILE_TOOL_SENTENCES.unknown_turn);
    expect(gone.details).toEqual({ ok: false, code: "unknown_turn" });
    const down = recording(async () => {
      throw new AgentChannelHttpError(503, "/profile/propose", "503");
    });
    down.begin();
    expect(text(await down.tool().execute("call_1", PROPOSAL))).toBe(PROFILE_TOOL_SENTENCES.unreachable);
  });

  it("a network error is unreachable; an answer it cannot read is unreadable", async () => {
    const down = recording(async () => {
      throw new TypeError("fetch failed");
    });
    down.begin();
    expect(text(await down.tool().execute("call_1", PROPOSAL))).toBe(PROFILE_TOOL_SENTENCES.unreachable);
    const bad = recording(async () =>
      AgentChannelProfileProposeResponseSchema.parse({ ok: true, messageId: MESSAGE }),
    );
    bad.begin();
    expect(text(await bad.tool().execute("call_1", PROPOSAL))).toBe(PROFILE_TOOL_SENTENCES.unreadable);
  });
});

describe("createProfileTool (the registered factory)", () => {
  it("builds the same tool the registration registers, for one tool context", () => {
    const guard = createToolGuard({ client: () => null });
    const t = createProfileTool(
      { guard, client: () => null },
      { sessionKey: SESSION, agentId: openClawAgentIdFor(NOVA) },
    );
    expect(t.name).toBe(PROFILE_TOOL_NAME);
    expect(t.description).toBe(PROFILE_PROPOSE_TOOL_DESCRIPTION);
  });
});
