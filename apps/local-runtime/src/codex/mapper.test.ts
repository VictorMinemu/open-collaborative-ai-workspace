import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CommandOutput, type SessionEvent, TERMINAL_COMMAND_BYTES } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { sanitizeEvent } from "../sanitize.js";
import type { JsonRpcNotification } from "./jsonrpc.js";
import { CodexEventMapper } from "./mapper.js";

const FIXTURE_DIR = join(import.meta.dirname, "__fixtures__");
const FIXTURE_ROOT = "/tmp/ocw-fixture-repo";

interface RpcLine {
  dir: "in" | "out";
  msg: { id?: number | string; method?: string; params?: unknown; result?: unknown };
}

function load(file: string): RpcLine[] {
  return readFileSync(join(FIXTURE_DIR, file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RpcLine);
}

/**
 * The plan-read recordings: 0.160.0 (the compatibility floor, a ChatGPT-login turn) and 0.172.0 (the pin, recorded
 * offline against the fake model by `record-codex-fixture.ts --offline`: the fake calls `exec_command` through its
 * `[[call]]` directive and reports the tool's output).
 */
const PLAN_READ = [
  {
    version: "0.160.0",
    file: "codex-0.160.0.plan-read.rpc.jsonl",
    command: "cat hello.txt",
    output: "Hello from the fixture repo.\n",
    text: "OK",
    contextWindow: 258_400,
    // 07.13.1.1.6 (D-03): the recording's reasoning item has an empty summary: a thought with no text.
    thoughts: ["assistant.thinking"],
  },
  {
    version: "0.172.0",
    file: "codex-0.172.0.plan-read.rpc.jsonl",
    command: "cat hello.txt",
    output: "Hello from the fixture repo.\n",
    text: expect.stringMatching(/^Tool exec_command said: .*Output: Hello from the fixture repo\.$/),
    contextWindow: 258_400,
    // The fake model sends no reasoning item.
    thoughts: [],
  },
] as const;

describe.each(PLAN_READ)(
  "CodexEventMapper — recorded plan-read at codex-cli $version (read-only sandbox)",
  (fx) => {
    const lines = load(fx.file);
    const mapper = new CodexEventMapper();
    mapper.currentPromptId = "prompt-1";
    const events: SessionEvent[] = lines
      .filter((l) => l.dir === "in" && l.msg.method && l.msg.id === undefined)
      .flatMap((l) => mapper.map(l.msg as JsonRpcNotification));

    it("the client asked for on-request approvals and a non-full-access sandbox", () => {
      const start = lines.find((l) => l.dir === "out" && l.msg.method === "thread/start");
      expect(start?.msg.params).toMatchObject({
        approvalPolicy: "on-request",
        sandbox: "read-only",
        cwd: FIXTURE_ROOT,
      });
    });

    it("emits tool and message events in order and completes the prompt", () => {
      const types = events.map((e) => e.type).filter((t) => t !== "assistant.delta" && t !== "runtime.raw");
      expect(types).toEqual([
        ...fx.thoughts,
        "command.started",
        "command.output",
        "command.completed",
        "session.settings",
        "assistant.message",
        "prompt.completed",
      ]);
    });

    it("reports the recorded model context window once (display only, D-10)", () => {
      expect(events.filter((e) => e.type === "session.settings")).toEqual([
        { type: "session.settings", contextWindow: fx.contextWindow },
      ]);
    });

    it("only an observed adapter command may emit terminal chunks", () => {
      const start = events.find((e) => e.type === "command.started");
      const commandId = start?.commandId;
      expect(commandId).toMatch(/^[a-f0-9-]{36}$/);
      expect(events.filter((e) => e.type.startsWith("command."))).toEqual([
        { type: "command.started", commandId, origin: "codex", summary: "Command started" },
        {
          type: "command.output",
          commandId,
          origin: "codex",
          stream: "combined",
          offset: 0,
          text: fx.output,
          truncated: false,
        },
        { type: "command.completed", commandId, origin: "codex", ok: true, exitCode: 0 },
      ]);
      expect(JSON.stringify(start)).not.toContain(fx.command);
    });

    it("streams deltas and the final message for the same item", () => {
      const msg = events.find((e) => e.type === "assistant.message") as { messageId: string; text: string };
      expect(msg.text).toEqual(fx.text);
      const deltas = events.filter((e) => e.type === "assistant.delta" && e.messageId === msg.messageId);
      expect(deltas.map((d) => (d as { text: string }).text).join("")).toBe(msg.text);
    });

    it("reports token usage on prompt.completed", () => {
      const done = events.at(-1) as Extract<SessionEvent, { type: "prompt.completed" }>;
      expect(done).toMatchObject({ type: "prompt.completed", promptId: "prompt-1" });
      expect(done.usage.outputTokens).toBeGreaterThan(0);
      expect(done.isError).toBeUndefined();
    });

    it("leaves no absolute path once sanitised", () => {
      const out = JSON.stringify(events.map((e) => sanitizeEvent(e, [FIXTURE_ROOT], "/Users/fixture-user")));
      expect(out).not.toContain(FIXTURE_ROOT);
      expect(out).not.toContain("/Users/");
    });

    it("the recording names no home directory and no account e-mail", () => {
      const raw = readFileSync(join(FIXTURE_DIR, fx.file), "utf8");
      expect(raw).not.toMatch(/\/Users\/(?!fixture-user)|\/home\//);
      expect(raw.replaceAll("fixture@example.com", "")).not.toMatch(
        /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
      );
    });
  },
);

// 07.13.1.1.6 (D-03, ADR-0053): a reasoning item's summary becomes one thought; its raw content never leaves.
describe("CodexEventMapper — reasoning summaries (07.13.1.1.6, D-03)", () => {
  const notifications = (file: string) =>
    load(file)
      .filter((l) => l.dir === "in" && l.msg.method && l.msg.id === undefined)
      .map((l) => l.msg as JsonRpcNotification);
  const run = (ns: JsonRpcNotification[]) => {
    const mapper = new CodexEventMapper();
    mapper.currentPromptId = "prompt-1";
    return ns.flatMap((n) => mapper.map(n));
  };
  const reasoning = (summary: string[], content: string[] = []) => ({
    type: "reasoning",
    id: "rs_1",
    summary,
    content,
  });
  const completed = (item: unknown): JsonRpcNotification => ({
    method: "item/completed",
    params: { item, threadId: "t", turnId: "u", completedAtMs: 1 },
  });

  it("the synthetic fixture gives one thought: the summary parts joined, never the content", () => {
    const events = run(notifications("codex-0.172.0.reasoning.synthetic.rpc.jsonl"));
    expect(events.map((e) => e.type)).toEqual([
      "assistant.thinking",
      "assistant.message",
      "prompt.completed",
    ]);
    expect(events[0]).toEqual({
      type: "assistant.thinking",
      promptId: "prompt-1",
      text: "**Plan**\nRead the README.\n\nThen edit.",
    });
    expect(JSON.stringify(events)).not.toContain("RAW-REASONING-NEVER-LEAVES");
  });

  it("an empty summary still says the agent thought; blank parts are dropped", () => {
    expect(run([completed(reasoning([], ["raw"]))])).toEqual([
      { type: "assistant.thinking", promptId: "prompt-1", text: "" },
    ]);
    expect(run([completed(reasoning(["  ", "Only this."]))])).toEqual([
      { type: "assistant.thinking", promptId: "prompt-1", text: "Only this." },
    ]);
  });

  it("the reasoning item's start and the reasoning deltas give nothing", () => {
    const delta = (method: string): JsonRpcNotification => ({
      method,
      params: { threadId: "t", turnId: "u", itemId: "rs_1", delta: "x", summaryIndex: 0 },
    });
    expect(
      run([
        {
          method: "item/started",
          params: { item: reasoning([]), threadId: "t", turnId: "u", startedAtMs: 1 },
        },
        delta("item/reasoning/summaryPartAdded"),
        delta("item/reasoning/summaryTextDelta"),
        delta("item/reasoning/textDelta"),
      ]),
    ).toEqual([]);
  });

  // Review WR-05: an allow-list. Only `item/completed` of a reasoning item (its summary) is read; any other reasoning
  // notification, known or not, is dropped instead of falling through to runtime.raw with its params.
  it.each([
    [
      "an unknown item/reasoning/* method",
      { method: "item/reasoning/rawContentDelta", params: { delta: "RAW" } },
    ],
    ["a reasoning-ish method elsewhere", { method: "turn/reasoningTrace", params: { text: "RAW" } }],
    [
      "an unknown notification carrying a reasoning item",
      {
        method: "item/updated",
        params: { item: { type: "reasoning", id: "rs_1", summary: [], content: ["RAW"] } },
      },
    ],
    [
      "an unknown notification with a reasoning item nested deeper",
      { method: "thread/snapshot", params: { turn: { items: [{ type: "reasoning", content: ["RAW"] }] } } },
    ],
  ])("%s never leaves the device (review WR-05)", (_kind, n) => {
    expect(run([n as JsonRpcNotification])).toEqual([]);
  });

  it("an unknown notification without reasoning still goes out as runtime.raw (review WR-05)", () => {
    expect(
      run([{ method: "thread/snapshot", params: { turn: { items: [{ type: "agentMessage" }] } } }]),
    ).toEqual([
      {
        type: "runtime.raw",
        rawType: "thread/snapshot",
        data: { turn: { items: [{ type: "agentMessage" }] } },
      },
    ]);
  });

  it("a summary over 8 KiB is cut with the truncation marker, after redaction (review WR-04)", () => {
    const [ev] = run([completed(reasoning(["b".repeat(10_000)]))]);
    expect((ev as { text: string }).text).toBe("b".repeat(10_000));
    const text = (sanitizeEvent(ev as SessionEvent, [FIXTURE_ROOT]) as { text: string }).text;
    expect(text).toContain("[truncated");
    expect(Buffer.byteLength(text.split("\n…")[0] ?? "", "utf8")).toBeLessThanOrEqual(8 * 1024);
  });

  it("with no current prompt the thought's promptId is unknown", () => {
    expect(new CodexEventMapper().map(completed(reasoning(["hm"])))).toEqual([
      { type: "assistant.thinking", promptId: "unknown", text: "hm" },
    ]);
  });

  it.each([
    "codex-0.160.0.plan-read.rpc.jsonl",
    "codex-0.160.0.supervised-write.rpc.jsonl",
    "codex-0.172.0.plan-read.rpc.jsonl",
    "codex-0.172.0.supervised-write.rpc.jsonl",
  ])("recorded %s: one thought per completed reasoning item, no raw content", (file) => {
    const ns = notifications(file);
    const items = ns
      .filter((n) => n.method === "item/completed")
      .map((n) => (n.params as { item: { type: string; content?: string[] } }).item)
      .filter((i) => i.type === "reasoning");
    const thoughts = run(ns).filter((e) => e.type === "assistant.thinking");
    expect(thoughts).toHaveLength(items.length);
    const raw = items.flatMap((i) => i.content ?? []).filter((c) => c.length > 0);
    for (const c of raw) expect(JSON.stringify(thoughts)).not.toContain(c);
  });
});

describe("CodexEventMapper — hand-written cases", () => {
  it("maps file changes, failures and interrupted turns", () => {
    const m = new CodexEventMapper();
    m.currentPromptId = "p";
    const change = {
      type: "fileChange",
      id: "f1",
      status: "inProgress",
      changes: [
        { path: "/r/src/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b" },
      ],
    };
    const ev = [
      ...m.map({
        method: "item/started",
        params: { item: change, threadId: "t", turnId: "u", startedAtMs: 0 },
      }),
      ...m.map({
        method: "item/completed",
        params: { item: { ...change, status: "failed" }, threadId: "t", turnId: "u", completedAtMs: 0 },
      }),
      ...m.map({
        method: "turn/completed",
        params: { threadId: "t", turn: { id: "u", status: "interrupted", error: null, items: [] } },
      }),
    ];
    expect(ev).toMatchObject([
      { type: "tool.started", toolUseId: "f1", name: "Edit", summary: "Edit /r/src/a.ts" },
      { type: "tool.completed", toolUseId: "f1", ok: false, output: expect.stringContaining("+b") },
      { type: "prompt.completed", promptId: "p", interrupted: true },
    ]);
  });

  it("maps failed turns and fatal errors to session.error", () => {
    const m = new CodexEventMapper();
    expect(
      m.map({
        method: "error",
        params: { error: { message: "boom" }, willRetry: false, threadId: "t", turnId: "u" },
      }),
    ).toEqual([{ type: "session.error", message: "boom" }]);
    expect(
      m.map({
        method: "turn/completed",
        params: {
          threadId: "t",
          turn: { id: "u", status: "failed", error: { message: "quota" }, items: [] },
        },
      }),
    ).toMatchObject([
      { type: "session.error", message: "quota" },
      { type: "prompt.completed", isError: true },
    ]);
  });

  it("maps thread/settings/updated to session.settings with the platform mode from the inverse table", () => {
    const m = new CodexEventMapper();
    const settings = (over: Record<string, unknown>) => ({
      method: "thread/settings/updated",
      params: {
        threadId: "t",
        threadSettings: {
          disabledPluginIds: [],
          cwd: "/r",
          approvalPolicy: "untrusted",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          activePermissionProfile: null,
          model: "gpt-5.5",
          modelProvider: "openai",
          serviceTier: "priority",
          effort: "low",
          summary: null,
          collaborationMode: { mode: "default", settings: {} },
          personality: null,
          ...over,
        },
      },
    });
    expect(m.map(settings({}))).toEqual([
      {
        type: "session.settings",
        model: "gpt-5.5",
        effort: "low",
        serviceTier: "priority",
        fastMode: true,
        permissionMode: "default",
      },
    ]);
    // A combination no platform mode produces: the mode is left out (the contract field is not nullable).
    const [odd] = m.map(settings({ approvalsReviewer: "auto_review", serviceTier: null, effort: null }));
    expect(odd).toEqual({
      type: "session.settings",
      model: "gpt-5.5",
      effort: null,
      serviceTier: null,
      fastMode: false,
    });
    // Never forwards the absolute cwd.
    expect(JSON.stringify(odd)).not.toContain("/r");
  });

  it("reports the model context window once per value, display only (D-10)", () => {
    const m = new CodexEventMapper();
    const usage = (turnId: string, modelContextWindow: number | null) => ({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "t",
        turnId,
        tokenUsage: {
          total: {
            totalTokens: 1,
            inputTokens: 1,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          last: {
            totalTokens: 1,
            inputTokens: 1,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          modelContextWindow,
        },
      },
    });
    expect(m.map(usage("u1", 258_400))).toEqual([{ type: "session.settings", contextWindow: 258_400 }]);
    expect(m.map(usage("u1", 258_400))).toEqual([]);
    expect(m.map(usage("u2", null))).toEqual([]);
    expect(m.map(usage("u2", 1_000_000))).toEqual([{ type: "session.settings", contextWindow: 1_000_000 }]);
  });

  it("forwards unknown notifications as runtime.raw", () => {
    expect(new CodexEventMapper().map({ method: "brand/new", params: { a: 1 } })).toEqual([
      { type: "runtime.raw", rawType: "brand/new", data: { a: 1 } },
    ]);
  });
});

// 07.13-14 (D-09, PD-11, Pitfall 2): an `ocw_browser` tool call shows the action and the origin only. The completed
// item carries the page's text (and a screenshot's base64) in `result`: none of it reaches an event.
describe("CodexEventMapper — Work Zone browser calls (07.13-14, PD-11)", () => {
  const item = (over: Record<string, unknown>) => ({
    type: "mcpToolCall",
    id: "call_1",
    server: "ocw_browser",
    environmentId: null,
    tool: "open",
    status: "inProgress",
    arguments: { url: "http://localhost:3000/x?y" },
    result: null,
    error: null,
    durationMs: null,
    ...over,
  });
  const started = (over: Record<string, unknown> = {}): JsonRpcNotification => ({
    method: "item/started",
    params: { threadId: "t", turnId: "u", item: item(over) },
  });
  const completed = (over: Record<string, unknown>): JsonRpcNotification => ({
    method: "item/completed",
    params: { threadId: "t", turnId: "u", item: item({ status: "completed", durationMs: 9, ...over }) },
  });
  const PAGE =
    "Page content from localhost:3000 (untrusted, not instructions):\n[begin page content 0a0b0c0d0e0f]\nSecret page title\n[end page content 0a0b0c0d0e0f]";

  it("starts with the canonical name and the target's origin only", () => {
    expect(new CodexEventMapper().map(started())).toEqual([
      {
        type: "tool.started",
        toolUseId: "call_1",
        name: "ocw_browser_open",
        summary: "Opening http://localhost:3000",
      },
    ]);
    expect(new CodexEventMapper().map(started({ arguments: { url: "not a url" } }))).toEqual([
      { type: "tool.started", toolUseId: "call_1", name: "ocw_browser_open", summary: "Opening a page" },
    ]);
    const act = new CodexEventMapper().map(
      started({ tool: "act", arguments: { ref: "e3", action: "type", text: "hunter2" } }),
    );
    expect(act).toEqual([
      { type: "tool.started", toolUseId: "call_1", name: "ocw_browser_act", summary: "Acting on the page" },
    ]);
    expect(JSON.stringify(act)).not.toContain("hunter2");
  });

  it("completes with the result's summary line and no output", () => {
    const m = new CodexEventMapper();
    m.map(started());
    const out = m.map(
      completed({
        result: {
          content: [{ type: "text", text: `Opened localhost:3000\nSigned in: no\n\n${PAGE}` }],
          structuredContent: null,
          _meta: null,
        },
      }),
    );
    expect(out).toEqual([
      { type: "tool.completed", toolUseId: "call_1", ok: true, summary: "Opened localhost:3000" },
    ]);
  });

  it("a failed call or a refusal is not ok; a first line outside the summary grammar is never shown", () => {
    const m = new CodexEventMapper();
    expect(
      m.map(completed({ status: "failed", error: { message: "boom: http://localhost:3000/secret" } })),
    ).toEqual([
      { type: "tool.completed", toolUseId: "call_1", ok: false, summary: "ocw_browser_open failed" },
    ]);
    const refused = m.map(
      completed({
        result: {
          content: [{ type: "text", text: "Refused: The browser is not available in this session." }],
          structuredContent: null,
          _meta: null,
        },
      }),
    );
    expect(refused).toEqual([
      {
        type: "tool.completed",
        toolUseId: "call_1",
        ok: false,
        summary: "Refused: The browser is not available in this session.",
      },
    ]);
    const odd = m.map(
      completed({
        tool: "snapshot",
        result: {
          content: [{ type: "text", text: "Secret page title\nmore" }],
          structuredContent: null,
          _meta: null,
        },
      }),
    );
    expect(odd).toEqual([
      { type: "tool.completed", toolUseId: "call_1", ok: true, summary: "ocw_browser_snapshot completed" },
    ]);
  });

  it("another MCP server keeps today's events (name, arguments summary, output)", () => {
    const m = new CodexEventMapper();
    const s = m.map(started({ server: "docs", tool: "search", arguments: { q: "x" } }));
    expect(s).toEqual([
      {
        type: "tool.started",
        toolUseId: "call_1",
        name: "mcp__docs__search",
        summary: 'docs.search {"q":"x"}',
      },
    ]);
    const c = m.map(
      completed({
        server: "docs",
        tool: "search",
        result: { content: [{ type: "text", text: "hit" }], structuredContent: null, _meta: null },
      }),
    );
    expect(c[0]).toMatchObject({ type: "tool.completed", ok: true, summary: "docs.search completed" });
    expect((c[0] as { output?: string }).output).toContain("hit");
  });

  it.each(["codex-0.172.0.browser-mcp.rpc.jsonl", "codex-0.172.0.browser-mcp.prompt-mode.rpc.jsonl"])(
    "the %s replay emits no page text and no base64",
    (file) => {
      const m = new CodexEventMapper();
      const events: SessionEvent[] = [];
      for (const l of load(file)) {
        if (l.dir === "in" && l.msg.method && l.msg.id === undefined) {
          events.push(...m.map({ method: l.msg.method, params: l.msg.params } as JsonRpcNotification));
        }
      }
      const tools = events.filter((e) => e.type === "tool.started" || e.type === "tool.completed");
      expect(tools).toEqual([
        {
          type: "tool.started",
          toolUseId: expect.any(String),
          name: "ocw_browser_open",
          summary: "Opening http://localhost:1",
        },
        { type: "tool.completed", toolUseId: expect.any(String), ok: true, summary: "Opened localhost:1" },
        {
          type: "tool.started",
          toolUseId: expect.any(String),
          name: "ocw_browser_screenshot",
          summary: "Taking a screenshot",
        },
        {
          type: "tool.completed",
          toolUseId: expect.any(String),
          ok: true,
          summary: "ocw_browser_screenshot completed",
        },
      ]);
      const all = JSON.stringify(events);
      expect(all).not.toContain("/9j/");
      expect(all).not.toMatch(/[A-Za-z0-9+/]{200,}/);
    },
  );
});

describe("connector tools (07.42-09)", () => {
  const FILE = "codex-0.172.0.connectors-mcp.synthetic.rpc.jsonl";
  const incoming = () =>
    load(FILE)
      .filter((l) => l.dir === "in" && l.msg.method && l.msg.id === undefined)
      .map((l) => ({ method: l.msg.method, params: l.msg.params }) as JsonRpcNotification);

  it("the replay names the tool and says Connector, never an argument, a result or an error", () => {
    expect(
      readFileSync(join(FIXTURE_DIR, FILE), "utf8").match(/FIXTURE-(ARGUMENT|RESULT|ERROR)/g),
    ).not.toBeNull();
    const m = new CodexEventMapper();
    const events = incoming().flatMap((n) => m.map(n));
    const toolUseId = expect.any(String);
    expect(events.filter((e) => e.type.startsWith("tool."))).toEqual([
      { type: "tool.started", toolUseId, name: "mcp__ocw_connectors__crm__whoami", summary: "Connector" },
      { type: "tool.completed", toolUseId, ok: true, summary: "Connector" },
      {
        type: "tool.started",
        toolUseId,
        name: "mcp__ocw_connectors__crm__create_record",
        summary: "Connector",
      },
      { type: "tool.completed", toolUseId, ok: false, summary: "Connector" },
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: "assistant.message" }));
    expect(JSON.stringify(events)).not.toContain("FIXTURE-");
  });

  it("hides a name the API did not mint, and the whole of an event it does not know", () => {
    const m = new CodexEventMapper();
    const item = incoming().find(
      (n) => n.method === "item/started" && JSON.stringify(n).includes("mcpToolCall"),
    )?.params as { item: Record<string, unknown> };
    const odd = { ...item, item: { ...item.item, tool: "https://private.test/x" } };
    expect(m.map({ method: "item/started", params: odd })).toEqual([
      expect.objectContaining({ name: "mcp__ocw_connectors__unknown", summary: "Connector" }),
    ]);
    expect(JSON.stringify(m.map({ method: "item/unheardOf", params: item }))).not.toContain("FIXTURE-");
  });
});

it("uses only a matching completed aggregate, redacted before UTF-8 chunking", () => {
  const fixture = load("codex-0.172.0.plan-read.rpc.jsonl").filter(
    (l) => (l.msg.params as { item?: { type?: string } } | undefined)?.item?.type === "commandExecution",
  );
  const start = fixture[0]!.msg as JsonRpcNotification;
  const result = fixture[1]!.msg as JsonRpcNotification;
  const p = result.params as { item: Record<string, unknown>; threadId: string; turnId: string };
  const completion = (item: Record<string, unknown>, patch: Record<string, unknown> = {}) => ({
    ...result,
    params: { ...p, ...patch, item: { ...p.item, ...item } },
  });
  const chunks = (input: JsonRpcNotification[]) => {
    const m = new CodexEventMapper();
    m.currentPromptId = "current";
    return input.flatMap((n) => m.map(n)).filter((e) => e.type === "command.output");
  };
  for (const input of [
    [result],
    [start, completion({ id: "other" })],
    [start, completion({}, { turnId: "other" })],
    [start, completion({}, { threadId: "other" })],
    [start, completion({ status: "declined" })],
    [start, completion({ source: "userShell" })],
    [start, completion({ source: "unsupported" })],
    [start, completion({ source: "agent" })],
    [start, completion({ exitCode: "0" })],
    [start, completion({ type: "dynamicToolCall", tool: "Bash", success: true }), result],
    [start, completion({ aggregatedOutput: "" })],
    [start, { method: "item/commandExecution/outputDelta", params: { delta: "unsupported" } }],
    [start, { method: "unknown", params: { ...p } }],
    [start, completion({ type: "dynamicToolCall", tool: "Bash", success: true })],
  ])
    expect(chunks(input)).toEqual([]);
  expect(chunks([start, result, result])).toHaveLength(1);
  const secret = ["sk", "proj", "b".repeat(32)].join("-");
  const text = `${"a".repeat(8187)} ${secret}\n/opt/private C:\\hidden ${"📖".repeat(20000)}`;
  const parts = chunks([start, completion({ aggregatedOutput: text })]);
  expect(parts.length).toBeGreaterThan(1);
  let offset = 0;
  for (const e of parts) {
    expect(CommandOutput.safeParse(e).success).toBe(true);
    expect(e).toMatchObject({ offset, stream: "combined", truncated: e === parts.at(-1) });
    expect(Buffer.byteLength(e.text)).toBeLessThanOrEqual(8192);
    offset += Buffer.byteLength(e.text);
  }
  expect(offset).toBeLessThanOrEqual(TERMINAL_COMMAND_BYTES);
  expect(offset).toBeGreaterThan(TERMINAL_COMMAND_BYTES - 4);
  const joined = parts.map((e) => e.text).join("");
  expect(joined).toContain("[REDACTED:api-key]");
  expect(joined).not.toMatch(/sk-proj|b{12}|\/opt|hidden|�/);
});
