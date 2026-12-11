import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelFileSend,
  type AgentChannelFileSendResponse,
  FILE_SEND_EXTENSIONS,
  FILE_SEND_LIMITS,
  FILE_SEND_SENTENCES,
  FILE_SEND_TOOL_DESCRIPTION,
  type FileSendRefusal,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { FILE_SEND_TOOL } from "./turn-scoped-tools.js";

/**
 * `ocw_file_send` (07.25 D-06, D-46): a bot attaches a small text file it wrote (Markdown, plain text, CSV, TSV, JSON or
 * HTML, at most 1 MiB of UTF-8) to its reply in the turn's conversation. Like `ocw_notice` (notice-tool.ts) it is a
 * thin, credential-free caller of the Agent Channel API that never decides (principle 9):
 *   - it checks the call locally first with the contracts' rules, so an over-limit or malformed file never leaves the
 *     cell: the content must be a well-formed string (a lone surrogate is not UTF-8) of at most 1 MiB in UTF-8 bytes,
 *     the name plain (1 to 255 characters after trimming, no `/` or `\`) with an extension from the closed list,
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool,
 *   - it posts (`POST /agent-channel/v1/files/send`) only the turn's event and agent, the name and the content. The
 *     route decides everything else: the turn, the tool on it, 5 a turn, 50 a day, 10 files a message, outside content
 *     (D-06: a tainted turn may send, like posting a message; tool-guard.ts `ROUTE_DECIDES_TAINT`), storage and the
 *     ids-only audit,
 *   - the model reads a fixed sentence: attached (with the stored name and size), or the refusal's fixed sentence;
 *     never an error body. Logs carry ids and codes only: never the name or the content.
 */

export { FILE_SEND_TOOL };

export type FileSendToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type FileSendToolDeps = { guard: ToolGuard; client: () => AgentChannelClient | null; logger?: Logger };

export type FileSendToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; attachmentId?: string; name?: string; size?: number };
};

const answer = (text: string, details: FileSendToolResult["details"]): FileSendToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The fixed sentences of the outcomes the plugin decides itself (the refusals' sentences are the contracts'). */
export const FILE_SEND_TOOL_SENTENCES = {
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: "The workspace could not be reached, so the file may not have been sent.",
  unreadable: "The workspace answered in a form I can't read, so I can't tell whether the file was sent.",
  usage:
    "That tool takes a file name, such as report.md, and the file's text content. The file goes into your reply.",
} as const;

/** What the model reads when the file was attached (the name and size the API stored). */
export const fileSentSentence = (name: string, size: number) =>
  `Attached ${name} (${size} bytes) to your reply.`;

/** The only keys the tool takes (the turn's ids are added by the tool). */
const KEYS: ReadonlySet<string> = new Set(["name", "content"]);
const EXTENSIONS: ReadonlySet<string> = new Set(FILE_SEND_EXTENSIONS);
/** Contracts `SAVED_NAME_MAX`. */
const NAME_MAX = 255;

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

/**
 * The file the model asked to send, or why the params are refused, checked locally in the route's order: shape, UTF-8,
 * size, name, extension. The API re-validates everything (and sanitises the name).
 */
export function checkFile(
  p: Record<string, unknown>,
): { file: { name: string; content: string } } | { error: string; code: string } {
  const usage = { error: FILE_SEND_TOOL_SENTENCES.usage, code: "bad_params" };
  if (Object.keys(p).some((k) => !KEYS.has(k))) return usage;
  const { name, content } = p;
  if (typeof content !== "string" || typeof name !== "string") return usage;
  const refusal = (code: FileSendRefusal) => ({ error: FILE_SEND_SENTENCES[code], code });
  if (!content.isWellFormed()) return refusal("not_utf8");
  if (Buffer.byteLength(content, "utf8") > FILE_SEND_LIMITS.maxBytes) return refusal("too_large");
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > NAME_MAX || /[/\\]/u.test(trimmed))
    return refusal("invalid_name");
  const dot = trimmed.lastIndexOf(".");
  if (dot < 0 || !EXTENSIONS.has(trimmed.slice(dot + 1).toLowerCase())) return refusal("invalid_extension");
  return { file: { name: trimmed, content } };
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(FILE_SEND_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): FileSendToolResult {
  const known = code && KNOWN_REFUSALS.has(code) ? FILE_SEND_SENTENCES[code as FileSendRefusal] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? FILE_SEND_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/** What the model reads for an answer: attached with its stored name and size, or the refusal's fixed sentence. */
export function renderFileSend(r: AgentChannelFileSendResponse): FileSendToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  return answer(fileSentSentence(r.name, r.size), {
    ok: true,
    attachmentId: r.attachmentId,
    name: r.name,
    size: r.size,
  });
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: FileSendToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(FILE_SEND_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    // An ended turn; a 404 without the code is an older API without the route (the unreachable sentence below).
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(FILE_SEND_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(FILE_SEND_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  // A timeout (`TimeoutError`), an abort or a network failure: only the error's class name is logged.
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(FILE_SEND_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: {
      type: "string",
      minLength: 1,
      maxLength: NAME_MAX,
      description: `The file name with its extension, without folders, such as report.md. Allowed: ${FILE_SEND_EXTENSIONS.map((e) => `.${e}`).join(", ")}.`,
    },
    content: {
      type: "string",
      description: "The whole file as text (UTF-8, up to 1 MB).",
    },
  },
  required: ["name", "content"],
} as const;

/** The tool for one OpenClaw tool context (the registered factory; exported for the tests and the registration). */
export function createFileSendTool(deps: FileSendToolDeps, ctx: FileSendToolContext): OpenClawAgentTool {
  const name = FILE_SEND_TOOL;
  return {
    name,
    label: "Send a file",
    description: FILE_SEND_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      // The local checks come first: a malformed or over-limit file never leaves the cell, whatever the turn.
      const checked = checkFile(asParams(params));
      if ("error" in checked) return refused(checked.error, checked.code);
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(FILE_SEND_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(FILE_SEND_SENTENCES.not_offered, "not_offered");
      const body = AgentChannelFileSend.safeParse({
        eventId: t.eventId,
        agentId: t.agentId,
        ...checked.file,
      });
      if (!body.success) return refused(FILE_SEND_SENTENCES.invalid_name, "invalid_name");
      const client = deps.client();
      if (!client) return refused(FILE_SEND_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.fileSend(body.data, signal);
        if (r.ok) deps.logger?.info?.(`${name}: ${t.eventId} attached ${r.attachmentId}`);
        else deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return renderFileSend(r);
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/** 07.25 (D-06, D-46): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerFileSendTool(api: OpenClawPluginApi, deps: FileSendToolDeps): void {
  api.registerTool((ctx: FileSendToolContext) => createFileSendTool(deps, ctx), { name: FILE_SEND_TOOL });
}
