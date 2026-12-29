/**
 * `ocw_watch_report` (ADR-0157): the one answer of a watch's run, driven through the registered tool and a real Agent
 * Channel client against the fake API, then through the bridge: a check that reported, or found nothing, is silent.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mirror from "./agent-channel-protocol.js";
import {
  AgentAutomationRunEvent,
  type CellAgent,
  type CellProvider,
  type CellSnapshot,
  WATCH_REPORT_LIMITS,
  WATCH_REPORT_SENTENCES,
} from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { createBridge, type OpenClawPort, type TurnRun } from "./bridge.js";
import { type MappedMention, mapAutomationRun, openClawAgentIdFor } from "./mention-mapper.js";
import { planReconcile } from "./reconciler.js";
import {
  FAKE_ERROR_CANARY,
  type FakeAgentChannelApi,
  startFakeAgentChannelApi,
} from "./testing/fake-agent-channel-api.js";
import { createToolGuard, type TaskTurnOutcome } from "./tool-guard.js";
import { createWatchReportTool, WATCH_REPORT_TOOL_SENTENCES } from "./watch-report-tool.js";

const BOT = "0199a6f0-0000-7000-8000-00000000a157";
const CHAT = "0199a6f0-0000-7000-8000-00000000c157";
const EVENT = "0199a6f0-0000-7000-8000-00000000e157";
const SESSION = `agent:${openClawAgentIdFor(BOT)}:ocw:direct:${CHAT}`;
const TOOL = "ocw_watch_report";
const SIDE = { untrustedOutput: false, sideEffecting: true };
const READ = { untrustedOutput: true, sideEffecting: false };
const ITEM = { key: "msg-1", title: "Invoice 1042", reason: "Due tomorrow and unpaid", urgent: true };
const TURN = {
  tools: ["ocw_connector_call", TOOL],
  toolFlags: { ocw_connector_call: READ, [TOOL]: SIDE },
  memory: [],
  now: null,
  maxToolCalls: 1,
  maxWebCalls: 5,
};

let api: FakeAgentChannelApi;
let logs: string[];
const client = () =>
  createAgentChannelClient({
    apiUrl: api.url,
    token: () => api.token,
    backoff: { baseMs: 5, maxMs: 20 },
  });
beforeEach(async () => {
  api = await startFakeAgentChannelApi({ agents: [], providers: [] });
  logs = [];
});
afterEach(() => api.close());

function setup(tools = TURN.tools) {
  const real = client();
  const guard = createToolGuard({ client: () => real });
  const ctx = { sessionKey: SESSION, agentId: openClawAgentIdFor(BOT) };
  const log = (m: string) => logs.push(m);
  const tool = createWatchReportTool({ guard, client: () => real, logger: { info: log, warn: log } }, ctx);
  const turn = { ...TURN, tools } as never;
  // A watch has always read outside content by the time it reports.
  const begin = () =>
    guard.beginTurn(SESSION, { eventId: EVENT, agentId: BOT, turn, conversationId: CHAT, tainted: true });
  const call = async (params: unknown) => {
    const r = await tool.execute("tc-1", params as never);
    return { text: (r.content[0] as { text: string }).text, details: r.details };
  };
  return { guard, begin, call, ctx };
}

describe("the tool", () => {
  it("posts only the turn's ids and the report, after outside content and with the turn's calls used up", async () => {
    const { guard, begin, call, ctx } = setup();
    begin();
    const t = guard.activeTurn(SESSION);
    if (!t) throw new Error("no turn");
    t.calls = 1;
    const params = { items: [ITEM] };
    expect(await guard.beforeToolCall({ toolName: TOOL, toolCallId: "tc-1", params }, ctx)).not.toMatchObject(
      { block: true },
    );
    const r = await call(params);
    expect(api.watchReports).toEqual([{ eventId: EVENT, agentId: BOT, items: [ITEM], unavailable: [] }]);
    expect(r).toEqual({
      text: WATCH_REPORT_TOOL_SENTENCES.taken({ told: 1, held: 0, known: 0 }),
      details: { ok: true },
    });
    expect(guard.activeTurn(SESSION)?.task?.reported).toBe(true);
    // Ids and counts only: what a mail said never reaches the logs.
    expect(logs.join("\n")).not.toContain("Invoice");
  });

  it("cuts a long text instead of losing the check, and takes nothing found", async () => {
    const { begin, call } = setup();
    begin();
    await call({ items: [{ ...ITEM, title: "t".repeat(900), reason: "r".repeat(900) }], summary: "" });
    await call({ items: [], unavailable: [{ service: "Gmail", fix: "f".repeat(900) }] });
    await call({
      items: [
        { ...ITEM, status: "" },
        { ...ITEM, key: "k2", status: "s".repeat(900) },
      ],
    });
    const statuses = (api.watchReports[2] as { items: { status?: string }[] }).items.map((i) => i.status);
    expect(statuses).toEqual([undefined, "s".repeat(WATCH_REPORT_LIMITS.statusMax)]);
    const [long, none] = api.watchReports as { items: { title: string; reason: string }[] }[];
    expect(long?.items[0]?.title).toHaveLength(WATCH_REPORT_LIMITS.titleMax);
    expect(long?.items[0]?.reason).toHaveLength(WATCH_REPORT_LIMITS.reasonMax);
    expect(long).not.toHaveProperty("summary");
    expect(none).toMatchObject({ items: [], unavailable: [{ service: "Gmail" }] });
  });

  it("refuses another shape, another turn and an extra key without a request", async () => {
    const other = setup(["ocw_connector_call"]);
    expect((await other.call({ items: [] })).text).toBe(WATCH_REPORT_TOOL_SENTENCES.no_turn);
    other.begin();
    expect((await other.call({ items: [] })).text).toBe(WATCH_REPORT_SENTENCES.not_in_turn);
    const { begin, call } = setup();
    begin();
    for (const params of [
      {},
      { items: [{ title: "No key" }] },
      { items: [], conversationId: CHAT },
      { items: Array.from({ length: WATCH_REPORT_LIMITS.itemsMax + 1 }, () => ITEM) },
    ])
      expect((await call(params)).text).toBe(WATCH_REPORT_TOOL_SENTENCES.bad_params);
    expect(api.watchReports).toEqual([]);
  });

  it("a refusal reads as its fixed sentence; a failure never shows the API's body and does not count as reported", async () => {
    const { guard, begin, call } = setup();
    begin();
    api.watchReport = { status: 503 };
    const down = await call({ items: [ITEM] });
    expect(down.text).toBe(WATCH_REPORT_TOOL_SENTENCES.unreachable);
    expect(JSON.stringify(down)).not.toContain(FAKE_ERROR_CANARY);
    expect(guard.activeTurn(SESSION)?.task?.reported).toBeUndefined();
    api.watchReport = { answer: { ok: false, code: "already_reported", sentence: "other words" } };
    expect((await call({ items: [ITEM] })).text).toBe(WATCH_REPORT_SENTENCES.already_reported);
    expect(guard.activeTurn(SESSION)?.task?.reported).toBe(true);
  });
});

const AGENT: CellAgent = {
  id: BOT,
  handle: "nova",
  displayName: "Nova",
  avatarUrl: null,
  description: null,
  instructions: "",
  status: "ready",
  modelRef: "fake/mock-1",
  model: { provider: "mock", providerId: "fake", id: "mock-1" },
  capabilities: { tools: TURN.tools },
};
const PROVIDER = {
  id: "fake",
  kind: "mock",
  api: "openai-completions",
  baseUrl: "http://fake-model:18999/v1",
  apiKey: "mock-key-not-secret",
  models: ["mock-1"],
} satisfies CellProvider;
const ANA = { kind: "user" as const, id: "u-ana", displayName: "Ana" };
const runEvent = (n: number, watch: Record<string, unknown> = {}) => ({
  eventId: `evt-watch-${n}`,
  seq: n,
  type: "agent.automation_run.v1",
  organizationId: "cell-1",
  cellId: "cell-1",
  agent: { id: BOT, handle: "nova", displayName: "Nova" },
  conversation: { id: CHAT, kind: "agent_chat", name: null },
  thread: { rootMessageId: "msg-card" },
  message: {
    id: "msg-card",
    text: "Scheduled run.",
    createdAt: "2026-12-29T09:00:00.000Z",
    author: ANA,
    mentions: [{ kind: "agent", id: BOT }],
  },
  threadHistory: [],
  roster: [{ ...ANA, role: "owner" }],
  turn: TURN,
  automationRun: {
    automationId: "auto-1",
    runId: `run-${n}`,
    name: "Correo",
    trigger: "schedule",
    instructions: "Avísame de facturas.",
    inbound: null,
    watch: { kind: "check", since: "2026-12-29T08:00:00.000Z", alertsLeft: 3, summary: true, ...watch },
  },
});
const mapped = (n: number, watch: Record<string, unknown> = {}): MappedMention =>
  mapAutomationRun(AgentAutomationRunEvent.parse(runEvent(n, watch)), AGENT);
const orderOf = (m: MappedMention) =>
  String((m.contextBlocks[0]?.payload as { text?: string } | undefined)?.text);

describe("a watch's run", () => {
  it("tells the agent what is new to look for, to look only, and to end with the report", () => {
    const check = orderOf(mapped(1));
    expect(check).toContain("Avísame de facturas.");
    expect(check).toContain("new since 2026-12-29T08:00:00.000Z");
    expect(check).toContain("Never answer, send or change anything");
    expect(check).toContain("The rest waits for the summary.");
    expect(orderOf(mapped(1, { alertsLeft: 0 }))).toContain("No alerts are left today");
    expect(orderOf(mapped(1, { summary: false }))).toContain("There is no summary");
    expect(orderOf(mapped(1, { kind: "summary" }))).toContain("the day's summary");
  });

  it("runs each check in its own session, so one check's mail is not in the next", () => {
    const [a, b] = [mapped(1), mapped(2)];
    expect([a.sessionThreadId, b.sessionThreadId]).toEqual(["run-1", "run-2"]);
    expect(b.target).toBe(a.target);
  });

  it("posts nothing the model writes: reported is done, not reported is a failed run without a message", async () => {
    const outcome = (reported?: true): TaskTurnOutcome => ({
      started: false,
      continued: false,
      finished: false,
      quiet: false,
      ...(reported ? { reported } : {}),
    });
    const script: { texts: string[]; run: TurnRun }[] = [
      { texts: ["SECRET mail text"], run: { task: outcome(true), ran: true } },
      { texts: [], run: { task: outcome(true), ran: true } },
      { texts: ["SECRET, never reported"], run: { task: outcome(), ran: true } },
    ];
    const dispatched: string[] = [];
    const port: OpenClawPort = {
      async dispatchMention(m, deliver) {
        dispatched.push(m.eventId);
        const next = script.shift();
        if (!next) throw new Error("not scripted");
        for (const t of next.texts) await deliver(t);
        return next.run;
      },
      async reconcile(cell: CellSnapshot) {
        const plan = planReconcile({}, cell);
        return { changed: plan.changed, results: plan.results };
      },
    };
    const log = (m: string) => logs.push(m);
    const bridge = createBridge({
      client: client(),
      port,
      signal: new AbortController().signal,
      log: { info: log, warn: log, error: log },
      typingIntervalMs: 50,
      retryDelayMs: 5,
      dispatchAttempts: 1,
    });
    // An agent that cannot run (no provider here) does not say so in the chat at every check.
    api.updateCell({ agents: [structuredClone(AGENT)] });
    await bridge.refreshCell();
    await bridge.handleFrame({ seq: 9, type: "agent.automation_run.v1", data: runEvent(9) });
    expect(dispatched).toEqual([]);
    api.updateCell({ providers: [PROVIDER] });
    await bridge.refreshCell();
    for (const n of [1, 2, 3])
      await bridge.handleFrame({ seq: n, type: "agent.automation_run.v1", data: runEvent(n) });
    expect(dispatched, logs.join("\n")).toEqual(["evt-watch-1", "evt-watch-2", "evt-watch-3"]);
    expect(api.messages).toEqual([]);
    expect(logs.join("\n")).not.toContain("SECRET");
  });
});

describe("parity with packages/contracts (ADR-0157)", () => {
  const contracts = (file: string) =>
    import(new URL(`../../../packages/contracts/src/${file}.ts`, import.meta.url).href);

  it("the name, flags, words and limits are the contracts'", async () => {
    const [reports, automations, caps] = await Promise.all(
      ["watch-reports", "automations", "bot-capabilities"].map(contracts),
    );
    expect(TOOL).toBe(caps.BUILTIN_TOOLS.watchReport);
    expect(mirror.WATCH_REPORT_FLAGS).toEqual(reports.WATCH_REPORT_FLAGS);
    expect(mirror.WATCH_REPORT_TOOL_DESCRIPTION).toBe(reports.WATCH_REPORT_TOOL_DESCRIPTION);
    expect(mirror.WATCH_REPORT_SENTENCES).toEqual(reports.WATCH_REPORT_SENTENCES);
    expect(mirror.WatchReportRefusal.options).toEqual(reports.WatchReportRefusal.options);
    expect(automations.WATCH_LIMITS).toMatchObject(mirror.WATCH_REPORT_LIMITS);
  });

  it("both copies take and refuse the same changes of an app's review", async () => {
    const { AppReviewChange } = await contracts("app-review");
    for (const [change, ok] of [
      [{ tellAt: "07:30", perNight: 10, runtime: "codex" }, true],
      [{ tellAt: "24:00" }, false],
      [{ perNight: 0 }, false],
      [{ perNight: 11 }, false],
      [{ runtime: "opencode" }, false],
      [{ projectId: BOT }, false],
    ] as const)
      for (const schema of [mirror.AppReviewChange, AppReviewChange])
        expect(schema.safeParse(change).success, JSON.stringify(change)).toBe(ok);
  });

  it("both copies take and refuse the same reports, settings and changes", async () => {
    const { AgentChannelWatchReport } = await contracts("watch-reports");
    const { changesOnlyWatch, AutomationWatchChange } = await contracts("automations");
    const ids = { eventId: EVENT, agentId: BOT };
    const max = WATCH_REPORT_LIMITS;
    for (const [body, ok] of [
      [{ ...ids, items: [ITEM], unavailable: [] }, true],
      [{ ...ids, items: [{ ...ITEM, status: "Cancelled" }], unavailable: [] }, true],
      [{ ...ids, items: [{ ...ITEM, status: "s".repeat(max.statusMax + 1) }], unavailable: [] }, false],
      [
        { ...ids, items: [], summary: "Two things.", unavailable: [{ service: "Gmail", fix: "Sign in." }] },
        true,
      ],
      [{ ...ids, items: [{ ...ITEM, title: "t".repeat(max.titleMax + 1) }], unavailable: [] }, false],
      [{ ...ids, items: [{ ...ITEM, link: "https://x" }], unavailable: [] }, false],
      [{ ...ids, items: Array(max.itemsMax + 1).fill(ITEM), unavailable: [] }, false],
      [{ ...ids, items: [], unavailable: [], userId: BOT }, false],
    ] as const)
      for (const schema of [mirror.AgentChannelWatchReport, AgentChannelWatchReport])
        expect(schema.safeParse(body).success, JSON.stringify(body).slice(0, 200)).toBe(ok);
    for (const [watch, ok] of [
      [{ alertsPerDay: 2 }, true],
      [{ quiet: null, summaryAt: null }, true],
      [{ quiet: { from: "21:00", to: "08:00" } }, true],
      [{ alertsPerDay: max.alertsPerDayMax + 1 }, false],
      [{ summaryAt: "24:00" }, false],
      [{ sources: ["mail"] }, false],
    ] as const)
      for (const schema of [mirror.AutomationWatchSettings, AutomationWatchChange])
        expect(schema.safeParse(watch).success, JSON.stringify(watch)).toBe(ok);
    for (const [change, ok] of [
      [{ action: "pause" }, true],
      [{ action: "update", watch: { alertsPerDay: 1 } }, true],
      [{ action: "update", watch: { alertsPerDay: 1 }, instructions: "x" }, false],
      [{ action: "update", watch: { alertsPerDay: 1 }, name: "x" }, false],
      [{ action: "update", appReview: { perNight: 1 } }, true],
      [{ action: "update", appReview: { perNight: 1 }, instructions: "x" }, false],
      [{ action: "update", instructions: "x" }, false],
      [{ action: "resume" }, false],
      [{ action: "run" }, false],
      [{ action: "list" }, false],
    ] as const)
      for (const only of [mirror.changesOnlyWatch, changesOnlyWatch])
        expect(only(change), JSON.stringify(change)).toBe(ok);
  });
});
