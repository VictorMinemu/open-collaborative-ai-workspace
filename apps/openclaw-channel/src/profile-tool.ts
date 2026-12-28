import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelProfilePropose,
  type AgentChannelProfileProposeResponse,
  MEMORY_LIMITS,
  PROFILE_AGENT_NAME_MAX,
  PROFILE_PROPOSE_TOOL_DESCRIPTION,
  PROFILE_SECTION_MAX,
  PROFILE_SECTIONS,
  PROFILE_SENTENCES,
  type ProfileRefusalCode,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { PROFILE_TOOL_NAME } from "./turn-scoped-tools.js";

/**
 * `ocw_profile_propose` (07.26 D-06, D-07, D-09, D-36): a personal agent proposes its owner's profile (the ten fixed
 * sections and, optionally, a name for itself) as a platform `profile` card the owner saves, edits or declines. Like
 * `ocw_notice` (notice-tool.ts) it is a thin, credential-free caller of the Agent Channel API that never decides
 * (principle 9):
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool (the API offers it only on a personal agent's turns run for its owner),
 *   - it posts (`POST /agent-channel/v1/profile/propose`) only the turn's event and the model's `agentName` and
 *     `sections`. The bot never names the owner, an agent, a file or a version: the API takes the owner and the agent
 *     from the stored turn. The schema is closed: any other key, an empty or too long section, or a profile over 6 KiB
 *     is refused here and nothing is sent,
 *   - the route decides everything else: the personal agent, the owner turn, 5 a day, the size and the secret check,
 *     the `memory.profile` approval (one-use, hash-bound, never auto-approved), taint (D-06: allowed after outside
 *     content, the card then says so; tool-guard.ts `ROUTE_DECIDES_TAINT`) and the ids-only audit,
 *   - the model reads a fixed sentence: posted for review (nothing is saved until the owner saves it), or the refusal's
 *     fixed sentence; never an error body. Logs carry ids and codes only: never a section or the name.
 */

export { PROFILE_TOOL_NAME };

export type ProfileToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type ProfileToolDeps = { guard: ToolGuard; client: () => AgentChannelClient | null; logger?: Logger };

export type ProfileToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; messageId?: string; approvalId?: string };
};

const answer = (text: string, details: ProfileToolResult["details"]): ProfileToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

const SECTION_KEYS = PROFILE_SECTIONS.map((s) => s.key);

/** The fixed sentences of the outcomes the plugin decides itself, and of the posted card. */
export const PROFILE_TOOL_SENTENCES = {
  /** Never names the owner: the card goes to the turn's owner, whoever the model thinks that is. */
  proposed: "Posted your profile for your owner to review. Nothing is saved until they save it.",
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  not_in_turn: "Proposing a profile is not available on this turn.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: "The workspace could not be reached, so the profile may not have been posted.",
  unreadable:
    "The workspace answered in a form I can't read, so I can't tell whether the profile was posted.",
  extra_keys: "That tool only takes agentName and sections. The profile always goes to your owner.",
  bad_sections: `sections must hold at least one of ${SECTION_KEYS.join(", ")}, each 1 to ${PROFILE_SECTION_MAX} characters, ${MEMORY_LIMITS.profileBytes / 1024} KB in all, and nothing else.`,
  bad_name: `agentName must be a name of 1 to ${PROFILE_AGENT_NAME_MAX} characters, or left out.`,
  /** WR-08: the contracts refuse a level-two heading line inside a section (`ProfileSectionText`, "heading line"). */
  heading_line: PROFILE_SENTENCES.profile_heading_line,
  /** IN-02: the contracts refuse a C0 control character or DEL inside a section ("control character"). */
  control_character:
    "Section text can't contain control characters (such as escape or null). Use plain text and propose again.",
} as const;

/** The only keys the tool takes (the turn's event is added by the tool). */
const KEYS: ReadonlySet<string> = new Set(["agentName", "sections"]);

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

/** The proposal body, or why the params are invalid (checked locally with the contracts' rules; the API re-validates). */
export function profileOf(
  t: { eventId: string },
  p: Record<string, unknown>,
): { body: AgentChannelProfilePropose } | { error: string; code: string } {
  if (Object.keys(p).some((k) => !KEYS.has(k))) {
    return { error: PROFILE_TOOL_SENTENCES.extra_keys, code: "extra_keys" };
  }
  if (p.agentName !== undefined) {
    const name = AgentChannelProfilePropose.shape.agentName.safeParse(p.agentName);
    if (!name.success) return { error: PROFILE_TOOL_SENTENCES.bad_name, code: "bad_name" };
  }
  const body = AgentChannelProfilePropose.safeParse({
    eventId: t.eventId,
    ...(p.agentName !== undefined ? { agentName: p.agentName } : {}),
    sections: p.sections,
  });
  if (!body.success) {
    // Only a heading line, or only a control character, is wrong: say so plainly, so the model fixes that instead of
    // resending the same text.
    const only = (message: string) =>
      body.error.issues.every((i) => i.code === "custom" && i.message === message);
    if (only("heading line")) return { error: PROFILE_TOOL_SENTENCES.heading_line, code: "heading_line" };
    if (only("control character")) {
      return { error: PROFILE_TOOL_SENTENCES.control_character, code: "control_character" };
    }
    return { error: PROFILE_TOOL_SENTENCES.bad_sections, code: "bad_sections" };
  }
  return { body: body.data };
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(PROFILE_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): ProfileToolResult {
  const known = code && KNOWN_REFUSALS.has(code) ? PROFILE_SENTENCES[code as ProfileRefusalCode] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? PROFILE_TOOL_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/** What the model reads for an answer: posted for the owner's review, or the refusal's fixed sentence. */
export function renderProfile(r: AgentChannelProfileProposeResponse): ProfileToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  return answer(PROFILE_TOOL_SENTENCES.proposed, {
    ok: true,
    messageId: r.messageId,
    approvalId: r.approvalId,
  });
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: ProfileToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(PROFILE_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    // An ended turn; a 404 without the code is an older API without the route (the unreachable sentence below).
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(PROFILE_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(PROFILE_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(PROFILE_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    agentName: {
      type: "string",
      minLength: 1,
      maxLength: PROFILE_AGENT_NAME_MAX,
      description: "A name your owner could give you, if they chose one. Leave out to keep your name.",
    },
    sections: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      description:
        'What you understood about your owner, in their words where you can. Leave out what you don\'t know. No line may start with "## ": use plain lines, or "###" for a sub-heading.',
      properties: Object.fromEntries(
        PROFILE_SECTIONS.map(({ key, heading }) => [
          key,
          { type: "string", minLength: 1, maxLength: PROFILE_SECTION_MAX, description: heading },
        ]),
      ),
    },
  },
  required: ["sections"],
} as const;

/** The tool for one OpenClaw tool context (the registered factory; exported for the tests and the registration). */
export function createProfileTool(deps: ProfileToolDeps, ctx: ProfileToolContext): OpenClawAgentTool {
  const name = PROFILE_TOOL_NAME;
  return {
    name,
    label: "Propose a profile",
    description: PROFILE_PROPOSE_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(PROFILE_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(PROFILE_TOOL_SENTENCES.not_in_turn, "not_in_turn");
      const built = profileOf(t, asParams(params));
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(PROFILE_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.profilePropose(built.body, signal);
        if (r.ok) deps.logger?.info?.(`${name}: ${t.eventId} answered (proposed)`);
        else deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return renderProfile(r);
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/** 07.26 (D-06, D-36): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerProfileTool(api: OpenClawPluginApi, deps: ProfileToolDeps): void {
  api.registerTool((ctx: ProfileToolContext) => createProfileTool(deps, ctx), { name: PROFILE_TOOL_NAME });
}
