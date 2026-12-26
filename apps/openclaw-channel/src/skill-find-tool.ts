import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelSkillFind,
  type AgentChannelSkillFindResponse,
  SKILL_FIND_LIMITS,
  SKILL_FIND_REFUSAL_SENTENCES,
  SKILL_FIND_SENTENCES,
  SKILL_FIND_TOOL_DESCRIPTION,
  type SkillFindCardOutcome,
  type SkillFindRefusal,
  type SkillFindResult,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { SKILL_FIND_TOOL_NAME } from "./turn-scoped-tools.js";

/**
 * `ocw_skill_find` (07.45 D-23, D-24, D-27, D-32): a personal agent looks for OCW catalog skills and packs its owner has
 * not installed and has not declined. Like `ocw_connector_find` (connector-find-tool.ts) it is a thin, credential-free
 * caller of the Agent Channel API that never decides (principle 9):
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool (the API offers it only on personal agent turns of a human with `skill.use`),
 *   - it posts (`POST /agent-channel/v1/skills/find`) only the turn's event and agent and the model's `query`,
 *     `roleHint` and `reason`; any other key is refused and nothing is sent,
 *   - the route decides everything else: which skills match (lexical, as the turn's human), 3 a turn, the one card a
 *     turn and ten a day, taint (tool-guard.ts `ROUTE_DECIDES_TAINT`) and the ids-only audit,
 *   - the model reads an allowlist (`renderSkillFind`): per result its title, name, description and pack title, each
 *     cleaned to one bounded line, then the card outcome's own fixed sentence. It never spreads or stringifies the
 *     answer and never prints the API's sentence. Logs carry ids and codes only: never the query or a result.
 */

export { SKILL_FIND_TOOL_NAME };

export type SkillFindToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type SkillFindToolDeps = {
  guard: ToolGuard;
  client: () => AgentChannelClient | null;
  logger?: Logger;
};

export type SkillFindToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; card?: SkillFindCardOutcome; count?: number };
};

const answer = (text: string, details: SkillFindToolResult["details"]): SkillFindToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The fixed sentences of the outcomes the plugin decides itself. */
export const SKILL_FIND_TOOL_SENTENCES = {
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: "The workspace could not be reached, so the search did not run.",
  unreadable: "The workspace answered in a form I can't read, so I can't tell what the search found.",
  extra_keys: "That tool only takes query, roleHint and reason.",
  bad_input: `query must be 1 to ${SKILL_FIND_LIMITS.queryChars} characters, roleHint at most ${SKILL_FIND_LIMITS.roleHintChars} and reason at most ${SKILL_FIND_LIMITS.reasonChars}.`,
} as const;

/** The only keys the tool takes (the turn's ids are added by the tool). */
const KEYS: ReadonlySet<string> = new Set(["query", "roleHint", "reason"]);

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

/** The find body, or why the params are invalid (checked locally with the contracts' rules; the API re-validates). */
export function skillFindOf(
  t: { eventId: string; agentId: string },
  p: Record<string, unknown>,
): { body: AgentChannelSkillFind } | { error: string; code: string } {
  if (Object.keys(p).some((k) => !KEYS.has(k))) {
    return { error: SKILL_FIND_TOOL_SENTENCES.extra_keys, code: "extra_keys" };
  }
  const body = AgentChannelSkillFind.safeParse({
    eventId: t.eventId,
    agentId: t.agentId,
    query: p.query,
    ...(p.roleHint === undefined ? {} : { roleHint: p.roleHint }),
    ...(p.reason === undefined ? {} : { reason: p.reason }),
  });
  if (!body.success) return { error: SKILL_FIND_TOOL_SENTENCES.bad_input, code: "bad_input" };
  return { body: body.data };
}

/** One value on one bounded line (no control, invisible or structural characters); a fallback when nothing is left. */
const line = (value: unknown, max: number, fallback: string): string =>
  (typeof value === "string" ? approvalLabel(value, max) : undefined) ?? fallback;

/** One result's line, built only from the allowlisted fields. */
function resultLine(item: SkillFindResult): string {
  const parts = [
    `${line(item.title, 120, "Untitled")} (${line(item.name, 64, "unnamed")})`,
    line(item.description, 300, "No description."),
  ];
  const pack = item.pack && typeof item.pack === "object" ? line(item.pack.title, 120, "") : "";
  if (pack) parts.push(`pack: ${pack}`);
  return `- ${parts.join(" · ")}`;
}

const OUTCOMES: ReadonlySet<string> = new Set(["posted", "limit", "none"]);

/**
 * What the model reads for an answered find: a fixed heading and one line per result (at most five), then the card
 * outcome's own fixed sentence. Nothing else of the answer is read, so free text riding on it never reaches the model.
 */
export function renderSkillFind(
  r: Extract<AgentChannelSkillFindResponse, { ok: true }>,
): SkillFindToolResult {
  const items = Array.isArray(r.results) ? r.results.slice(0, SKILL_FIND_LIMITS.results) : [];
  const card: SkillFindCardOutcome = OUTCOMES.has(r.card) ? r.card : "none";
  const text =
    items.length > 0
      ? ["Catalog skills for that request:", ...items.map(resultLine), SKILL_FIND_SENTENCES[card]]
      : [SKILL_FIND_SENTENCES[card]];
  return answer(text.join("\n"), { ok: true, card, count: items.length });
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(SKILL_FIND_REFUSAL_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): SkillFindToolResult {
  const known =
    code && KNOWN_REFUSALS.has(code) ? SKILL_FIND_REFUSAL_SENTENCES[code as SkillFindRefusal] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? SKILL_FIND_REFUSAL_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/** What the model reads for an answer: the allowlisted results, or the refusal's fixed sentence. */
export function renderSkillFindAnswer(r: AgentChannelSkillFindResponse): SkillFindToolResult {
  return r.ok ? renderSkillFind(r) : renderRefusal(r.code, r.sentence);
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: SkillFindToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(SKILL_FIND_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(SKILL_FIND_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(SKILL_FIND_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(SKILL_FIND_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: {
      type: "string",
      minLength: 1,
      maxLength: SKILL_FIND_LIMITS.queryChars,
      description: "What the person needs, in a few words (for example: weekly pipeline review).",
    },
    roleHint: {
      type: "string",
      maxLength: SKILL_FIND_LIMITS.roleHintChars,
      description: "What the person does, as they said it (for example: account executive).",
    },
    reason: {
      type: "string",
      maxLength: SKILL_FIND_LIMITS.reasonChars,
      description: "One line for the person: why these skills would help them.",
    },
  },
  required: ["query"],
} as const;

/** The tool for one OpenClaw tool context (the registered factory; exported for the tests and the registration). */
export function createSkillFindTool(deps: SkillFindToolDeps, ctx: SkillFindToolContext): OpenClawAgentTool {
  const name = SKILL_FIND_TOOL_NAME;
  return {
    name,
    label: "Find a skill",
    description: SKILL_FIND_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(SKILL_FIND_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name))
        return refused(SKILL_FIND_REFUSAL_SENTENCES.not_in_turn, "not_in_turn");
      const built = skillFindOf(t, asParams(params));
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(SKILL_FIND_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.skillFind(built.body, signal);
        const rendered = renderSkillFindAnswer(r);
        if (r.ok) deps.logger?.info?.(`${name}: ${t.eventId} answered (card ${rendered.details.card})`);
        else deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return rendered;
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/**
 * 07.45 (D-23): registered for every bot like the other bootstrap tools; a call runs only on a turn whose tool list
 * carries it (the API offers it on personal agent turns only) and the API decides each call.
 */
export function registerSkillFindTool(api: OpenClawPluginApi, deps: SkillFindToolDeps): void {
  api.registerTool((ctx: SkillFindToolContext) => createSkillFindTool(deps, ctx), {
    name: SKILL_FIND_TOOL_NAME,
  });
}
