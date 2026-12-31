import { workspaceToolLabel, workspaceToolState } from "../ocw-mcp/tools.js";
// Maps Claude Agent SDK messages to the Unified Session Event Protocol. Pure and stateful per
// session; no I/O, so it can be tested against recorded fixtures. Output is NOT sanitised yet.

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BashOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import {
  browserToolFromName,
  CONNECTOR_BRIDGE_SERVER,
  canonicalBrowserTool,
  DEVICE_LINK_MAX_DEVICE_FRAME_BYTES,
  FastModeState,
  originOf,
  SESSION_RENAME_REFUSAL_TEXT,
  SESSION_SETTLE_REFUSAL_TEXT,
  SESSION_SETTLED_TEXT,
  type SessionEvent,
  type Usage,
  WORK_BROWSER_MCP_SERVER,
  WORK_BROWSER_REFUSAL_TEXT,
  WORK_SESSION_MCP_SERVER,
  type WorkBrowserTool,
  type WorkSessionStatus,
  WorkSessionTool,
} from "@ocw/contracts";
import { INVALID_REQUEST_TEXT } from "../browser/tools.js";
import { CONNECTOR_ROW_SUMMARY, connectorToolLabel, FOREIGN_CONNECTOR_ROW } from "../connectors/tools.js";
import { TOOL_OUTPUT_READ_MAX_BYTES, truncateBytes } from "../sanitize.js";
import {
  canonicalSessionTool,
  childCompletedSummary,
  RENAME_STARTED_SUMMARY,
  sessionToolStartedSummary,
} from "../session-tools/tools.js";
import { observedCommand, terminalChunks } from "../terminal.js";
import { summarizeToolInput } from "./tool-policy.js";

export { TOOL_OUTPUT_MAX_BYTES } from "../sanitize.js";
export const RAW_DATA_MAX_BYTES = 4 * 1024;
/** The `session.error` prefix for a turn that failed on an attached image (SDK `terminal_reason: "image_error"`). */
export const IMAGE_ERROR_MESSAGE = "Claude Code could not read an attached image";

type Loose = Record<string, unknown>;

/** SDK messages we understand and deliberately do not forward. */
const IGNORED: ReadonlySet<string> = new Set([
  "tool_progress",
  "tool_use_summary",
  "prompt_suggestion",
  "system/thinking_tokens",
  "system/hook_started",
  "system/hook_progress",
  "system/hook_response",
  "system/commands_changed",
  "system/files_persisted",
  // The CLI's own message queue: the adapter reads it for a steer (ADR-0202).
  "command_lifecycle",
]);

const STATE_MAP: Record<string, WorkSessionStatus> = {
  idle: "idle",
  running: "running",
  requires_action: "waiting_approval",
};

function asRecord(v: unknown): Loose {
  return v && typeof v === "object" ? (v as Loose) : {};
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0;
}

export function toUsage(raw: unknown): Usage {
  const u = asRecord(raw);
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadInputTokens: num(u.cache_read_input_tokens),
    cacheCreationInputTokens: num(u.cache_creation_input_tokens),
  };
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => {
      const block = asRecord(b);
      if (block.type === "text" && typeof block.text === "string") return block.text;
      if (block.type === "image") return "[image]";
      return `[${String(block.type ?? "content")}]`;
    })
    .join("\n");
}

export function rawEvent(rawType: string, msg: unknown): SessionEvent {
  let json: string;
  try {
    json = JSON.stringify(msg);
  } catch {
    json = '"[unserialisable]"';
  }
  // 07.42 (T-07.42-07-03): any mention of the bridge, `mcp__ocw_connectors__…` included, hides the whole payload.
  if (
    json.includes("mcp__ocw__") ||
    json.includes('"ocw"') ||
    json.includes(CONNECTOR_BRIDGE_SERVER) ||
    json.includes('"tool_result"')
  )
    return { type: "runtime.raw", rawType: "workspace", data: { redacted: true } };
  if (Buffer.byteLength(json, "utf8") <= RAW_DATA_MAX_BYTES) {
    return { type: "runtime.raw", rawType, data: JSON.parse(json) as unknown };
  }
  return {
    type: "runtime.raw",
    rawType,
    data: { truncated: true, preview: truncateBytes(json, RAW_DATA_MAX_BYTES).text },
  };
}

/** `session.settings` from a `system/init` (model, permissionMode, fast_mode_state/_disabled_reason, effort). */
function initSettings(msg: Loose): Extract<SessionEvent, { type: "session.settings" }> {
  const ev: Extract<SessionEvent, { type: "session.settings" }> = { type: "session.settings" };
  if (typeof msg.model === "string") ev.model = msg.model.slice(0, 200);
  if (typeof msg.permissionMode === "string") ev.permissionMode = msg.permissionMode.slice(0, 32);
  const state = FastModeState.safeParse(msg.fast_mode_state);
  if (state.success) ev.fastModeState = state.data;
  if (typeof msg.fast_mode_disabled_reason === "string") {
    ev.fastModeReason = msg.fast_mode_disabled_reason.slice(0, 64);
  }
  if (typeof msg.effort === "string" || msg.effort === null) {
    ev.effort = msg.effort === null ? null : msg.effort.slice(0, 32);
  }
  return ev;
}

// ------------------------------------------------------------------ the Work Zone browser (07.13 D-09, PD-11)

const BROWSER_PREFIX = `mcp__${WORK_BROWSER_MCP_SERVER}__`;

/** The browser tool behind a Claude tool name: only the `ocw_browser` server's tools take the browser branch. */
function browserToolOf(name: string): WorkBrowserTool | null {
  return name.startsWith(BROWSER_PREFIX) ? browserToolFromName(name) : null;
}

const STARTED: Readonly<Record<Exclude<WorkBrowserTool, "open">, string>> = {
  snapshot: "Reading the page",
  act: "Acting on the page",
  screenshot: "Taking a screenshot",
  wait: "Waiting on the page",
  close: "Closing the browser",
  signin: "Asking for a sign-in",
};

/** `tool.started` summary: the action, and for `open` the target's origin only (never a path, element or text). */
function browserStartedSummary(tool: WorkBrowserTool, input: Loose): string {
  if (tool !== "open") return STARTED[tool];
  const origin = typeof input.url === "string" ? originOf(input.url) : null;
  return origin ? `Opening ${origin}` : "Opening a page";
}

// The summary grammar of `browser/tools.ts` (`browserToolSummary`): an action and `host[:port]` or "the page".
const WHERE = String.raw`(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?`;
const PLACE = `(?:${WHERE}|the page)`;
const SUMMARY = new RegExp(
  `^(?:Opened (?:${WHERE}|a page)|Read ${PLACE}|(?:Clicked on|Typed on|Selected on|Pressed a key on|Scrolled|Acted on) ${PLACE}|Took a screenshot of ${PLACE}|Waited on ${PLACE}|Closed the browser|Sign-in(?: on ${WHERE})?)$`,
);
const REFUSALS: ReadonlySet<string> = new Set(
  [...Object.values(WORK_BROWSER_REFUSAL_TEXT), INVALID_REQUEST_TEXT].map((t) => `Refused: ${t}`),
);

/** The first line of a result's first text block (never the rest: that is page content). */
function firstTextLine(content: unknown): string {
  if (typeof content === "string") return content.split("\n", 1)[0] ?? "";
  if (!Array.isArray(content)) return "";
  for (const b of content) {
    const block = asRecord(b);
    if (block.type === "text" && typeof block.text === "string") return block.text.split("\n", 1)[0] ?? "";
  }
  return "";
}

/** `tool.completed` summary: the result's summary line when it follows the grammar, a known refusal on error. */
function browserCompletedSummary(tool: WorkBrowserTool, ok: boolean, content: unknown): string {
  const canonical = canonicalBrowserTool(tool);
  const line = firstTextLine(content);
  if (!ok) return REFUSALS.has(line) ? `${canonical} failed: ${line}` : `${canonical} failed`;
  return SUMMARY.test(line) ? line : `${canonical} completed`;
}

// ------------------------------------------------------------------ the session's own tools (07.13.1.1 D-07, PD-08)

const SESSION_PREFIX = `mcp__${WORK_SESSION_MCP_SERVER}__`;

/**
 * The timeline name of a tool of a server named `ocw_session` (`mcp__ocw_session__rename` → `ocw_session_rename`; an
 * unknown tool of that name → `ocw_session`), or null for any other tool.
 */
function sessionToolNameOf(name: string): string | null {
  if (!name.startsWith(SESSION_PREFIX)) return null;
  const tool = WorkSessionTool.safeParse(name.slice(SESSION_PREFIX.length));
  return tool.success ? canonicalSessionTool(tool.data) : WORK_SESSION_MCP_SERVER;
}

/** The `tool.started` summary of a tool of `ocw_session` (07.13.1.1.2 D-07: per tool), never its arguments. */
function sessionStartedSummaryOf(name: string): string {
  const tool = WorkSessionTool.safeParse(name.slice(SESSION_PREFIX.length));
  return tool.success ? sessionToolStartedSummary(tool.data) : RENAME_STARTED_SUMMARY;
}

/** The relay's answers: the stored title (one line, bounded) or a refusal's fixed sentence. */
const RENAMED = /^Renamed the session to "[^"\n]{1,200}"\.$/;
const SESSION_REFUSALS: ReadonlySet<string> = new Set(Object.values(SESSION_RENAME_REFUSAL_TEXT));
/** 07.13.1.1.2 (D-07): settle's refusals. */
const SETTLE_REFUSALS: ReadonlySet<string> = new Set(Object.values(SESSION_SETTLE_REFUSAL_TEXT));

/** `tool.completed` summary: the result's first line when it is one of that tool's sentences, else a fixed one. */
function sessionCompletedSummary(name: string, ok: boolean, content: unknown): string {
  const line = firstTextLine(content);
  const child = childCompletedSummary(name, ok, line);
  if (child) return child;
  const known =
    name === canonicalSessionTool("settle")
      ? ok
        ? line === SESSION_SETTLED_TEXT
        : SETTLE_REFUSALS.has(line)
      : ok
        ? RENAMED.test(line)
        : SESSION_REFUSALS.has(line);
  if (known) return line;
  return `${name} ${ok ? "completed" : "failed"}`;
}

/** A streamed SDK assistant frame ends a content block. Only the message
 * boundary seals the collected text. Keep at most one sendable body and
 * never report an overflowed or interrupted fragment as a complete answer. */
class AssistantText {
  private text = "";
  private bytes = 0;
  constructor(readonly messageId: string) {}

  append(block: string) {
    if (this.bytes > DEVICE_LINK_MAX_DEVICE_FRAME_BYTES) return;
    this.bytes += Buffer.byteLength(block) + (this.text ? 2 : 0);
    if (this.bytes > DEVICE_LINK_MAX_DEVICE_FRAME_BYTES) {
      this.text = "";
      return;
    }
    this.text = this.text ? `${this.text}\n\n${block}` : block;
  }

  final(): SessionEvent[] {
    return this.text ? [{ type: "assistant.message", messageId: this.messageId, text: this.text }] : [];
  }
}

// SDKUserMessage.tool_use_result is unknown. Only the structured BashOutput
// fields have stream labels. Never parse the model-facing tool_result text.
function bashOutput(data: unknown): Pick<BashOutput, "stdout" | "stderr" | "interrupted"> | null {
  const result = asRecord(data);
  if (
    typeof result.stdout !== "string" ||
    typeof result.stderr !== "string" ||
    typeof result.interrupted !== "boolean" ||
    result.isImage ||
    result.backgroundTaskId ||
    result.backgroundedByUser ||
    result.rawOutputPath ||
    result.persistedOutputPath
  )
    return null;
  return { stdout: result.stdout, stderr: result.stderr, interrupted: result.interrupted };
}

export class ClaudeEventMapper {
  /** Prompt the next `result` message completes. Set by the runtime when it dispatches a prompt. */
  currentPromptId: string | null = null;
  runtimeSessionId: string | null = null;
  permissionMode: string | null = null;

  private started = false;
  private readonly toolNames = new Map<string, string>();
  private readonly commands = new Map<string, { commandId: string; promptId: string; sessionId: string }>();
  private stream?: AssistantText;
  private lastCumulativeCostUsd = 0;

  /**
   * 07.42-17: whether a name of `ocw_connectors` is a tool of the bridge now. The session's timeline shows a call of the
   * bridge from the API's own record, so another server's tool must never pass for one.
   */
  constructor(private readonly ownsConnectorTool: (name: string) => boolean = () => true) {}

  map(message: SDKMessage): SessionEvent[] {
    const msg = message as unknown as Loose;
    const type = String(msg.type);
    const subtype = typeof msg.subtype === "string" ? msg.subtype : undefined;
    const key = subtype ? `${type}/${subtype}` : type;
    if (IGNORED.has(key) || IGNORED.has(type)) return [];

    switch (type) {
      case "system":
        return this.mapSystem(msg, key);
      case "stream_event":
        return this.mapStreamEvent(msg);
      case "assistant":
        return this.mapAssistant(msg);
      case "user":
        return this.mapUser(msg);
      case "result":
        return this.mapResult(msg);
      default:
        return [rawEvent(key, msg)];
    }
  }

  private mapSystem(msg: Loose, key: string): SessionEvent[] {
    if (typeof msg.session_id === "string" && msg.session_id) this.runtimeSessionId = msg.session_id;
    switch (msg.subtype) {
      case "init": {
        this.permissionMode = typeof msg.permissionMode === "string" ? msg.permissionMode : null;
        // Every init (one per turn) carries the effective settings; a change made by the runtime itself is
        // visible to every controller (D-15). session.started only once.
        const settings = initSettings(msg);
        if (this.started) return [settings];
        this.started = true;
        const ev: SessionEvent = { type: "session.started", runtime: "claude-code" };
        if (this.runtimeSessionId) ev.runtimeSessionId = this.runtimeSessionId;
        if (typeof msg.claude_code_version === "string") ev.runtimeVersion = msg.claude_code_version;
        if (typeof msg.model === "string") ev.model = msg.model;
        if (this.permissionMode) ev.permissionMode = this.permissionMode;
        return [ev, settings];
      }
      case "session_state_changed": {
        const status = STATE_MAP[String(msg.state)];
        return status ? [{ type: "session.state", status }] : [rawEvent(key, msg)];
      }
      case "status": {
        // `requesting` is per-API-call noise; `null` clears a status. Only compaction is forwarded raw.
        const out: SessionEvent[] = msg.status && msg.status !== "requesting" ? [rawEvent(key, msg)] : [];
        // A mode change (ours via setPermissionMode, or the runtime's own, e.g. ExitPlanMode) is reported here
        // before the next init (fixture claude-code-2.1.289.settings): forward it as the mode readback.
        if (typeof msg.permissionMode === "string") {
          this.permissionMode = msg.permissionMode;
          out.push({ type: "session.settings", permissionMode: msg.permissionMode.slice(0, 32) });
        }
        return out;
      }
      default:
        return [rawEvent(key, msg)];
    }
  }

  private mapStreamEvent(msg: Loose): SessionEvent[] {
    if (msg.parent_tool_use_id) return []; // sub-agent stream; only top-level text is streamed
    const event = asRecord(msg.event);
    if (event.type === "message_start") {
      const id = asRecord(event.message).id;
      this.stream = typeof id === "string" ? new AssistantText(id) : undefined;
      return [];
    }
    if (event.type === "message_stop") {
      const answer = this.stream;
      this.stream = undefined;
      return answer?.final() ?? [];
    }
    if (event.type === "content_block_delta") {
      const delta = asRecord(event.delta);
      if (delta.type === "text_delta" && typeof delta.text === "string" && this.stream) {
        return [{ type: "assistant.delta", messageId: this.stream.messageId, text: delta.text }];
      }
    }
    return [];
  }

  private mapAssistant(msg: Loose): SessionEvent[] {
    const out: SessionEvent[] = [];
    const message = asRecord(msg.message);
    const messageId = typeof message.id === "string" ? message.id : String(msg.uuid ?? "unknown");
    const isSubagent = Boolean(msg.parent_tool_use_id);
    const answer = this.stream?.messageId === messageId ? this.stream : new AssistantText(messageId);
    let textAt: number | undefined;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const raw of content) {
      const block = asRecord(raw);
      if (block.type === "text" && typeof block.text === "string") {
        if (isSubagent || block.text.length === 0) continue;
        textAt ??= out.length;
        answer.append(block.text);
      } else if (block.type === "tool_use" || block.type === "server_tool_use") {
        const toolUseId = String(block.id);
        const name = String(block.name);
        if (name === "Bash") {
          const command = asRecord(block.input).command;
          if (
            typeof block.id !== "string" ||
            !block.id ||
            typeof command !== "string" ||
            !command.trim() ||
            this.toolNames.has(toolUseId) ||
            this.commands.has(toolUseId)
          )
            continue;
          if (
            block.type !== "tool_use" ||
            isSubagent ||
            !this.currentPromptId ||
            typeof msg.session_id !== "string" ||
            !msg.session_id ||
            (this.runtimeSessionId && this.runtimeSessionId !== msg.session_id) ||
            this.commands.size >= 256
          ) {
            // A helper's command, or one outside a prompt, has no terminal of its own. Its result still arrives, so it is
            // a plain tool row: without this start the timeline shows a nameless "Tool completed" for each one.
            this.toolNames.set(toolUseId, name);
            out.push({ type: "tool.started", toolUseId, name, summary: "Command started" });
            continue;
          }
          const start = observedCommand("claude-code");
          this.commands.set(toolUseId, {
            commandId: start.commandId,
            promptId: this.currentPromptId,
            sessionId: msg.session_id,
          });
          out.push(start);
          continue;
        }
        // A reused generic identifier invalidates any ambiguous command association.
        this.commands.delete(toolUseId);
        this.toolNames.set(toolUseId, name);
        const workspace = workspaceToolLabel(name);
        if (workspace) {
          out.push({ type: "tool.started", toolUseId, name: workspace, summary: "Workspace" });
          continue;
        }
        // 07.42 (D-01): `mcp__ocw_connectors__<name>` and a fixed label, never the arguments.
        const connector = connectorToolLabel(name);
        if (connector) {
          const [row, summary] = this.ownsConnectorTool(connector)
            ? [connector, CONNECTOR_ROW_SUMMARY]
            : [FOREIGN_CONNECTOR_ROW, FOREIGN_CONNECTOR_ROW];
          out.push({ type: "tool.started", toolUseId, name: row, summary });
          continue;
        }
        const browser = browserToolOf(name);
        if (browser) {
          // PD-11: the canonical name and the action (the origin for `open`), never the arguments.
          out.push({
            type: "tool.started",
            toolUseId,
            name: canonicalBrowserTool(browser),
            summary: browserStartedSummary(browser, asRecord(block.input)),
          });
          continue;
        }
        const session = sessionToolNameOf(name);
        if (session) {
          // 07.13.1.1: the canonical name and a fixed summary per tool, never the arguments (the agent's title).
          out.push({
            type: "tool.started",
            toolUseId,
            name: session,
            summary: sessionStartedSummaryOf(name),
          });
          continue;
        }
        out.push({
          type: "tool.started",
          toolUseId,
          name,
          summary: summarizeToolInput(name, asRecord(block.input)),
        });
      } else if (block.type === "thinking" || block.type === "redacted_thinking") {
        // 07.13.1.1.6 (D-03, ADR-0053): a top-level thought; redacted or omitted thinking shows as "Thinking" with
        // no text. The signature and redacted data never leave the device. Review WR-04: the daemon's
        // `sanitizeEvent` contains, redacts and only then bounds the text (8 KiB), so it is not cut here.
        if (isSubagent) continue;
        const text = block.type === "thinking" && typeof block.thinking === "string" ? block.thinking : "";
        out.push({ type: "assistant.thinking", promptId: this.currentPromptId ?? "unknown", text });
      }
    }
    if (textAt !== undefined && answer !== this.stream) out.splice(textAt, 0, ...answer.final());
    if (typeof msg.error === "string" && !isSubagent) {
      out.push({ type: "session.error", message: `Claude API error: ${msg.error}` });
    }
    return out;
  }

  private mapUser(msg: Loose): SessionEvent[] {
    if (msg.isReplay) return [];
    const message = asRecord(msg.message);
    if (!Array.isArray(message.content)) return [];
    const out: SessionEvent[] = [];
    for (const raw of message.content) {
      const block = asRecord(raw);
      if (block.type !== "tool_result") continue;
      const toolUseId = String(block.tool_use_id);
      const ok = block.is_error !== true;
      const command = this.commands.get(toolUseId);
      if (command) {
        if (
          msg.parent_tool_use_id ||
          msg.session_id !== command.sessionId ||
          this.currentPromptId !== command.promptId ||
          typeof block.tool_use_id !== "string"
        )
          continue;
        this.commands.delete(toolUseId);
        const result = message.content.length === 1 ? bashOutput(msg.tool_use_result) : null;
        if (result) out.push(...terminalChunks(command.commandId, { origin: "claude-code", ...result }));
        out.push({
          type: "command.completed",
          commandId: command.commandId,
          origin: "claude-code",
          exitCode: null,
          ok: ok && !result?.interrupted,
        });
        continue;
      }
      const name = this.toolNames.get(toolUseId) ?? "tool";
      if (workspaceToolLabel(name)) {
        out.push({
          type: "tool.completed",
          toolUseId,
          ok,
          summary: workspaceToolState(ok, toolResultText(block.content)),
        });
        this.toolNames.delete(toolUseId);
        continue;
      }
      if (connectorToolLabel(name)) {
        // 07.42: what the service answered goes to the model only, a refusal's words included.
        out.push({ type: "tool.completed", toolUseId, ok, summary: CONNECTOR_ROW_SUMMARY });
        this.toolNames.delete(toolUseId);
        continue;
      }
      const browser = browserToolOf(name);
      if (browser) {
        // D-09, Pitfall 2: the summary line only, never `output` (page text, image bytes).
        const summary = browserCompletedSummary(browser, ok, block.content);
        out.push({ type: "tool.completed", toolUseId, ok, summary });
        this.toolNames.delete(toolUseId);
        continue;
      }
      const session = sessionToolNameOf(name);
      if (session) {
        // 07.13.1.1: the relay's sentence only, never `output`.
        out.push({
          type: "tool.completed",
          toolUseId,
          ok,
          summary: sessionCompletedSummary(session, ok, block.content),
        });
        this.toolNames.delete(toolUseId);
        continue;
      }
      const text = toolResultText(block.content);
      const { text: output } = truncateBytes(text, TOOL_OUTPUT_READ_MAX_BYTES);
      // Review WR-04: a long first line is kept here and cut by sanitizeEvent after redaction, never before it.
      const firstLine = text.split("\n", 1)[0]?.slice(0, 2000) ?? "";
      const summary = ok ? `${name} completed` : `${name} failed${firstLine ? `: ${firstLine}` : ""}`;
      const ev: SessionEvent = { type: "tool.completed", toolUseId, ok, summary };
      if (output) ev.output = output;
      out.push(ev);
      this.toolNames.delete(toolUseId);
    }
    return out;
  }

  private mapResult(msg: Loose): SessionEvent[] {
    this.commands.clear();
    const out: SessionEvent[] = [];
    const isError = msg.subtype !== "success" || msg.is_error === true;
    // Some runs end with a successful result instead of message_stop.
    if (!isError && this.stream) out.push(...this.stream.final());
    this.stream = undefined;
    if (isError) {
      const errors = Array.isArray(msg.errors)
        ? msg.errors.filter((e): e is string => typeof e === "string")
        : [];
      const detail = errors.join("; ") || (typeof msg.result === "string" ? msg.result : "");
      // 06.1 (D-05): an image the runtime could not read fails the prompt with a readable cause, never silently.
      const message =
        msg.terminal_reason === "image_error"
          ? `${IMAGE_ERROR_MESSAGE}${detail ? `: ${detail}` : ""}`
          : detail || String(msg.subtype);
      out.push({ type: "session.error", message });
    }
    // total_cost_usd is cumulative across turns in streaming-input sessions; report the delta.
    const cumulative =
      typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : this.lastCumulativeCostUsd;
    const costUsd = Math.max(0, cumulative - this.lastCumulativeCostUsd);
    this.lastCumulativeCostUsd = Math.max(cumulative, this.lastCumulativeCostUsd);
    const completed: SessionEvent = {
      type: "prompt.completed",
      promptId: this.currentPromptId ?? "unknown",
      usage: toUsage(msg.usage),
      costUsd: Number(costUsd.toFixed(6)),
    };
    if (isError) completed.isError = true;
    out.push(completed);
    this.currentPromptId = null;
    return out;
  }
}
