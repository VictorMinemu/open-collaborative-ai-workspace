import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelNotice,
  type AgentChannelNoticeResponse,
  NOTICE_SENTENCES,
  NOTICE_TEXT_MAX,
  NOTICE_TOOL_DESCRIPTION,
  type NoticeRefusal,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { NOTICE_TOOL } from "./turn-scoped-tools.js";

/**
 * `ocw_notice` (07.24 D-05, D-06, D-31): a personal bot leaves its owner a short note that needs no reply, in the
 * owner's notices (never a chat message). Like `ocw_chat_open` (chat-open-tool.ts) it is a thin, credential-free caller
 * of the Agent Channel API that never decides (principle 9):
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool (the API offers it only on a personal bot's turns run for its owner),
 *   - it posts (`POST /agent-channel/v1/notices`) only the turn's event and agent and the note's text. The bot never
 *     names the owner, a title or a kind: the API takes the owner from the stored turn and composes the title ("Note
 *     from {Agent}"). The schema is closed: any other key, or an empty or too long text, is refused here,
 *   - the route decides everything else: the personal bot, the owner turn, 20 a day, the owner's mutes, taint (D-31:
 *     allowed after outside content; tool-guard.ts `ROUTE_DECIDES_TAINT`), the tool cap and the ids-only audit,
 *   - the model reads a fixed sentence: sent, not delivered (`delivered: false`, plan 14: muted kind, a duplicate, or
 *     the owner is no longer a member, never which one), or the refusal's fixed sentence; never an error body. Logs
 *     carry ids and codes only: never the text.
 */

export { NOTICE_TOOL };

export type NoticeToolContext = Pick<OpenClawPluginToolContext, "sessionKey" | "nativeChannelId" | "agentId">;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type NoticeToolDeps = { guard: ToolGuard; client: () => AgentChannelClient | null; logger?: Logger };

export type NoticeToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; noticeId?: string | null; delivered?: boolean };
};

const answer = (text: string, details: NoticeToolResult["details"]): NoticeToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The fixed sentences of the outcomes the plugin decides itself, and of the two answers. */
export const NOTICE_TOOL_SENTENCES = {
  sent: "Sent the note to your owner's notices.",
  /** Neutral on purpose: never says which (the owner's mutes are theirs). */
  not_delivered: "Not delivered (muted, duplicate or no longer a member).",
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: "The workspace could not be reached, so the note may not have been sent.",
  unreadable: "The workspace answered in a form I can't read, so I can't tell whether the note was sent.",
  extra_keys: "That tool only takes the note's text. The note always goes to your owner.",
  bad_text: `text must be the note, 1 to ${NOTICE_TEXT_MAX} characters.`,
} as const;

/** The only keys the tool takes (the turn's ids are added by the tool). */
const KEYS: ReadonlySet<string> = new Set(["text"]);

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

/** The notice body, or why the params are invalid (checked locally with the contracts' rules; the API re-validates). */
export function noticeOf(
  t: { eventId: string; agentId: string },
  p: Record<string, unknown>,
): { body: AgentChannelNotice } | { error: string; code: string } {
  if (Object.keys(p).some((k) => !KEYS.has(k))) {
    return { error: NOTICE_TOOL_SENTENCES.extra_keys, code: "extra_keys" };
  }
  const body = AgentChannelNotice.safeParse({ eventId: t.eventId, agentId: t.agentId, text: p.text });
  if (!body.success) return { error: NOTICE_TOOL_SENTENCES.bad_text, code: "bad_params" };
  return { body: body.data };
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(NOTICE_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): NoticeToolResult {
  const known = code && KNOWN_REFUSALS.has(code) ? NOTICE_SENTENCES[code as NoticeRefusal] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? NOTICE_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/** What the model reads for an answer: sent, not delivered (never why), or the refusal's fixed sentence. */
export function renderNotice(r: AgentChannelNoticeResponse): NoticeToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  if (r.delivered && r.noticeId !== null) {
    return answer(NOTICE_TOOL_SENTENCES.sent, { ok: true, noticeId: r.noticeId, delivered: true });
  }
  return answer(NOTICE_TOOL_SENTENCES.not_delivered, { ok: true, noticeId: null, delivered: false });
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: NoticeToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(NOTICE_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    // An ended turn; a 404 without the code is an older API without the route (the unreachable sentence below).
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(NOTICE_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(NOTICE_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(NOTICE_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    text: {
      type: "string",
      minLength: 1,
      maxLength: NOTICE_TEXT_MAX,
      description: "The note, in plain text, as your owner should read it.",
    },
  },
  required: ["text"],
} as const;

/** The tool for one OpenClaw tool context (the registered factory; exported for the tests and the registration). */
export function createNoticeTool(deps: NoticeToolDeps, ctx: NoticeToolContext): OpenClawAgentTool {
  const name = NOTICE_TOOL;
  return {
    name,
    label: "Send a notice",
    description: NOTICE_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(NOTICE_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(NOTICE_SENTENCES.not_in_turn, "not_in_turn");
      const built = noticeOf(t, asParams(params));
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(NOTICE_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.notice(built.body, signal);
        if (r.ok) {
          deps.logger?.info?.(
            `${name}: ${t.eventId} answered (${r.delivered ? "delivered" : "not delivered"})`,
          );
        } else
          deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return renderNotice(r);
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/** 07.24 (D-05, D-31): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerNoticeTool(api: OpenClawPluginApi, deps: NoticeToolDeps): void {
  api.registerTool((ctx: NoticeToolContext) => createNoticeTool(deps, ctx), { name: NOTICE_TOOL });
}
