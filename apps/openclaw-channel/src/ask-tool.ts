import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelAsk,
  type AgentChannelAskResponse,
  ASK_LIMITS,
  ASK_SENTENCES,
  ASK_TOOL_DESCRIPTION,
  type AskRefusal,
  QuestionOptions,
  QuestionText,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { ASK_TOOL } from "./turn-scoped-tools.js";

/**
 * `ocw_ask` (07.24 D-10, D-11, D-12, D-31): the bot asks the person it works for one question with 2–6 options on a
 * platform-owned `question` card; the person's answer comes back as their next message (a `question_answer` turn, the
 * mapper's `question_answer` block). Like `ocw_chat_open` (chat-open-tool.ts) it is a thin, credential-free caller of
 * the Agent Channel API that never decides (principle 9):
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool,
 *   - it posts (`POST /agent-channel/v1/questions`) only the turn's event and agent and the question's own fields
 *     (`question`, `options`, `allowOther`). The bot never names the person asked: the API takes the turn's human from
 *     the stored turn. The schema is closed: any other key, an empty or too long question, fewer than 2 or more than 6
 *     options, an empty, too long or repeated option, or an `allowOther` that is not a boolean is refused here before a
 *     request (the contracts' own rules, mirrored),
 *   - the route decides everything else: the live turn with a human, one open question per turn, 5 per conversation,
 *     taint (D-31, D-35: allowed after outside content, recorded so the answer turn starts tainted; tool-guard.ts
 *     `ROUTE_DECIDES_TAINT`), the tool cap and the audit,
 *   - the model reads a fixed sentence naming the question id, or the refusal's fixed sentence; never an error body.
 *     Logs carry ids and codes only: never the question or an option.
 */

export { ASK_TOOL };

export type AskToolContext = Pick<OpenClawPluginToolContext, "sessionKey" | "nativeChannelId" | "agentId">;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type AskToolDeps = { guard: ToolGuard; client: () => AgentChannelClient | null; logger?: Logger };

export type AskToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; questionId?: string; cardMessageId?: string };
};

const answer = (text: string, details: AskToolResult["details"]): AskToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The fixed sentences of the outcomes the plugin decides itself (no request, or no usable answer). */
export const ASK_TOOL_SENTENCES = {
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable:
    "The workspace could not be reached, so the question may not have been asked. You may call the tool once more: " +
    "if it was asked, the workspace says a question is already open on this turn.",
  unreadable:
    "The workspace answered in a form I can't read, so I can't tell whether the question was asked.",
  extra_keys:
    "That tool only takes a question, its options and an optional allowOther. The person asked is always the one " +
    "you are working for.",
  bad_question: `question must be the question to ask, 1 to ${ASK_LIMITS.questionMax} characters.`,
  bad_options: `options must be ${ASK_LIMITS.optionsMin} to ${ASK_LIMITS.optionsMax} different answers, each 1 to ${ASK_LIMITS.optionMax} characters.`,
  bad_allow_other: "allowOther must be true or false.",
} as const;

/** The only keys the tool takes (the turn's ids are added by the tool). */
const KEYS: ReadonlySet<string> = new Set(["question", "options", "allowOther"]);

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

/** The ask body, or why the params are invalid (checked locally with the contracts' rules; the API re-validates). */
export function askOf(
  t: { eventId: string; agentId: string },
  p: Record<string, unknown>,
): { body: AgentChannelAsk } | { error: string; code: string } {
  if (Object.keys(p).some((k) => !KEYS.has(k))) {
    return { error: ASK_TOOL_SENTENCES.extra_keys, code: "extra_keys" };
  }
  if (!QuestionText.safeParse(p.question).success) {
    return { error: ASK_TOOL_SENTENCES.bad_question, code: "bad_params" };
  }
  if (!QuestionOptions.safeParse(p.options).success) {
    return { error: ASK_TOOL_SENTENCES.bad_options, code: "bad_params" };
  }
  if (p.allowOther !== undefined && typeof p.allowOther !== "boolean") {
    return { error: ASK_TOOL_SENTENCES.bad_allow_other, code: "bad_params" };
  }
  const body = AgentChannelAsk.safeParse({
    eventId: t.eventId,
    agentId: t.agentId,
    question: p.question,
    options: p.options,
    ...(p.allowOther === undefined ? {} : { allowOther: p.allowOther }),
  });
  if (!body.success) return { error: ASK_TOOL_SENTENCES.bad_question, code: "bad_params" };
  return { body: body.data };
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(ASK_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): AskToolResult {
  const known = code && KNOWN_REFUSALS.has(code) ? ASK_SENTENCES[code as AskRefusal] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? ASK_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/** A server id shown to the model: id characters only, else a placeholder (the mirror is lenient on ids). */
const shownId = (id: string) => (/^[A-Za-z0-9_-]{1,64}$/u.test(id) ? id : "?");

/**
 * What the model reads for an answer (D-10, D-12): a fixed sentence naming the question id and saying the answer comes
 * back as the person's next message (the ids stay in the details too). Or the refusal's fixed sentence.
 */
export function renderAsk(r: AgentChannelAskResponse): AskToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  return answer(
    `Asked question ${shownId(r.questionId)} on a card in this conversation. The answer comes back as the person's ` +
      "next message; wait for it.",
    { ok: true, questionId: r.questionId, cardMessageId: r.cardMessageId },
  );
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: AskToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(ASK_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    // An ended turn; a 404 without the code is an older API without the route (the unreachable sentence below).
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(ASK_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(ASK_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(ASK_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    question: {
      type: "string",
      minLength: 1,
      maxLength: ASK_LIMITS.questionMax,
      description: "The question, as you would ask it in this conversation.",
    },
    options: {
      type: "array",
      minItems: ASK_LIMITS.optionsMin,
      maxItems: ASK_LIMITS.optionsMax,
      items: { type: "string", minLength: 1, maxLength: ASK_LIMITS.optionMax },
      description: "The answers the person can pick, each a short label; all different.",
    },
    allowOther: {
      type: "boolean",
      description: "Optional: also let the person write their own answer.",
    },
  },
  required: ["question", "options"],
} as const;

/** The tool for one OpenClaw tool context (the registered factory; exported for the tests and the registration). */
export function createAskTool(deps: AskToolDeps, ctx: AskToolContext): OpenClawAgentTool {
  const name = ASK_TOOL;
  return {
    name,
    label: "Ask a question",
    description: ASK_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(ASK_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(ASK_SENTENCES.not_in_turn, "not_in_turn");
      const built = askOf(t, asParams(params));
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(ASK_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.ask(built.body, signal);
        if (r.ok) deps.logger?.info?.(`${name}: ${t.eventId} answered (asked ${shownId(r.questionId)})`);
        else deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return renderAsk(r);
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/** 07.24 (D-10, D-31): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerAskTool(api: OpenClawPluginApi, deps: AskToolDeps): void {
  api.registerTool((ctx: AskToolContext) => createAskTool(deps, ctx), { name: ASK_TOOL });
}
