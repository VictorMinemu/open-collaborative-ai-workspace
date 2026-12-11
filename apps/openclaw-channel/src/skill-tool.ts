import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  type AgentChannelSkillRead,
  type AgentChannelSkillReadResponse,
  SKILL_FILE_NAME_PATTERN,
  SKILL_NAME_PATTERN,
  SKILL_READ_TOOL_DESCRIPTION,
  SKILL_SENTENCES,
  SkillFileName,
  SkillName,
  type SkillRefusalCode,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { SKILL_TOOL_NAME } from "./turn-scoped-tools.js";

/**
 * `ocw_skill_read` (07.26 D-21, D-22, D-36): a bot reads one of OCW's system skills listed in its `available_skills`
 * block (OpenClaw's own skill loading stays off: it needs the cell's file tools). Like `ocw_notice` (notice-tool.ts) it
 * is a thin, credential-free caller of the Agent Channel API that never decides (principle 9):
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool,
 *   - it posts (`POST /agent-channel/v1/skills/read`) only the turn's event, the skill's name and optionally one of its
 *     files, both pattern-checked here (no separator, no leading dot); any other key is refused and nothing is sent,
 *   - the route decides everything else: the tool on the turn, listed skills only (the internal `onboarding` skill is
 *     never readable), the file, 10 reads a turn (so the plugin's cap of 8 does not count it: tool-guard.ts),
 *   - the answer is server-shipped, trusted text (at most 32 KiB): it never taints the turn and carries no untrusted
 *     wrapper. A refusal reads as the contracts' fixed sentence, never an error body. Logs carry ids and codes only:
 *     never the text.
 */

export { SKILL_TOOL_NAME };

export type SkillToolContext = Pick<OpenClawPluginToolContext, "sessionKey" | "nativeChannelId" | "agentId">;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type SkillToolDeps = { guard: ToolGuard; client: () => AgentChannelClient | null; logger?: Logger };

export type SkillToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; name?: string; file?: string; version?: string };
};

const answer = (text: string, details: SkillToolResult["details"]): SkillToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The fixed sentences of the outcomes the plugin decides itself. */
export const SKILL_TOOL_SENTENCES = {
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  not_in_turn: "Reading OCW skills is not available on this turn.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: "The workspace could not be reached, so the skill could not be read.",
  unreadable: "The workspace answered in a form I can't read, so the skill could not be read.",
  extra_keys: "That tool only takes the skill's name and, optionally, a file name.",
  bad_name: "name must be a skill name listed in available_skills, such as about-ocw.",
  bad_file: "file must be a Markdown file name from the skill's file list, such as SKILL.md.",
} as const;

/** The only keys the tool takes (the turn's event is added by the tool). */
const KEYS: ReadonlySet<string> = new Set(["name", "file"]);

/** Characters of the content hash shown to the model (enough to tell versions apart). */
const SHORT_VERSION = 12;

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

/** The read body, or why the params are invalid (checked locally with the contracts' patterns; the API re-validates). */
export function skillReadOf(
  t: { eventId: string },
  p: Record<string, unknown>,
): { body: AgentChannelSkillRead } | { error: string; code: string } {
  if (Object.keys(p).some((k) => !KEYS.has(k))) {
    return { error: SKILL_TOOL_SENTENCES.extra_keys, code: "extra_keys" };
  }
  const name = SkillName.safeParse(p.name);
  if (!name.success) return { error: SKILL_TOOL_SENTENCES.bad_name, code: "bad_name" };
  if (p.file === undefined) return { body: { eventId: t.eventId, name: name.data } };
  const file = SkillFileName.safeParse(p.file);
  if (!file.success) return { error: SKILL_TOOL_SENTENCES.bad_file, code: "bad_file" };
  return { body: { eventId: t.eventId, name: name.data, file: file.data } };
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(SKILL_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): SkillToolResult {
  const known = code && KNOWN_REFUSALS.has(code) ? SKILL_SENTENCES[code as SkillRefusalCode] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? SKILL_TOOL_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/**
 * What the model reads for an answer: one line naming the skill, the file, a short version and the skill's files, then
 * the file's text as the API sent it (trusted, server-shipped); or the refusal's fixed sentence.
 */
export function renderSkillRead(r: AgentChannelSkillReadResponse): SkillToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  const head = `Skill ${r.name}, file ${r.file} (version ${r.version.slice(0, SHORT_VERSION)}). Files: ${r.files.join(", ")}.`;
  return answer(`${head}\n\n${r.text}`, { ok: true, name: r.name, file: r.file, version: r.version });
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: SkillToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(SKILL_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(SKILL_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(SKILL_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(SKILL_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: {
      type: "string",
      pattern: SKILL_NAME_PATTERN.source,
      description: "The skill's name, as listed in available_skills (for example about-ocw).",
    },
    file: {
      type: "string",
      pattern: SKILL_FILE_NAME_PATTERN.source,
      description: "One of the skill's files (for example where-to-find.md). Leave out to read SKILL.md.",
    },
  },
  required: ["name"],
} as const;

/** The tool for one OpenClaw tool context (the registered factory; exported for the tests and the registration). */
export function createSkillTool(deps: SkillToolDeps, ctx: SkillToolContext): OpenClawAgentTool {
  const name = SKILL_TOOL_NAME;
  return {
    name,
    label: "Read an OCW skill",
    description: SKILL_READ_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(SKILL_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(SKILL_TOOL_SENTENCES.not_in_turn, "not_in_turn");
      const built = skillReadOf(t, asParams(params));
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(SKILL_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.skillRead(built.body, signal);
        if (r.ok) deps.logger?.info?.(`${name}: ${t.eventId} answered (read)`);
        else deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return renderSkillRead(r);
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/** 07.26 (D-22, D-36): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerSkillTool(api: OpenClawPluginApi, deps: SkillToolDeps): void {
  api.registerTool((ctx: SkillToolContext) => createSkillTool(deps, ctx), { name: SKILL_TOOL_NAME });
}
