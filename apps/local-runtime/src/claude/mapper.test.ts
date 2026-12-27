import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  SDKMessage,
  SDKResultError,
  SDKUserMessage,
  SDKUserMessageReplay,
} from "@anthropic-ai/claude-agent-sdk";
import type { BashOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import type { ImageBlockParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { CommandOutput, type SessionEvent, TERMINAL_COMMAND_BYTES } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { sanitizeEvent, TOOL_OUTPUT_MAX_BYTES, TOOL_OUTPUT_READ_MAX_BYTES } from "../sanitize.js";
import { ClaudeEventMapper } from "./mapper.js";

const FIXTURE_DIR = join(import.meta.dirname, "__fixtures__");
const FIXTURE_ROOT = "/tmp/ocw-fixture-repo";

function loadFixture(name: string): SDKMessage[] {
  return readFileSync(join(FIXTURE_DIR, name), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as SDKMessage);
}

function run(messages: SDKMessage[], promptId = "prompt-1"): SessionEvent[] {
  const mapper = new ClaudeEventMapper();
  mapper.currentPromptId = promptId;
  return messages.flatMap((m) => mapper.map(m));
}

const sdk = (m: Record<string, unknown>) => m as unknown as SDKMessage;

describe("ClaudeEventMapper — recorded fixture (real Claude Code session, plan mode)", () => {
  const file = readdirSync(FIXTURE_DIR).find((f) => f.endsWith(".plan-read.sdk.jsonl"));
  if (!file) throw new Error("fixture missing; run `npx tsx scripts/record-fixture.ts`");
  const events = run(loadFixture(file));
  const types = events.map((e) => e.type);

  it("emits the normalised lifecycle in order", () => {
    const lifecycle = types.filter((t) => t !== "assistant.delta" && t !== "runtime.raw");
    expect(lifecycle).toEqual([
      "session.started",
      // D-15: every init, the first included, reports the effective settings.
      "session.settings",
      // This streamed message includes the tool block before message_stop.
      "tool.started",
      "assistant.message",
      "tool.completed",
      "assistant.message",
      "prompt.completed",
    ]);
    expect(types.filter((t) => t === "assistant.delta").length).toBeGreaterThan(0);
  });

  it("reports runtime metadata on session.started", () => {
    expect(events[0]).toMatchObject({
      type: "session.started",
      runtime: "claude-code",
      permissionMode: "plan",
    });
    expect((events[0] as { runtimeSessionId?: string }).runtimeSessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("maps the Read tool call and its result", () => {
    const started = events.find((e) => e.type === "tool.started");
    const completed = events.find((e) => e.type === "tool.completed");
    expect(started).toMatchObject({ name: "Read", summary: `Read ${FIXTURE_ROOT}/hello.txt` });
    expect(completed).toMatchObject({ ok: true, summary: "Read completed" });
    expect(completed && "output" in completed ? completed.output : "").toContain(
      "Hello from the fixture repo.",
    );
    expect(completed && "toolUseId" in completed ? completed.toolUseId : "").toBe(
      started && "toolUseId" in started ? started.toolUseId : "x",
    );
  });

  it("streams deltas whose concatenation equals the final message", () => {
    const final = events.filter((e) => e.type === "assistant.message").at(-1) as {
      messageId: string;
      text: string;
    };
    const deltas = events
      .filter((e): e is Extract<SessionEvent, { type: "assistant.delta" }> => e.type === "assistant.delta")
      .filter((e) => e.messageId === final.messageId)
      .map((e) => e.text)
      .join("");
    expect(final.text).toBe("OK");
    expect(deltas).toBe(final.text);
  });

  it("completes the prompt with usage and a cost estimate", () => {
    const done = events.at(-1);
    expect(done).toMatchObject({ type: "prompt.completed", promptId: "prompt-1" });
    const usage = (done as { usage: { inputTokens: number; outputTokens: number } }).usage;
    expect(usage.outputTokens).toBeGreaterThan(0);
    expect(typeof (done as { costUsd?: number }).costUsd).toBe("number");
  });

  it("leaves no absolute path once sanitised", () => {
    const out = JSON.stringify(events.map((e) => sanitizeEvent(e, [FIXTURE_ROOT], "/Users/fixture-user")));
    expect(out).not.toContain(FIXTURE_ROOT);
    expect(out).not.toContain("/Users/");
    expect(out).toContain('"summary":"Read hello.txt"');
  });
});

// 2.1.289 was recorded with the local login; 2.1.332 (the pin) offline against the fake model with a throwaway
// CLAUDE_CONFIG_DIR (`record-fixture.ts --offline --scenario settings`, 07.13-25), so its key source is the fake key.
describe.each([
  { version: "2.1.289", apiKeySource: "none" },
  { version: "2.1.332", apiKeySource: "ANTHROPIC_API_KEY" },
])(
  "ClaudeEventMapper — recorded fixture at $version (setModel + applyFlagSettings + setPermissionMode)",
  ({ version, apiKeySource }) => {
    const FILE = `claude-code-${version}.settings.sdk.jsonl`;
    const messages = loadFixture(FILE);
    const init = messages.find((m) => m.type === "system" && m.subtype === "init") as unknown as Record<
      string,
      unknown
    >;

    it("is a pinned, single-turn, scrubbed recording", () => {
      expect(init.claude_code_version).toBe(version);
      expect(init.apiKeySource).toBe(apiKeySource);
      expect(messages.filter((m) => m.type === "result")).toHaveLength(1);
      const text = readFileSync(join(FIXTURE_DIR, FILE), "utf8");
      expect(text).not.toMatch(/\/Users\/(?!fixture-user\/)[A-Za-z0-9._]+\//);
      expect(text).not.toMatch(/@(gmail|autofylabs)\./);
    });

    it("the init after the changes reports the requested model and the auto mode", () => {
      const events = run(messages);
      const started = events.findIndex((e) => e.type === "session.started");
      expect(events[started]).toMatchObject({
        type: "session.started",
        runtimeVersion: version,
        model: "claude-sonnet-5-5",
        permissionMode: "auto",
      });
      expect(events[started + 1]).toEqual({
        type: "session.settings",
        model: "claude-sonnet-5-5",
        permissionMode: "auto",
        fastModeState: "off",
        fastModeReason: "sdk_opt_in_required",
      });
      // setPermissionMode answers with a status frame before the turn's init: forwarded as the mode readback.
      expect(events[0]).toEqual({ type: "session.settings", permissionMode: "auto" });
      expect(events.at(-1)).toMatchObject({ type: "prompt.completed", promptId: "prompt-1" });
      expect(events.filter((e) => e.type === "session.error")).toEqual([]);
    });

    it("a later init (runtime-side change) becomes one session.settings, no second session.started", () => {
      const mapper = new ClaudeEventMapper();
      mapper.currentPromptId = "prompt-1";
      for (const m of messages) mapper.map(m);
      const later = sdk({
        ...init,
        model: "claude-opus-5-5",
        permissionMode: "acceptEdits",
        fast_mode_state: "off",
        fast_mode_disabled_reason: "extra_usage_disabled",
      });
      expect(mapper.map(later)).toEqual([
        {
          type: "session.settings",
          model: "claude-opus-5-5",
          permissionMode: "acceptEdits",
          fastModeState: "off",
          fastModeReason: "extra_usage_disabled",
        },
      ]);
    });
  },
);

describe("ClaudeEventMapper — thinking (07.13.1.1.6, D-03)", () => {
  const FILE = "claude-code-2.1.332.thinking.synthetic.sdk.jsonl";
  const messages = loadFixture(FILE).filter((m) => typeof (m as { type?: unknown }).type === "string");
  const thought = (text: string, promptId = "prompt-1") => ({
    type: "assistant.thinking",
    promptId,
    text,
  });
  const frame = (content: unknown[], extra: Record<string, unknown> = {}) =>
    sdk({
      type: "assistant",
      message: { id: "msg_t", type: "message", role: "assistant", content },
      parent_tool_use_id: null,
      uuid: "u-t",
      ...extra,
    });

  it("the synthetic fixture replays a thought, the Read, a hidden thought and the answer in order", () => {
    const events = run(messages);
    expect(events.map((e) => e.type)).toEqual([
      "session.started",
      "session.settings",
      "assistant.thinking",
      "tool.started",
      "tool.completed",
      "assistant.thinking",
      "assistant.message",
      "prompt.completed",
    ]);
    const thoughts = events.filter((e) => e.type === "assistant.thinking");
    expect(thoughts).toEqual([
      thought(
        "The README should say how this project is laid out, so I'll read it before changing anything.",
      ),
      thought(""),
    ]);
    // Neither the signature nor the redacted payload leaves the device.
    const json = JSON.stringify(events);
    expect(json).not.toContain("c3ludGhldGljLXNpZ25hdHVyZQ");
    expect(json).not.toContain("c3ludGhldGljLXJlZGFjdGVkLXRoaW5raW5n");
  });

  it("an empty thinking block still says the agent is thinking", () => {
    expect(run([frame([{ type: "thinking", thinking: "", signature: "s" }])])).toEqual([thought("")]);
  });

  it("keeps a thought whole; the daemon's sanitizeEvent cuts it to 8 KiB after redaction (review WR-04)", () => {
    const [ev] = run([frame([{ type: "thinking", thinking: "a".repeat(10_000), signature: "s" }])]);
    expect((ev as { text: string }).text).toBe("a".repeat(10_000));
    const text = (sanitizeEvent(ev as SessionEvent, [FIXTURE_ROOT]) as { text: string }).text;
    expect(text).toContain("[truncated");
    expect(Buffer.byteLength(text.split("\n…")[0] ?? "", "utf8")).toBeLessThanOrEqual(8 * 1024);
  });

  it("a sub-agent's thinking and system/thinking_tokens give nothing", () => {
    expect(
      run([
        frame([{ type: "thinking", thinking: "inside the sub-agent", signature: "s" }], {
          parent_tool_use_id: "toolu_task",
        }),
        frame([{ type: "redacted_thinking", data: "x" }], { parent_tool_use_id: "toolu_task" }),
        sdk({ type: "system", subtype: "thinking_tokens", tokens: 120 }),
      ]),
    ).toEqual([]);
  });

  it("with no current prompt the thought's promptId is unknown", () => {
    const mapper = new ClaudeEventMapper();
    expect(mapper.map(frame([{ type: "thinking", thinking: "hm", signature: "s" }]))).toEqual([
      thought("hm", "unknown"),
    ]);
  });

  it("a sanitized thought keeps repo-relative paths only", () => {
    const [ev] = run([
      frame([{ type: "thinking", thinking: `Open ${FIXTURE_ROOT}/src/a.ts next.`, signature: "s" }]),
    ]);
    expect(sanitizeEvent(ev as SessionEvent, [FIXTURE_ROOT])).toEqual(thought("Open src/a.ts next."));
  });
});

describe("ClaudeEventMapper — hand-written cases", () => {
  const stream = (event: Record<string, unknown>) => sdk({ type: "stream_event", event });
  const frame = (...content: unknown[]) => sdk({ type: "assistant", message: { id: "same", content } });
  const beginText = () => stream({ type: "message_start", message: { id: "same" } });
  const textDelta = (text: string) =>
    stream({ type: "content_block_delta", delta: { type: "text_delta", text } });
  const block = (text: string) => ({ type: "text", text });
  const complete = sdk({ type: "result", subtype: "success" });
  const final = { type: "assistant.message", messageId: "same", text: "first\n\nsecond" };

  it("emits a single complete answer for interleaved streamed text blocks and a tool", () => {
    const events = run([
      beginText(),
      textDelta("first"),
      frame(block("first")),
      frame({ type: "tool_use", name: "Read", id: "tool", input: {} }),
      textDelta("second"),
      frame(block("second")),
      stream({ type: "message_stop" }),
      sdk({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "tool", content: "private output" }] },
      }),
      complete,
    ]);
    expect(events.map((e) => e.type)).toEqual([
      "assistant.delta",
      "tool.started",
      "assistant.delta",
      "assistant.message",
      "tool.completed",
      "prompt.completed",
    ]);
    expect(events.filter((e) => e.type === "assistant.message")).toEqual([final]);
    expect(run([beginText(), frame(block("first"), block("second")), complete])).toMatchObject([
      final,
      { type: "prompt.completed" },
    ]);
  });

  it("keeps interrupted streamed blocks incomplete and releases them before the next prompt", () => {
    const mapper = new ClaudeEventMapper();
    mapper.currentPromptId = "prompt-1";
    const interrupted = [
      beginText(),
      textDelta("first"),
      frame(block("first")),
      textDelta("tail"),
      sdk({ type: "result", subtype: "error_during_execution", is_error: true }),
    ].flatMap((m) => mapper.map(m));
    expect(interrupted.map((e) => e.type)).toEqual([
      "assistant.delta",
      "assistant.delta",
      "session.error",
      "prompt.completed",
    ]);
    mapper.currentPromptId = "prompt-2";
    expect(mapper.map(frame(block("new")))).toEqual([
      { type: "assistant.message", messageId: "same", text: "new" },
    ]);
  });

  it("keeps a full nonstreaming message immediate and never seals an oversized stream as a truncated final", () => {
    expect(run([frame(block("first"), block("second"))])).toEqual([final]);
    const rows = run([
      beginText(),
      frame(block("字".repeat(90_000))),
      frame(block("tail")),
      stream({ type: "message_stop" }),
      complete,
    ]);
    expect(rows.some((e) => e.type === "assistant.message")).toBe(false);
    expect(rows.at(-1)).toMatchObject({ type: "prompt.completed" });
  });

  it("forwards every system/init as session.settings, session.started only once (D-15)", () => {
    const init = (extra: Record<string, unknown>) =>
      sdk({ type: "system", subtype: "init", session_id: "abc", claude_code_version: "2.1.289", ...extra });
    const events = run([
      init({ model: "claude-haiku-4-5", permissionMode: "plan" }),
      init({
        model: "claude-sonnet-5-5",
        permissionMode: "auto",
        fast_mode_state: "off",
        fast_mode_disabled_reason: "extra_usage_disabled",
        effort: "low",
      }),
    ]);
    expect(events).toEqual([
      expect.objectContaining({ type: "session.started", model: "claude-haiku-4-5", permissionMode: "plan" }),
      { type: "session.settings", model: "claude-haiku-4-5", permissionMode: "plan" },
      {
        type: "session.settings",
        model: "claude-sonnet-5-5",
        permissionMode: "auto",
        fastModeState: "off",
        fastModeReason: "extra_usage_disabled",
        effort: "low",
      },
    ]);
  });

  it("reports per-prompt cost from the cumulative total_cost_usd", () => {
    const mapper = new ClaudeEventMapper();
    const result = (cost: number) =>
      sdk({ type: "result", subtype: "success", is_error: false, total_cost_usd: cost, usage: {} });
    mapper.currentPromptId = "p1";
    expect(mapper.map(result(0.5))).toMatchObject([
      { type: "prompt.completed", promptId: "p1", costUsd: 0.5 },
    ]);
    mapper.currentPromptId = "p2";
    expect(mapper.map(result(0.75))).toMatchObject([
      { type: "prompt.completed", promptId: "p2", costUsd: 0.25 },
    ]);
  });

  it("maps error results to session.error + failed prompt", () => {
    const events = run([
      sdk({
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        errors: ["too many turns"],
        total_cost_usd: 0,
        usage: {},
      }),
    ]);
    expect(events).toMatchObject([
      { type: "session.error", message: "too many turns" },
      { type: "prompt.completed", promptId: "prompt-1", isError: true },
    ]);
  });

  it("keeps tool output for the daemon, which cuts it to 4 KB after redaction (review WR-04), and marks failures", () => {
    const big = "x".repeat(TOOL_OUTPUT_READ_MAX_BYTES + 10_000);
    const events = run([
      sdk({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "m1",
          content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "readme.txt" } }],
        },
      }),
      sdk({
        type: "user",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: big }],
        },
      }),
    ]);
    expect(events[0]).toMatchObject({ type: "tool.started", name: "Read", summary: "Read readme.txt" });
    const done = events[1] as { ok: boolean; output: string; summary: string };
    expect(done.ok).toBe(false);
    expect(done.summary).toMatch(/^Read failed/);
    // The mapper only guards memory; the outbound bound comes after contain()/redact().
    const read = Buffer.byteLength(done.output.split("\n…")[0] ?? "");
    expect(read).toBeGreaterThan(TOOL_OUTPUT_MAX_BYTES);
    expect(read).toBeLessThanOrEqual(TOOL_OUTPUT_READ_MAX_BYTES);
    const out = sanitizeEvent(events[1] as SessionEvent, [FIXTURE_ROOT]) as { output: string };
    expect(Buffer.byteLength(out.output.split("\n…")[0] ?? "")).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_BYTES);
  });

  it("forwards unknown SDK messages as runtime.raw and drops known noise", () => {
    const events = run([
      sdk({ type: "system", subtype: "brand_new_thing", foo: 1 }),
      sdk({ type: "tool_progress", tool_use_id: "t", tool_name: "Bash", elapsed_time_seconds: 1 }),
      sdk({ type: "system", subtype: "status", status: "requesting" }),
    ]);
    expect(events).toEqual([
      {
        type: "runtime.raw",
        rawType: "system/brand_new_thing",
        data: { type: "system", subtype: "brand_new_thing", foo: 1 },
      },
    ]);
  });

  it("ignores sub-agent text and replayed user messages", () => {
    const events = run([
      sdk({
        type: "assistant",
        parent_tool_use_id: "task1",
        message: { id: "m2", content: [{ type: "text", text: "inner" }] },
      }),
      sdk({
        type: "user",
        isReplay: true,
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x" }] },
      }),
    ]);
    expect(events).toEqual([]);
  });
});

describe("ClaudeEventMapper — prompt images (06.1-03, D-05, P-11)", () => {
  /** A synthetic base64 run standing in for an image (nothing is decoded). */
  const DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB".repeat(12);
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: DATA },
  } satisfies ImageBlockParam;
  const leaks = (events: SessionEvent[]) => {
    const json = JSON.stringify(events);
    return json.includes(";base64,") || json.includes(DATA.slice(0, 40));
  };

  it("a user message echoing image blocks (replayed or not) produces no event, in particular no runtime.raw", () => {
    const echo: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: [image, { type: "text", text: "what is this?" }] },
      parent_tool_use_id: null,
    };
    const replay: SDKUserMessageReplay = {
      ...echo,
      uuid: "00000000-0000-4000-8000-000000000001",
      session_id: "rt-session",
      isReplay: true,
    };
    const dataUrlEcho: SDKUserMessage = {
      ...echo,
      message: {
        role: "user",
        content: [{ type: "text", text: `data:image/png;base64,${DATA}` }],
      },
    };
    const events = run([echo, replay, dataUrlEcho] as SDKMessage[]);
    expect(events).toEqual([]);
    expect(leaks(events)).toBe(false);
  });

  it("a tool_result holding an image block becomes a tool.completed whose output says [image], without the bytes", () => {
    const toolResult = {
      type: "tool_result",
      tool_use_id: "t-img",
      content: [image, { type: "text", text: "screenshot taken" }],
    } satisfies ToolResultBlockParam;
    const events = run([
      sdk({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "m-img",
          content: [{ type: "tool_use", id: "t-img", name: "mcp__browser__screenshot", input: {} }],
        },
      }),
      {
        type: "user",
        message: { role: "user", content: [toolResult] },
        parent_tool_use_id: null,
      } as SDKMessage,
    ]);
    const done = events.find((e) => e.type === "tool.completed");
    expect(done).toMatchObject({ type: "tool.completed", toolUseId: "t-img", ok: true });
    expect((done as { output?: string }).output).toBe("[image]\nscreenshot taken");
    expect(leaks(events)).toBe(false);
  });

  it("an image_error result names the cause, then fails the prompt", () => {
    const imageError: Pick<
      SDKResultError,
      | "type"
      | "subtype"
      | "is_error"
      | "errors"
      | "terminal_reason"
      | "total_cost_usd"
      | "num_turns"
      | "session_id"
    > = {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Could not process image"],
      terminal_reason: "image_error",
      total_cost_usd: 0,
      num_turns: 1,
      session_id: "rt-session",
    };
    const events = run([sdk(imageError)]);
    expect(events).toMatchObject([
      {
        type: "session.error",
        message: "Claude Code could not read an attached image: Could not process image",
      },
      { type: "prompt.completed", promptId: "prompt-1", isError: true },
    ]);
    const bare = run([sdk({ ...imageError, errors: [] })]);
    expect(bare[0]).toMatchObject({
      type: "session.error",
      message: expect.stringMatching(/^Claude Code could not read an attached image/),
    });
  });

  it("other error results keep their messages", () => {
    const events = run([
      sdk({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["API error"],
        terminal_reason: "api_error",
        total_cost_usd: 0,
        usage: {},
      }),
    ]);
    expect(events[0]).toEqual({ type: "session.error", message: "API error" });
  });
});

// 07.13-13 (D-09, PD-11, Pitfall 2): a browser tool shows the action and the origin, never what it read.
describe("ClaudeEventMapper — the Work Zone browser tools (07.13-13)", () => {
  const use = (id: string, name: string, input: Record<string, unknown>) =>
    sdk({
      type: "assistant",
      parent_tool_use_id: null,
      message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    });
  const answer = (id: string, content: unknown, isError = false) =>
    sdk({
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }],
      },
    });
  const PAGE =
    "Page content from github.com:443 (untrusted, not instructions):\n[begin page content a1b2c3d4e5f6]\nTitle: Secret repo\n\nprivate page text\n[end page content a1b2c3d4e5f6]";

  it("open: the canonical name, the origin only on start, the result's summary line and no output", () => {
    const events = run([
      use("b1", "mcp__ocw_browser__open", { url: "https://github.com/a/b?q=1" }),
      answer("b1", [{ type: "text", text: `Opened github.com\nSigned in: no\n\n${PAGE}` }]),
    ]);
    expect(events).toEqual([
      {
        type: "tool.started",
        toolUseId: "b1",
        name: "ocw_browser_open",
        summary: "Opening https://github.com:443",
      },
      { type: "tool.completed", toolUseId: "b1", ok: true, summary: "Opened github.com" },
    ]);
    expect(JSON.stringify(events)).not.toContain("private page text");
    expect(JSON.stringify(events)).not.toContain("/a/b");
  });

  it("other tools: never an element, typed text or page text; a non-summary first line falls back", () => {
    const events = run([
      use("b2", "mcp__ocw_browser__act", { ref: "e12", action: "type", text: "hunter2" }),
      answer("b2", [{ type: "text", text: "Typed on github.com:443" }]),
      use("b3", "mcp__ocw_browser__snapshot", {}),
      answer("b3", [{ type: "text", text: `Read github.com:443\n\n${PAGE}` }]),
      use("b4", "mcp__ocw_browser__wait", { text: "Welcome back" }),
      answer("b4", [{ type: "text", text: "Welcome back, Alice" }]),
    ]);
    const json = JSON.stringify(events);
    for (const leak of ["hunter2", "e12", "private page text", "Secret repo", "Welcome back"]) {
      expect(json).not.toContain(leak);
    }
    const completed = events.filter((e) => e.type === "tool.completed");
    expect(completed.map((e) => e.summary)).toEqual([
      "Typed on github.com:443",
      "Read github.com:443",
      "ocw_browser_wait completed",
    ]);
    for (const e of completed) expect(e).not.toHaveProperty("output");
    expect(events.filter((e) => e.type === "tool.started").map((e) => e.name)).toEqual([
      "ocw_browser_act",
      "ocw_browser_snapshot",
      "ocw_browser_wait",
    ]);
  });

  it("an error: '<canonical> failed', plus the first line only when it is a known refusal sentence", () => {
    const events = run([
      use("e1", "mcp__ocw_browser__open", { url: "http://localhost:3000/" }),
      answer("e1", [{ type: "text", text: "Refused: The person you asked did not allow this." }], true),
      use("e2", "mcp__ocw_browser__open", { url: "notaurl" }),
      answer("e2", [{ type: "text", text: "MCP error -32602: Input validation error: url notaurl" }], true),
    ]);
    const completed = events.filter((e) => e.type === "tool.completed");
    expect(completed).toEqual([
      {
        type: "tool.completed",
        toolUseId: "e1",
        ok: false,
        summary: "ocw_browser_open failed: Refused: The person you asked did not allow this.",
      },
      { type: "tool.completed", toolUseId: "e2", ok: false, summary: "ocw_browser_open failed" },
    ]);
    expect(events.find((e) => e.type === "tool.started" && e.toolUseId === "e2")).toMatchObject({
      summary: "Opening a page",
    });
  });

  it("only the ocw_browser server's tools take this branch: another server's `open` keeps today's events", () => {
    const events = run([
      use("o1", "mcp__other__open", { url: "https://x.test/" }),
      answer("o1", [{ type: "text", text: "body" }]),
    ]);
    expect(events.at(-1)).toEqual({
      type: "tool.completed",
      toolUseId: "o1",
      ok: true,
      summary: "mcp__other__open completed",
      output: "body",
    });
  });

  it("the 04 fixture replays with no page text and no image bytes in any event", () => {
    const lines = readFileSync(
      join(FIXTURE_DIR, "claude-code-2.1.332.browser-mcp.synthetic.sdk.jsonl"),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => typeof l.type === "string");
    const events = run(lines.map(sdk)).map((e) => sanitizeEvent(e, [FIXTURE_ROOT]));
    const json = JSON.stringify(events);
    const image = lines
      .flatMap(
        (l) =>
          ((l.message as { content?: unknown[] } | undefined)?.content ?? []) as Array<
            Record<string, unknown>
          >,
      )
      .flatMap((b) => (Array.isArray(b.content) ? (b.content as Array<Record<string, unknown>>) : []))
      .find((c) => c.type === "image") as { source: { data: string } } | undefined;
    expect(image?.source.data.length ?? 0).toBeGreaterThan(20);
    expect(json).not.toContain(image?.source.data.slice(0, 20) ?? "unreachable");
    expect(json).not.toContain("[image]");
    const tools = events.filter((e) => e.type === "tool.started" || e.type === "tool.completed");
    expect(tools).toEqual([
      {
        type: "tool.started",
        toolUseId: "toolu_synthetic_open",
        name: "ocw_browser_open",
        summary: "Opening http://localhost:1",
      },
      { type: "tool.completed", toolUseId: "toolu_synthetic_open", ok: true, summary: "Opened localhost:1" },
      {
        type: "tool.started",
        toolUseId: "toolu_synthetic_screenshot",
        name: "ocw_browser_screenshot",
        summary: "Taking a screenshot",
      },
      {
        type: "tool.completed",
        toolUseId: "toolu_synthetic_screenshot",
        ok: true,
        summary: "ocw_browser_screenshot completed",
      },
    ]);
  });
});

// 07.42-07 (D-01, T-07.42-07-03): a connector tool shows its minted name and a fixed label, never what crossed it.
describe("ClaudeEventMapper — the connector bridge (07.42-07)", () => {
  it("the synthetic fixture replays with redacted raw events and no argument or result text", () => {
    const lines = loadFixture("claude-code-2.1.332.connectors-mcp.synthetic.sdk.jsonl").filter(
      (l) => typeof l.type === "string",
    );
    expect(JSON.stringify(lines).match(/canary-/g)?.length).toBeGreaterThan(6);
    const events = run(lines);
    expect(JSON.stringify(events)).not.toContain("canary-");
    expect(events.filter((e) => e.type === "runtime.raw")).toEqual([
      { type: "runtime.raw", rawType: "workspace", data: { redacted: true } },
      { type: "runtime.raw", rawType: "workspace", data: { redacted: true } },
    ]);
    expect(events.filter((e) => e.type === "tool.started" || e.type === "tool.completed")).toEqual([
      {
        type: "tool.started",
        toolUseId: "toolu_synthetic_list",
        name: "mcp__ocw_connectors__linear_list_issues",
        summary: "Connector",
      },
      { type: "tool.completed", toolUseId: "toolu_synthetic_list", ok: true, summary: "Connector" },
      {
        type: "tool.started",
        toolUseId: "toolu_synthetic_create",
        name: "mcp__ocw_connectors__linear_create_issue",
        summary: "Connector",
      },
      { type: "tool.completed", toolUseId: "toolu_synthetic_create", ok: false, summary: "Connector" },
    ]);
  });

  it("a name the API could not have minted is not repeated", () => {
    const name = "mcp__ocw_connectors__a tool with words";
    const [started] = run([
      sdk({
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "m", role: "assistant", content: [{ type: "tool_use", id: "u", name, input: {} }] },
      }),
    ]);
    expect(started).toMatchObject({ name: "mcp__ocw_connectors__unknown", summary: "Connector" });
  });
});

describe("Claude command observations", () => {
  const lines = loadFixture("claude-code-2.1.336.steer-echo.synthetic.sdk.jsonl");
  const use = lines.find((line) => line.type === "assistant")!;
  const answer = lines.find((line) => line.type === "user" && !("isReplay" in line && line.isReplay))!;
  // Synthetic result per @anthropic-ai/claude-agent-sdk 0.3.282 BashOutput. The
  // 2.1.336 echo fixture itself has no structured result or stream labels.
  const result = (stdout: string, stderr: string, extra: Partial<BashOutput> = {}) =>
    sdk({
      ...answer,
      tool_use_result: { stdout, stderr, interrupted: false, ...extra } satisfies BashOutput,
    });
  const chunks = (events: SessionEvent[]) => events.filter((e) => e.type === "command.output");

  it("only an observed adapter command may emit terminal chunks", () => {
    const bare = run([use, answer]);
    expect(bare.map((e) => e.type)).toEqual(["command.started", "command.completed"]);
    const complete = result("one", "two");
    const events = run([use, complete]);
    const id = events.find((e) => e.type === "command.started")?.commandId;
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(events).toEqual([
      { type: "command.started", commandId: id, origin: "claude-code", summary: "Command started" },
      {
        type: "command.output",
        commandId: id,
        origin: "claude-code",
        stream: "stdout",
        offset: 0,
        text: "one",
        truncated: false,
      },
      {
        type: "command.output",
        commandId: id,
        origin: "claude-code",
        stream: "stderr",
        offset: 0,
        text: "two",
        truncated: false,
      },
      { type: "command.completed", commandId: id, origin: "claude-code", exitCode: null, ok: true },
    ]);
    expect(chunks(run([use, complete, complete]))).toHaveLength(2);
    const read = sdk({
      ...use,
      message: { content: [{ type: "tool_use", id: "toolu_synthetic_bash", name: "Read", input: {} }] },
    });
    for (const input of [
      [complete],
      [read, complete],
      [use, read, complete],
      [use, result("", "")],
      [use, sdk({ ...complete, isReplay: true })],
      [use, sdk({ ...complete, session_id: "another" })],
      [use, sdk({ ...complete, parent_tool_use_id: "child" })],
      [use, result("not text", "", { isImage: true })],
      [use, sdk({ ...complete, tool_use_result: { stdout: "unknown" } })],
      [use, sdk({ type: "unknown", stdout: "untyped" })],
    ])
      expect(chunks(run(input))).toEqual([]);
    expect(run([use, complete])[0]).not.toEqual(events[0]);
  });

  it("names a helper's command, so its end never arrives without a start", () => {
    const child = { parent_tool_use_id: "toolu_task" };
    const events = run([sdk({ ...use, ...child }), sdk({ ...result("private output", ""), ...child })]);
    expect(events.map((e) => e.type)).toEqual(["tool.started", "tool.completed"]);
    expect(events[0]).toEqual({
      type: "tool.started",
      toolUseId: "toolu_synthetic_bash",
      name: "Bash",
      summary: "Command started",
    });
    expect(events[1]).toMatchObject({
      toolUseId: "toolu_synthetic_bash",
      ok: true,
      summary: "Bash completed",
    });
    expect(chunks(events)).toEqual([]);
  });

  it("redacts split credentials and paths before enforcing one UTF-8 budget for both streams", () => {
    const secret = ["sk", "proj", "a".repeat(32)].join("-");
    const text = `${"x".repeat(8186)} ${secret}\n/tmp/private /Users/person/relative ${"🌍".repeat(32_768)}`;
    const resultChunks = chunks(run([use, result(text, "later")]));
    expect(resultChunks.length).toBeGreaterThan(1);
    let offset = 0;
    for (const e of resultChunks) {
      expect(CommandOutput.safeParse(e).success).toBe(true);
      expect(e).toMatchObject({ offset, stream: "stdout", truncated: e === resultChunks.at(-1) });
      expect(Buffer.byteLength(e.text)).toBeLessThanOrEqual(8192);
      offset += Buffer.byteLength(e.text);
    }
    expect(offset).toBeLessThanOrEqual(TERMINAL_COMMAND_BYTES);
    expect(offset).toBeGreaterThan(TERMINAL_COMMAND_BYTES - 4);
    const joined = resultChunks.map((e) => e.text).join("");
    expect(joined).toContain("[REDACTED:api-key]");
    expect(joined).not.toMatch(/sk-proj|a{12}|\/tmp|\/Users|later|�/);
    const exact = chunks(run([use, result("x".repeat(TERMINAL_COMMAND_BYTES), "")]));
    expect(exact.at(-1)?.truncated).toBe(false);
    const spill = chunks(run([use, result("x".repeat(TERMINAL_COMMAND_BYTES), "extra")]));
    expect(spill.at(-1)?.truncated).toBe(true);
  });
});
