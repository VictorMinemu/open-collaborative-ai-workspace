import { createHash } from "node:crypto";
import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AGENT_CHAT_EMOJI_KEYS,
  AGENT_CHAT_TITLE_MAX,
  AgentChannelChatOpen,
  type AgentChannelChatOpenResponse,
  AgentChatEmojiKey,
  CHAT_OPEN_MESSAGE_MAX,
  CHAT_OPEN_SENTENCES,
  CHAT_OPEN_TOOL_DESCRIPTION,
  type ChatOpenRefusal,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { CHAT_OPEN_TOOL } from "./turn-scoped-tools.js";

/**
 * `ocw_chat_open` (07.23 D-03, D-12, D-14): a personal bot opens a new chat with its owner for a new piece of work and
 * posts the first message there. Like the 07.17 fan-out tool (conversation-open-tool.ts), it is a thin, credential-free
 * caller of the Agent Channel API that never decides (principle 9):
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool (the API offers it only on a personal bot's turns run for its owner),
 *   - it posts (`POST /agent-channel/v1/chats/open`) only the turn's event and agent, a key it derives for the call, and
 *     the chat's title, optional emoji key and first message. The bot never names a person or a conversation: the API
 *     takes the owner from the stored turn. The schema is closed: any other key, an empty or too long title or message
 *     is refused here before a request; an emoji that is not a key of the list is left out (the chat gets its default),
 *   - the key (`chatOpenKey`) is derived from what the call opens (title and message), never from the tool call id: a
 *     call repeated after a lost answer, or in another dispatch attempt of the same turn (the bridge begins a new
 *     `ActiveTurn` each time, Pitfall 9), carries the same key, so the API (idempotent per turn and key) answers the same
 *     chat instead of opening a second one; two different chats in one turn carry two keys,
 *   - the route decides everything else: the owner turn, the personal bot, the daily cap (20), taint (D-14: allowed
 *     after outside content, the new chat inherits it; tool-guard.ts `ROUTE_DECIDES_TAINT`), the tool cap and the audit.
 *     It starts no turn in the new chat (D-12): the owner's reply continues the work there,
 *   - the model reads "Opened chat «title»." (the chat's id stays in the result's details; never a URL), or the
 *     refusal's fixed sentence; never an error body. Logs carry ids and codes only: never a title, a message or a key.
 */

export { CHAT_OPEN_TOOL };

export type ChatOpenToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
type Deps = { guard: ToolGuard; client: () => AgentChannelClient | null; logger?: Logger };

export type ChatOpenToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; conversationId?: string; created?: boolean };
};

const answer = (text: string, details: ChatOpenToolResult["details"]): ChatOpenToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The fixed sentences of the outcomes the plugin decides itself (no request, or no usable answer). */
export const CHAT_OPEN_TOOL_SENTENCES = {
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable:
    "The workspace could not be reached, so the chat may not have been opened. Call the tool again with the same " +
    "title and message: the same chat is never opened twice.",
  unreadable: "The workspace answered in a form I can't read, so I can't tell whether the chat was opened.",
  extra_keys:
    "That tool only takes a title, an optional emoji and the first message. The chat is always with your owner.",
  bad_title: `title must be a short name for the chat, 1 to ${AGENT_CHAT_TITLE_MAX} characters.`,
  bad_message: `message must be the chat's first message, 1 to ${CHAT_OPEN_MESSAGE_MAX.toLocaleString("en-US")} characters.`,
} as const;

/** The only keys the tool takes (the turn's ids and the key are added by the tool). */
const KEYS: ReadonlySet<string> = new Set(["title", "emoji", "message"]);

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

const normalized = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();

/**
 * The call's key: `c-` and 32 hex characters of the SHA-256 of the title and the message (Unicode NFC, whitespace
 * collapsed, case folded), within the contract's `[A-Za-z0-9_-]{1,64}`. Bound to what the call opens (the consult
 * precedent, CR-C-07), never to the tool call id, which a new dispatch attempt of the turn changes. The emoji is
 * cosmetic and never changes which chat a call opens.
 */
export function chatOpenKey(title: string, message: string): string {
  const digest = createHash("sha256")
    .update(`${normalized(title)}\n${normalized(message)}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `c-${digest}`;
}

const trimmed = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t.length >= 1 && t.length <= max ? t : null;
};

/** The open body, or why the params are invalid (checked locally; the API re-validates everything). */
export function chatOpenOf(
  t: { eventId: string; agentId: string },
  p: Record<string, unknown>,
): { body: AgentChannelChatOpen } | { error: string; code: string } {
  if (Object.keys(p).some((k) => !KEYS.has(k))) {
    return { error: CHAT_OPEN_TOOL_SENTENCES.extra_keys, code: "extra_keys" };
  }
  const title = trimmed(p.title, AGENT_CHAT_TITLE_MAX);
  if (title === null) return { error: CHAT_OPEN_TOOL_SENTENCES.bad_title, code: "bad_params" };
  const message = trimmed(p.message, CHAT_OPEN_MESSAGE_MAX);
  if (message === null) return { error: CHAT_OPEN_TOOL_SENTENCES.bad_message, code: "bad_params" };
  const emoji = AgentChatEmojiKey.safeParse(p.emoji);
  const body = AgentChannelChatOpen.safeParse({
    eventId: t.eventId,
    agentId: t.agentId,
    key: chatOpenKey(title, message),
    title,
    ...(emoji.success ? { emoji: emoji.data } : {}),
    message,
  });
  if (!body.success) return { error: CHAT_OPEN_TOOL_SENTENCES.bad_title, code: "bad_params" };
  return { body: body.data };
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(CHAT_OPEN_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): ChatOpenToolResult {
  const known = code && KNOWN_REFUSALS.has(code) ? CHAT_OPEN_SENTENCES[code as ChatOpenRefusal] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? CHAT_OPEN_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/**
 * What the model reads for an answer (D-03): "Opened chat «title»." with the title it gave, on one line and without
 * markup characters (also when the API answers a chat this call opened before, `created: false`); the chat's id stays in
 * the details, never a URL. Or the refusal's fixed sentence.
 */
export function renderChatOpen(r: AgentChannelChatOpenResponse, title: string): ChatOpenToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  const shown = approvalLabel(title, AGENT_CHAT_TITLE_MAX) ?? "?";
  return answer(`Opened chat «${shown}».`, {
    ok: true,
    conversationId: r.conversationId,
    created: r.created,
  });
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: ChatOpenToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(CHAT_OPEN_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    // An ended turn; a 404 without the code is an older API without the route (the unreachable sentence below).
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(CHAT_OPEN_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(CHAT_OPEN_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(CHAT_OPEN_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: {
      type: "string",
      minLength: 1,
      maxLength: AGENT_CHAT_TITLE_MAX,
      description: "A short name for the new chat (what the work is about).",
    },
    emoji: {
      type: "string",
      enum: [...AGENT_CHAT_EMOJI_KEYS],
      description: "Optional: one emoji key for the chat, from this list.",
    },
    message: {
      type: "string",
      minLength: 1,
      maxLength: CHAT_OPEN_MESSAGE_MAX,
      description: "The first message of the chat, as you would write it to your owner there.",
    },
  },
  required: ["title", "message"],
} as const;

function openTool(deps: Deps, ctx: ChatOpenToolContext): OpenClawAgentTool {
  const name = CHAT_OPEN_TOOL;
  return {
    name,
    label: "Open a chat",
    description: CHAT_OPEN_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(CHAT_OPEN_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(CHAT_OPEN_SENTENCES.not_in_turn, "not_in_turn");
      const built = chatOpenOf(t, asParams(params));
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(CHAT_OPEN_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.chatOpen(built.body, signal);
        if (r.ok) {
          deps.logger?.info?.(
            `${name}: ${t.eventId} answered (${r.created ? "opened" : "already open"} ${r.conversationId})`,
          );
        } else
          deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return renderChatOpen(r, built.body.title);
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/** 07.23 (D-03): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerChatOpenTool(api: OpenClawPluginApi, deps: Deps): void {
  api.registerTool((ctx: ChatOpenToolContext) => openTool(deps, ctx), { name: CHAT_OPEN_TOOL });
}
