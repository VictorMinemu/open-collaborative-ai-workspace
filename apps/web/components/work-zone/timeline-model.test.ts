import type { SessionEvent, WorkApproval, WorkPrompt } from "@ocw/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { LiveSession } from "@/lib/use-live-session";
import { buildItems, type Item } from "./event-stream";
import { projectTurn } from "./stream-modes";
import { ThoughtLine } from "./thought-line";
import {
  buildTurnView,
  connectorCalls,
  foldEarlier,
  liveTurnId,
  looseEntries,
  looseSteering,
  oldestWaiting,
  QUEUED_SHOWN,
  queuedPrompts,
  queuePositionLabel,
  type SegmentEntry,
  STEER_MARK_TEXT,
  STEER_WAITING_TOOLTIP,
  segmentLabel,
  showAllQueuedLabel,
  workingLabel,
  workSummary,
} from "./timeline-model";
import { groupTurns, type Turn } from "./turn-summary";

/**
 * 07.13.1.1.6 (D-02, D-03, D-04): the pure model of the Work Zone timeline. A turn reduces to segments (split at each
 * joined steer), each of notes and work groups with a summary in words; a running turn has one live block.
 */

const P1 = "00000000-0000-4000-8000-000000000001";
const P2 = "00000000-0000-4000-8000-000000000002";
const P3 = "00000000-0000-4000-8000-000000000003";
const T0 = Date.parse("2026-12-04T10:00:00.000Z");
const zero = { inputTokens: 0, outputTokens: 0 };

/** Event `i` happens `i` seconds after T0, so durations are easy to read. */
function live(
  events: SessionEvent[],
  prompts: WorkPrompt[] = [],
  approvals: WorkApproval[] = [],
): LiveSession {
  return {
    session: {} as LiveSession["session"],
    prompts,
    approvals,
    events: events.map((event, i) => ({
      seq: i + 1,
      at: new Date(T0 + (i + 1) * 1000).toISOString(),
      event,
    })),
    streaming: {},
    changes: null,
    lastSeq: events.length,
  };
}

const prompt = (id: string, over: Partial<WorkPrompt> = {}): WorkPrompt =>
  ({
    id,
    status: "running",
    body: id,
    position: 0,
    createdAt: new Date(T0).toISOString(),
    dispatchedAt: null,
    completedAt: null,
    attachments: [],
    authorAgent: null,
    steeredInto: null,
    ...over,
  }) as WorkPrompt;

const approval = (id: string, status: WorkApproval["status"]): WorkApproval =>
  ({ id, status, decision: status === "approved" ? "once" : null }) as unknown as WorkApproval;

/** Plan 01 adds `assistant.thinking` to the contract in the same wave; read structurally until then. */
const thought = (text: string, promptId = P1) =>
  ({ type: "assistant.thinking", promptId, text }) as unknown as SessionEvent;
const started = (promptId = P1, over: object = {}) =>
  ({ type: "prompt.started", promptId, ...over }) as SessionEvent;
const toolStart = (id: string, name: string): SessionEvent => ({
  type: "tool.started",
  toolUseId: id,
  name,
  summary: `${name} ${id}`,
});
const toolDone = (id: string): SessionEvent => ({
  type: "tool.completed",
  toolUseId: id,
  ok: true,
  summary: "ok",
});
const note = (id: string, text: string): SessionEvent => ({ type: "assistant.message", messageId: id, text });
const ask = (approvalId: string, tool = "Write"): SessionEvent =>
  ({ type: "approval.requested", approvalId, tool, summary: `${tool} b.ts` }) as SessionEvent;
const completed = (promptId = P1, over: object = {}) =>
  ({
    type: "prompt.completed",
    promptId,
    usage: { inputTokens: 10, outputTokens: 5 },
    ...over,
  }) as SessionEvent;
const steered = (promptId = P2, intoPromptId = P1): SessionEvent => ({
  type: "prompt.steered",
  promptId,
  intoPromptId,
});

function turnOf(events: SessionEvent[], prompts: WorkPrompt[], approvals: WorkApproval[] = []): Turn {
  const turns = groupTurns(buildItems(live(events, prompts, approvals)), prompts);
  const turn = turns.find((t) => t.promptId === P1) ?? turns.find((t) => t.promptId !== null);
  if (!turn) throw new Error("no turn");
  return turn;
}

/** What an entry is, in one short word, so a segment reads as a list. */
const shape = (e: SegmentEntry): string => {
  if (e.kind === "group") return `group(${e.members.map(kindName).join(",")})`;
  if (e.kind === "thought") return `thought(${e.text.replaceAll("\n\n", "|")})${e.live ? "*" : ""}`;
  if (e.kind === "earlier") return `earlier(${e.entries.length})`;
  return kindName(e.item);
};
const kindName = (i: Item): string =>
  i.kind === "tool" ? i.name : i.kind === "approval" ? `approval:${i.approval?.status ?? "?"}` : i.kind;

describe("workSummary", () => {
  it("says what the work did, in words, by kind of tool", () => {
    const names = [
      "Read",
      "Read",
      "Read",
      "Read",
      "Bash",
      "Bash",
      "Bash",
      "WebSearch",
      "WebSearch",
      "WebSearch",
    ];
    expect(workSummary(names)).toBe("Read 4 files, ran 3 commands, searched the web 3 times");
  });

  it.each([
    [["Read"], "Read 1 file"],
    [["Write", "Edit"], "Edited 2 files"],
    [["Grep"], "Searched the code once"],
    [["Glob", "grep"], "Searched the code 2 times"],
    [["WebFetch", "WebFetch"], "Fetched 2 pages"],
    [["WebSearch"], "Searched the web once"],
    [["ocw_browser_open"], "Used the browser once"],
    [["ocw_browser_open", "ocw_browser_click"], "Used the browser 2 times"],
    [["TodoWrite"], "Updated the plan"],
    [["TodoWrite", "TodoWrite"], "Updated the plan 2 times"],
    [["Task"], "Ran 1 subagent"],
    [["Task", "Agent"], "Ran 2 subagents"],
    [["ocw_session_rename"], "Updated the session"],
    [["commandExecution"], "Ran 1 command"],
    [["fileChange", "apply_patch"], "Edited 2 files"],
    [["mcp__x__y", "Read"], "Read 1 file, used 1 other tool"],
    [["mcp__x__y"], "Used 1 tool"],
    [["mcp__x__y", "mcp__x__z"], "Used 2 tools"],
    [["Readme"], "Used 1 tool"],
    [[], ""],
  ])("%j → %s", (names, text) => {
    expect(workSummary(names)).toBe(text);
  });
});

describe("buildTurnView › work groups", () => {
  const doneEvents: SessionEvent[] = [
    started(),
    note("m1", "Looking at the code"),
    thought("Plan the change"),
    toolStart("t1", "Read"),
    toolDone("t1"),
    ask("a1"),
    toolStart("t2", "Write"),
    toolDone("t2"),
    note("m2", "Done."),
    completed(),
  ];

  it("a done turn is one worked segment: its thought, then one group of tools and resolved approvals; its notes stay visible", () => {
    const turn = turnOf(doneEvents, [prompt(P1, { status: "completed" })], [approval("a1", "approved")]);
    const view = buildTurnView(turn, []);
    expect(view.segments).toHaveLength(1);
    const [seg] = view.segments;
    expect(seg).toMatchObject({
      label: "worked",
      done: true,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
    });
    expect(seg?.entries.map(shape)).toEqual([
      "thought(Plan the change)",
      "group(Read,approval:approved,Write)",
    ]);
    // Review IN-06 (D-04): assistant text between tool runs stays visible below the fold, never inside it.
    expect(seg?.pinned.map((i) => (i.kind === "assistant" ? i.text : i.kind))).toEqual([
      "Looking at the code",
    ]);
    const group = seg?.entries[1];
    if (group?.kind !== "group") throw new Error("expected a group");
    expect(group.tools.map((t) => t.name)).toEqual(["Read", "Write"]);
    expect(group.summary).toBe("Read 1 file, edited 1 file");
    expect(group.liveTool).toBeNull();
    expect(group.key).toBe(`g-${group.members[0]?.key}`);
    expect(view).toMatchObject({ live: null, steers: [], waiting: [], mark: null });
    expect(turn.finalMessage?.text).toBe("Done.");
  });

  const entriesOf = (events: SessionEvent[], running?: boolean) =>
    buildTurnView(turnOf(events, [prompt(P1)]), [], running).segments[0]?.entries ?? [];

  it("thoughts are rows of their own in their real order, and consecutive ones are one", () => {
    const events = [
      started(),
      thought("One"),
      thought("Two"),
      toolStart("t1", "Read"),
      toolDone("t1"),
      thought("Three"),
      toolStart("t2", "Bash"),
      toolDone("t2"),
      completed(),
    ];
    expect(entriesOf(events).map(shape)).toEqual([
      "thought(One|Two)",
      "group(Read)",
      "thought(Three)",
      "group(Bash)",
    ]);
  });

  it("a thought without text adds no row and never splits the tools around it", () => {
    const events = [
      started(),
      thought(""),
      toolStart("t1", "Read"),
      toolDone("t1"),
      thought("  "),
      toolStart("t2", "Bash"),
      toolDone("t2"),
      thought(""),
      note("m1", "Answer"),
      completed(),
    ];
    expect(entriesOf(events).map(shape)).toEqual(["group(Read,Bash)"]);
  });

  it("only the thought the running turn ends with is live, with or without text", () => {
    const read = [started(), toolStart("t1", "Read"), toolDone("t1")];
    expect(entriesOf([...read, thought("Now what")]).map(shape)).toEqual([
      "group(Read)",
      "thought(Now what)*",
    ]);
    expect(entriesOf([...read, thought("")]).map(shape)).toEqual(["group(Read)", "thought()*"]);
    expect(entriesOf([...read, thought("")], false).map(shape)).toEqual(["group(Read)"]);
    const view = buildTurnView(turnOf([...read, thought("Now what")], [prompt(P1)]), []);
    // The finished tool came before the thought, so it stays above it and is not repeated below.
    expect(view.live?.tool).toBeNull();
  });

  it("a group says how many of its steps failed, live too", () => {
    const failed = (id: string): SessionEvent => ({
      type: "tool.completed",
      toolUseId: id,
      ok: false,
      summary: "private-reason",
    });
    const events = [
      started(),
      toolStart("t1", "Bash"),
      failed("t1"),
      toolStart("t2", "Bash"),
      toolDone("t2"),
      toolStart("t3", "Bash"),
    ];
    const [group] = entriesOf(events);
    expect(group).toMatchObject({
      summary: "Ran 3 commands · 1 failed",
      earlierSummary: "Ran 2 commands · 1 failed",
    });
    expect(JSON.stringify(group)).not.toContain("private-");
  });

  it("folds the earlier part of a long run, keeps the latest steps and says what it holds", () => {
    const steps = Array.from({ length: 20 }, (_, n) => [
      thought(`Thought ${n}`),
      toolStart(`t${n}`, "Read"),
      { ...toolDone(`t${n}`), ok: n !== 3 } as SessionEvent,
    ]).flat();
    const folded = foldEarlier(entriesOf([started(), ...steps, completed()]));
    expect(folded).toHaveLength(7);
    expect(folded[0]).toMatchObject({ kind: "earlier", summary: "Earlier: read 17 files · 1 failed" });
    expect(folded.slice(1).map(shape)).toEqual([
      "thought(Thought 17)",
      "group(Read)",
      "thought(Thought 18)",
      "group(Read)",
      "thought(Thought 19)",
      "group(Read)",
    ]);
    // Never a tool whose thought was folded away.
    const uneven = foldEarlier(entriesOf([started(), ...steps, thought("Last"), completed()]));
    expect(uneven.map(shape).slice(0, 2)).toEqual(["earlier(36)", "thought(Thought 18)"]);
    const short = entriesOf([started(), ...steps.slice(0, 12), completed()]);
    expect(foldEarlier(short)).toEqual(short);
  });

  it("a running turn's last group shows its latest tool live and sums up the earlier ones; the turn has a live block", () => {
    const events = [
      started(),
      note("m1", "Looking"),
      thought("Plan"),
      toolStart("t1", "Read"),
      toolDone("t1"),
      toolStart("t2", "Bash"),
    ];
    const turn = turnOf(events, [prompt(P1)]);
    const view = buildTurnView(turn, []);
    const [seg] = view.segments;
    expect(seg?.done).toBe(false);
    expect(seg?.endedAt).toBeNull();
    expect(seg?.entries.map(shape)).toEqual(["assistant", "thought(Plan)", "group(Read,Bash)"]);
    const group = seg?.entries.at(-1);
    if (group?.kind !== "group") throw new Error("expected a group");
    expect(group.liveTool?.name).toBe("Bash");
    expect(group.earlierSummary).toBe("Read 1 file");
    expect(group.summary).toBe("Read 1 file, ran 1 command");
    expect(view.live?.startedAt).toBe(turn.startedAt);
    expect(view.live?.tool).toMatchObject({ kind: "tool", name: "Bash", done: null });
  });

  it("review WR-03: a turn without a completion the session no longer runs has no live block and keeps its last tool", () => {
    const events = [started(), toolStart("t1", "Read"), toolDone("t1"), toolStart("t2", "Bash")];
    const view = buildTurnView(turnOf(events, [prompt(P1)]), [], false);
    expect(view.live).toBeNull();
    const group = view.segments[0]?.entries.at(-1);
    if (group?.kind !== "group") throw new Error("expected a group");
    expect(group.liveTool).toBeNull();
    expect(group.earlierSummary).toBe("");
    expect(group.summary).toBe("Read 1 file, ran 1 command");
    expect(group.tools.map((t) => t.name)).toEqual(["Read", "Bash"]);
  });

  it("review WR-03: only the last open turn of a session that runs turns is live", () => {
    const open = (promptId: string | null, done = false) => ({ promptId, done }) as Turn;
    const turns = [open(P1), open(null), open(P2, true), open(P3)];
    expect(liveTurnId(turns, { status: "running" })).toBe(P3);
    expect(liveTurnId(turns, { status: "waiting_approval" })).toBe(P3);
    for (const status of ["idle", "host_offline", "completed", "failed"] as const) {
      expect(liveTurnId(turns, { status })).toBeNull();
    }
    expect(liveTurnId([open(P1, true)], { status: "running" })).toBeNull();
  });

  it("a group followed by a note is settled while the turn runs; the live block keeps the turn's last tool", () => {
    const events = [
      started(),
      toolStart("t1", "Read"),
      toolDone("t1"),
      toolStart("t2", "Bash"),
      toolDone("t2"),
      note("m1", "Now the tests"),
    ];
    const view = buildTurnView(turnOf(events, [prompt(P1)]), []);
    expect(view.segments[0]?.entries.map(shape)).toEqual(["group(Read,Bash)", "assistant"]);
    const [group] = view.segments[0]?.entries ?? [];
    expect(group?.kind === "group" && group.liveTool).toBeNull();
    expect(group?.kind === "group" && group.earlierSummary).toBe("");
    expect(view.live?.tool?.name).toBe("Bash");
  });

  it("a pending approval splits the tools around it and stays its own entry; once approved it joins the group", () => {
    const events = [started(), toolStart("t1", "Read"), toolDone("t1"), ask("a1"), toolStart("t2", "Write")];
    const pending = buildTurnView(turnOf(events, [prompt(P1)], [approval("a1", "pending")]), []);
    expect(pending.segments[0]?.entries.map(shape)).toEqual([
      "group(Read)",
      "approval:pending",
      "group(Write)",
    ]);
    const approved = buildTurnView(turnOf(events, [prompt(P1)], [approval("a1", "approved")]), []);
    expect(approved.segments[0]?.entries.map(shape)).toEqual(["group(Read,approval:approved,Write)"]);
  });

  it("a done turn pins its errors, pending approvals and account switches outside the fold", () => {
    const events: SessionEvent[] = [
      started(),
      toolStart("t1", "Read"),
      toolDone("t1"),
      { type: "session.error", message: "boom" },
      { type: "account.switched", fromLabel: "A", toLabel: "B", reason: "unavailable", until: null },
      ask("a1"),
      toolStart("t2", "Write"),
      toolDone("t2"),
      completed(P1, { isError: true }),
    ];
    const turn = turnOf(events, [prompt(P1, { status: "failed" })], [approval("a1", "pending")]);
    const [seg] = buildTurnView(turn, []).segments;
    expect(seg?.entries.map(shape)).toEqual(["group(Read,Write)"]);
    expect(seg?.pinned.map(kindName)).toEqual(["error", "system", "approval:pending"]);
  });

  it("while the turn runs, errors and account switches stay in place", () => {
    const events: SessionEvent[] = [
      started(),
      toolStart("t1", "Read"),
      { type: "session.error", message: "boom" },
      { type: "account.switched", fromLabel: "A", toLabel: "B", reason: "unavailable", until: null },
    ];
    const [seg] = buildTurnView(turnOf(events, [prompt(P1)]), []).segments;
    expect(seg?.entries.map(shape)).toEqual(["group(Read)", "error", "system"]);
    expect(seg?.pinned).toEqual([]);
  });
});

describe("buildItems › assistant.thinking", () => {
  it("is a thinking item at its event position, empty text kept", () => {
    const items = buildItems(
      live([started(), thought("Reading the README"), toolStart("t1", "Read"), thought("")], [prompt(P1)]),
    );
    expect(items.map((i) => i.kind)).toEqual(["prompt", "thinking", "tool", "thinking"]);
    expect(items[1]).toEqual({
      kind: "thinking",
      key: "e2",
      at: new Date(T0 + 2000).toISOString(),
      promptId: P1,
      text: "Reading the README",
    });
    expect(items[3]).toMatchObject({ kind: "thinking", text: "" });
  });

  it("ignores a malformed thought", () => {
    const bad = { type: "assistant.thinking", promptId: P1 } as unknown as SessionEvent;
    expect(buildItems(live([bad])).length).toBe(0);
  });
});

describe("buildItems › commands", () => {
  const command = { commandId: P2, origin: "codex" as const };
  const run: SessionEvent[] = [
    started(),
    { type: "command.started", ...command, summary: "private-command" },
  ];
  const toolIn = (events: SessionEvent[]) =>
    buildItems(live(events, [prompt(P1)])).find((i) => i.kind === "tool");

  it("a terminal command is a tool row with its outcome and exit code, never what it ran", () => {
    expect(toolIn(run)).toMatchObject({ name: "Bash", done: null });
    const ended = toolIn([...run, { type: "command.completed", ...command, exitCode: 1, ok: false }]);
    expect(ended).toMatchObject({ name: "Bash", done: { ok: false, exitCode: 1 } });
    expect(JSON.stringify(ended)).not.toContain("private-");
  });

  it("reads the outcome from the exit code when an older event has no ok", () => {
    expect(toolIn([...run, { type: "command.completed", ...command, exitCode: 0 }])).toMatchObject({
      done: { ok: true },
    });
    expect(toolIn([...run, { type: "command.completed", ...command, exitCode: 2 }])).toMatchObject({
      done: { ok: false },
    });
  });

  it("a tool its turn ended without an answer for is cut, and a late answer still counts", () => {
    expect(toolIn([...run, completed()])).toMatchObject({ done: null, cut: true });
    expect(
      toolIn([...run, completed(), { type: "command.completed", ...command, exitCode: 0 }]),
    ).toMatchObject({ done: { ok: true } });
  });
});

describe("ThoughtLine", () => {
  const render = (props: Parameters<typeof ThoughtLine>[0]) =>
    renderToStaticMarkup(createElement(ThoughtLine, props));

  it("is one line with its preview, plain text, closed", () => {
    const html = render({ text: "Checking <b>tests</b>\n\nThen the docs" });
    expect(html).toContain('data-testid="thought-line"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("truncate");
    expect(html).toContain(">Thought<");
    expect(html).toContain("Checking &lt;b&gt;tests&lt;/b&gt; Then the docs");
    expect(html).not.toContain('data-testid="thought-text"');
  });

  it("opens to all the text the event holds", () => {
    const html = render({ text: `First\n\n${"long ".repeat(300)}end`, defaultOpen: true });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toMatch(/data-testid="thought-text"[^>]*>First\n\n(long ){300}end</);
    expect(html).not.toContain("line-clamp");
  });

  it("drops the marks around a heading of its own line, and nothing else", () => {
    const html = render({ text: "**Checking the globs**\n\nsrc/**/*.ts and docs/**", defaultOpen: true });
    expect(html).toContain(">Checking the globs\n\nsrc/**/*.ts and docs/**<");
  });

  it("says Thinking while live; empty, it has nothing to open, and settled it is nothing", () => {
    expect(render({ text: "Plan", live: true })).toContain(">Thinking<");
    const empty = render({ text: "", live: true });
    expect(empty).toContain("Thinking");
    expect(empty).not.toContain("<button");
    expect(render({ text: " " })).toBe("");
  });
});

const at = (s: number) => new Date(T0 + s * 1000).toISOString();

describe("buildTurnView › steers split the turn", () => {
  // e1 started · e2-e3 Read · e4 steer P2 joins · e5-e6 Write · e7 final message · e8 P1 ends · e9 P2 ends (zero)
  const events: SessionEvent[] = [
    started(),
    toolStart("t1", "Read"),
    toolDone("t1"),
    steered(P2),
    toolStart("t2", "Write"),
    toolDone("t2"),
    note("m1", "Done, b.ts too"),
    completed(),
    completed(P2, { usage: zero }),
  ];
  const done = [prompt(P1, { status: "completed" }), prompt(P2, { status: "completed", steeredInto: P1 })];

  it("work before the join is Worked, the steer sits after it, work after it is Continued", () => {
    const turn = turnOf(events, done);
    const view = buildTurnView(turn, done);
    expect(view.segments.map((s) => s.label)).toEqual(["worked", "continued"]);
    const [worked, continued] = view.segments;
    expect(worked?.entries.map(shape)).toEqual(["group(Read)"]);
    expect(continued?.entries.map(shape)).toEqual(["group(Write)"]);
    expect(view.steers.map((s) => s.promptId)).toEqual([P2]);
    expect(worked?.after.map((s) => s.promptId)).toEqual([P2]);
    expect(continued?.after).toEqual([]);
    expect(worked).toMatchObject({ startedAt: at(1), endedAt: at(4), done: true });
    expect(continued).toMatchObject({ startedAt: at(4), endedAt: turn.endedAt, done: true });
    expect(turn.endedAt).toBe(at(8));
    expect(worked && segmentLabel(worked)).toBe("Worked for 3s");
    expect(continued && segmentLabel(continued)).toBe("Continued for 4s");
    expect(view.mark).toBeNull();
    expect(turn.finalMessage?.text).toBe("Done, b.ts too");
  });

  it("while the turn runs, the work before the join is folded and the Continued segment is live", () => {
    const running = [prompt(P1), prompt(P2, { status: "running", steeredInto: P1 })];
    const view = buildTurnView(turnOf(events.slice(0, 5), running), running);
    const [worked, continued] = view.segments;
    expect(worked?.done).toBe(true);
    expect(continued).toMatchObject({ label: "continued", done: false, endedAt: null });
    const last = continued?.entries.at(-1);
    expect(last?.kind === "group" && last.liveTool?.name).toBe("Write");
    expect(view.live?.tool?.name).toBe("Write");
  });

  it("review IN-08: a steer that joins before any work sits before the work, never after an empty Worked for 0s", () => {
    const early = [
      started(),
      steered(P2),
      toolStart("t1", "Read"),
      toolDone("t1"),
      note("m1", "ok"),
      completed(),
    ];
    const view = buildTurnView(turnOf(early, done), done);
    expect(view.before.map((s) => s.promptId)).toEqual([P2]);
    expect(view.segments.map((s) => s.label)).toEqual(["worked"]);
    expect(view.segments[0]?.entries.map(shape)).toEqual(["group(Read)"]);
    expect(view.segments[0]?.after).toEqual([]);
    expect(view.segments[0]?.startedAt).toBe(at(2));
    expect(view.steers.map((s) => s.promptId)).toEqual([P2]);
  });

  it("a done turn drops an empty Continued segment and keeps an empty Worked one", () => {
    const late = [
      started(),
      toolStart("t1", "Read"),
      toolDone("t1"),
      steered(P2),
      note("m1", "ok"),
      completed(),
    ];
    const view = buildTurnView(turnOf(late, done), done);
    expect(view.segments.map((s) => s.label)).toEqual(["worked"]);
    expect(view.segments[0]?.after.map((s) => s.promptId)).toEqual([P2]);

    const first = [started(), steered(P2), note("m1", "ok"), completed()];
    const empty = buildTurnView(turnOf(first, done), done);
    expect(empty.segments.map((s) => s.label)).toEqual(["worked"]);
    expect(empty.segments[0]?.entries).toEqual([]);
    expect(empty.segments[0]?.after).toEqual([]);
    expect(empty.before.map((s) => s.promptId)).toEqual([P2]);
    expect(empty.steers.map((s) => s.promptId)).toEqual([P2]);
  });

  it.each([
    ["the result's receipt (steered after the answer, before the turn ends)", [steered(P2), completed()]],
    ["a late receipt after the turn ended (Codex race)", [completed(), steered(P2)]],
    ["a receipt after the answer and a trailing thought", [thought(""), steered(P2), completed()]],
  ])("review CR-01: %s never folds the final answer away", (_kind, tail) => {
    const order = [started(), toolStart("t1", "Read"), toolDone("t1"), note("m1", "Done, b.ts too"), ...tail];
    const turn = turnOf(order as SessionEvent[], done);
    expect(turn.finalMessage?.text).toBe("Done, b.ts too");
    const view = buildTurnView(turn, done);
    expect(view.segments.map((s) => s.label)).toEqual(["worked"]);
    const [worked] = view.segments;
    expect(worked?.entries.map(shape)).not.toContain("assistant");
    expect(worked?.entries.some((e) => e.kind === "item" && e.item.kind === "assistant")).toBe(false);
    expect(worked?.after.map((s) => s.promptId)).toEqual([P2]);
  });

  it("review IN-09: right after a join the live block shows the Continued segment's work, or a command still running", () => {
    const running = [prompt(P1), prompt(P2, { status: "running", steeredInto: P1 })];
    const joined = [started(), thought("Plan"), toolStart("t1", "Read"), toolDone("t1"), steered(P2)];
    const view = buildTurnView(turnOf(joined, running), running);
    expect(view.live?.tool).toBeNull();
    // Codex joins at once, even mid-command: the command still running stays in the live block.
    const midCommand = [started(), toolStart("t1", "Bash"), steered(P2)];
    expect(buildTurnView(turnOf(midCommand, running), running).live?.tool?.name).toBe("Bash");
  });

  it("review IN-09: a join confirmed after the turn ended closes its segment at the turn's end", () => {
    const late = [
      started(),
      toolStart("t1", "Read"),
      toolDone("t1"),
      note("m1", "ok"),
      completed(),
      steered(P2),
    ];
    const turn = turnOf(late, done);
    const view = buildTurnView(turn, done);
    expect(view.segments[0]?.endedAt).toBe(turn.endedAt);
  });

  it("two steers that join back to back share one gap", () => {
    const both = [started(), toolStart("t1", "Read"), steered(P2), steered(P3), toolStart("t2", "Write")];
    const prompts = [prompt(P1), prompt(P2, { steeredInto: P1 }), prompt(P3, { steeredInto: P1 })];
    const view = buildTurnView(turnOf(both, prompts), prompts);
    expect(view.segments.map((s) => s.label)).toEqual(["worked", "continued"]);
    expect(view.segments[0]?.after.map((s) => s.promptId)).toEqual([P2, P3]);
    expect(view.segments[1]?.startedAt).toBe(at(4));
    expect(view.steers.map((s) => s.promptId)).toEqual([P2, P3]);
  });

  it("segment labels without an end read Worked / Continued", () => {
    const view = buildTurnView(turnOf(events.slice(0, 5), [prompt(P1)]), []);
    const [worked, continued] = view.segments;
    expect(continued && segmentLabel(continued)).toBe("Continued");
    expect(worked && segmentLabel({ ...worked, endedAt: null })).toBe("Worked");
  });
});

describe("buildTurnView › steers waiting and the turn's own mark", () => {
  const steering = (id: string, dispatchedAt: string, into = P1) =>
    prompt(id, { status: "dispatched", steeredInto: into, dispatchedAt });

  it("a steer not joined yet waits at the end of its turn, by dispatch time; a done turn keeps it until it starts", () => {
    const events = [started(), toolStart("t1", "Bash")];
    const prompts = [
      prompt(P1),
      steering(P3, at(9)),
      steering(P2, at(5)),
      steering("other", at(1), "elsewhere"),
    ];
    const view = buildTurnView(turnOf(events, prompts), prompts);
    expect(view.waiting.map((p) => p.id)).toEqual([P2, P3]);
    expect(view.steers).toEqual([]);
    const doneTurn = turnOf([...events, toolDone("t1"), completed()], prompts);
    expect(buildTurnView(doneTurn, prompts).waiting.map((p) => p.id)).toEqual([P2, P3]);
  });

  it("shows a receipt once when it overtakes the dispatched queue snapshot", () => {
    const prompts = [prompt(P1), steering(P2, at(5)), steering(P3, at(9))];
    const events = [started(), toolStart("t1", "Bash")];
    const pending = buildTurnView(turnOf(events, prompts), prompts);
    expect(pending.waiting.map((p) => p.id)).toEqual([P2, P3]);

    const received = buildTurnView(turnOf([...events, steered(P2)], prompts), prompts);
    expect(received.steers.map((item) => item.promptId)).toEqual([P2]);
    expect(received.waiting.map((p) => p.id)).toEqual([P3]);
  });

  it("a steer run as its own turn is marked Ran as the next turn", () => {
    const prompts = [prompt(P1, { status: "completed" })];
    const view = buildTurnView(turnOf([started(P1, { fromSteer: true }), completed()], prompts), prompts);
    expect(view.mark).toBe("own_turn");
    expect(buildTurnView(turnOf([started(), completed()], prompts), prompts).mark).toBeNull();
  });

  it.each([
    [{ isError: true }, "failed"],
    [{}, "failed"],
    [{ interrupted: true }, "cancelled"],
  ] as const)("a steer the API stamped steerEnded (%j) is marked %s, with no segments", (over, mark) => {
    const events = [started(), completed(), completed(P2, { usage: zero, steerEnded: true, ...over })];
    const prompts = [prompt(P1, { status: "completed" }), prompt(P2, { status: "failed" })];
    const turns = groupTurns(buildItems(live(events, prompts)), prompts);
    const turn = turns.find((t) => t.promptId === P2);
    if (!turn) throw new Error("no P2 turn");
    const view = buildTurnView(turn, prompts);
    expect(view.mark).toBe(mark);
    expect(view.segments).toEqual([]);
    expect(view.live).toBeNull();
  });
});

describe("a message stopped before the agent got it (ADR-0207)", () => {
  it("stays in the timeline, says that it was not sent, and is never the running turn", () => {
    const events = [started(), completed(), completed(P2, { usage: zero, interrupted: true, unsent: true })];
    const prompts = [prompt(P1, { status: "completed" }), prompt(P2, { status: "cancelled" })];
    const items = buildItems(live(events, prompts));
    // No "Interrupted" line of its own: nothing began.
    expect(items.filter((i) => i.kind === "turn")).toHaveLength(1);
    const turns = groupTurns(items, prompts);
    const turn = turns.find((t) => t.promptId === P2);
    if (!turn) throw new Error("no P2 turn");
    expect(buildTurnView(turn, prompts)).toMatchObject({ mark: "unsent", segments: [], live: null });
    expect(liveTurnId(turns, { status: "running" })).toBeNull();
  });

  it("one that began is an interrupted turn, whatever its end says", () => {
    const prompts = [prompt(P1, { status: "cancelled" })];
    const items = buildItems(live([started(), completed(P1, { interrupted: true, unsent: true })], prompts));
    expect(items.filter((i) => i.kind === "turn")).toHaveLength(1);
    expect(buildTurnView(groupTurns(items, prompts)[0]!, prompts).mark).toBeNull();
  });
});

describe("looseEntries: work outside a loaded turn", () => {
  /** The start scrolled out of the window, or a background helper that went on after its turn ended. */
  const loose = (events: SessionEvent[], approvals: WorkApproval[] = []) => {
    const turns = groupTurns(buildItems(live(events, [], approvals)), []);
    return turns.filter((t) => t.promptId === null).flatMap((t) => t.items);
  };
  const work = [
    toolDone("lost-1"),
    toolDone("lost-2"),
    toolStart("t1", "Read"),
    toolDone("t1"),
    note("m1", "Halfway."),
    toolStart("t2", "Workspace"),
    toolDone("t2"),
    toolStart("t3", "Read"),
  ];

  it("folds consecutive tools in Normal and Summary and keeps the notes between them", () => {
    for (const mode of ["normal", "summary"] as const) {
      const entries = looseEntries(loose(work), mode);
      expect(entries.map(shape)).toEqual(["group(Tool,Tool,Read)", "assistant", "group(Workspace,Read)"]);
      expect(entries[0]).toMatchObject({ summary: "Read 1 file, used 2 other tools" });
    }
  });

  it("lists every step in Verbose", () => {
    const items = loose(work);
    expect(looseEntries(items, "verbose").map((e) => e.key)).toEqual(items.map((i) => i.key));
  });

  it("folds what a helper does after its turn was completed", () => {
    const after = loose([started(), completed(), ...work]);
    expect(looseEntries(after, "normal").filter((e) => e.kind === "group")).toHaveLength(2);
  });

  it("never folds a pending approval", () => {
    const items = loose([toolDone("a"), ask("ap1"), toolDone("b")], [approval("ap1", "pending")]);
    expect(looseEntries(items, "normal").map(shape)).toEqual([
      "group(Tool)",
      "approval:pending",
      "group(Tool)",
    ]);
  });
});

describe("a running turn that began before the loaded events", () => {
  const dispatchedAt = new Date(T0 - 4 * 3_600_000).toISOString();
  const long = prompt(P1, { dispatchedAt });
  const work = [toolDone("lost"), toolStart("t1", "Read"), toolDone("t1"), note("m1", "Halfway.")];
  const turnsOf = (state: LiveSession) => groupTurns(buildItems(state), state.prompts);

  it("holds its work in its own turn, and never says that it is still being sent", () => {
    const state = live([...work, toolStart("t2", "Bash")], [long]);
    expect(buildItems(state).some((i) => i.kind === "prompt" && i.pending)).toBe(false);
    const turns = turnsOf(state);
    expect(turns.map((t) => t.promptId)).toEqual([P1]);
    expect(turns[0]).toMatchObject({ startedAt: dispatchedAt, done: false });
    expect(liveTurnId(turns, { status: "running" })).toBe(P1);
    expect(buildTurnView(turns[0]!, state.prompts).segments[0]?.entries.map(shape)).toEqual([
      "group(Tool,Read)",
      "assistant",
      "group(Bash)",
    ]);
  });

  it("keeps its prompt and its work when it ends, before and after the queue says so", () => {
    for (const status of ["running", "completed"] as const) {
      const turns = turnsOf(live([...work, completed()], [{ ...long, status }]));
      expect(turns.map((t) => [t.promptId, t.done, t.prompt?.key])).toEqual([[P1, true, `p${P1}`]]);
      expect(turns[0]?.finalMessage?.text).toBe("Halfway.");
    }
  });

  it("keeps the turn that ended before it out of it", () => {
    const ended = prompt(P2, { status: "completed", dispatchedAt });
    const turns = turnsOf(live([toolDone("a"), completed(P2), toolDone("b")], [ended, long]));
    expect(turns.map((t) => [t.promptId, t.items.length])).toEqual([
      [P2, 1],
      [P1, 1],
    ]);
  });

  it("gives a prompt that ended without starting no work of a loaded session", () => {
    const init = { type: "session.started" } as SessionEvent;
    const turns = turnsOf(live([init, toolDone("a"), completed()], [{ ...long, status: "completed" }]));
    expect(turns.map((t) => t.promptId)).toEqual([null]);
  });

  it("keeps an answer interrupted before it out of it", () => {
    const state = live(work, [long]);
    const at = new Date(T0 - 5 * 3_600_000).toISOString();
    state.confirmed = new Map([
      ["old", { text: "Cut", at, end: 3, firstSeq: 0, lastSeq: 0, interrupted: true }],
    ]);
    expect(turnsOf(state).map((t) => [t.promptId, t.items.length])).toEqual([
      [null, 1],
      [P1, 3],
    ]);
  });

  it("still says that a prompt is being sent until the device starts it", () => {
    const items = buildItems(live(work, [prompt(P1, { status: "dispatched", dispatchedAt })]));
    expect(items.at(-1)).toMatchObject({ kind: "prompt", pending: true });
  });
});

describe("looseSteering", () => {
  it("lists steering prompts whose turn is not loaded, by dispatch time", () => {
    const prompts = [
      prompt(P1, { status: "running" }),
      prompt(P2, { status: "dispatched", steeredInto: "gone", dispatchedAt: at(5) }),
      prompt(P3, { status: "dispatched", steeredInto: "gone", dispatchedAt: at(2) }),
      prompt("joined", { status: "dispatched", steeredInto: P1, dispatchedAt: at(1) }),
      prompt("done", { status: "completed", steeredInto: "gone", dispatchedAt: at(1) }),
    ];
    expect(looseSteering(prompts, [P1]).map((p) => p.id)).toEqual([P3, P2]);
    expect(looseSteering(prompts, new Set([P1, "gone"]))).toEqual([]);
  });
});

describe("steer texts", () => {
  it("are the D-02 sentences", () => {
    expect(STEER_MARK_TEXT).toEqual({
      waiting: "Steer · waiting to be read",
      received: "Steer received",
      own_turn: "Ran as the next turn",
      failed: "Steer failed · it was not run",
      cancelled: "Steer cancelled · the turn was stopped",
      unsent: "Not sent · stopped before the agent got it",
    });
    expect(STEER_WAITING_TOOLTIP).toBe("The agent reads it after the current step finishes");
  });

  it("the live header counts from the turn's start", () => {
    expect(workingLabel(at(0), T0 + 12_000)).toBe("Working for 12s");
    expect(workingLabel(at(0), T0 + 124_000)).toBe("Working for 2m 4s");
    expect(workingLabel(null, T0)).toBe("Working…");
  });
});

describe("queued prompts in the chat (D-01)", () => {
  it("orders the waiting subset by the server pin, priority, position, time and stable ID", () => {
    const queued = (id: string, position: number, over: Partial<WorkPrompt> = {}) =>
      prompt(id, { status: "queued", createdAt: at(1), position, ...over });
    const rows = [
      queued("low", 1, { priority: "low" }),
      queued("normal", 2),
      queued("z", 8, { priority: "high" }),
      queued("a", 8, { priority: "high" }),
      queued("pin", 9, { priority: "low", runNext: true }),
      queued("joined", 0, { steeredInto: P1 }),
    ];
    expect(queuedPrompts(rows).map((p) => p.id)).toEqual(["pin", "a", "z", "normal", "low"]);
  });
  it("keeps only queued prompts, never steering ones, in the Queue panel's order", () => {
    const prompts = [
      prompt("b", { status: "queued", position: 2, createdAt: at(1) }),
      prompt("a2", { status: "queued", position: 1, createdAt: at(3) }),
      prompt("a1", { status: "queued", position: 1, createdAt: at(2) }),
      prompt("steering", { status: "dispatched", steeredInto: P1, position: 0 }),
      prompt("running", { status: "running", position: 0 }),
      prompt("done", { status: "completed", position: 0 }),
    ];
    expect(queuedPrompts(prompts).map((p) => p.id)).toEqual(["a1", "a2", "b"]);
  });

  it("shows 3, then offers the rest; each says its place in the queue", () => {
    expect(QUEUED_SHOWN).toBe(3);
    expect(showAllQueuedLabel(4)).toBe("Show all 4 queued");
    expect(queuePositionLabel(1)).toBe("#1 in queue");
    expect(queuePositionLabel(2)).toBe("#2 in queue");
  });
});

/** 07.42-17 (ADR-0117 §3, §6): a connected service in the timeline. The events carry ids and a state, never a name. */
describe("connector calls and connect cards", () => {
  const C1 = "c0000000-0000-4000-8000-000000000001";
  const C2 = "c0000000-0000-4000-8000-000000000002";
  const K1 = "d0000000-0000-4000-8000-000000000001";
  const A1 = "a0000000-0000-4000-8000-000000000001";
  const callEvent = (callId: string, state: string, approvalId?: string) =>
    ({ type: "connector.call", callId, state, ...(approvalId ? { approvalId } : {}) }) as SessionEvent;
  const card = (cardId = K1): SessionEvent => ({ type: "connector.card", cardId });
  const items = (events: SessionEvent[], prompts: WorkPrompt[] = [prompt(P1)]) =>
    buildItems(live(events, prompts));
  const kinds = (list: Item[]) => list.map(kindName);

  it("a call is one row at the place of its first event, however often it changes", () => {
    const list = items([
      started(),
      callEvent(C1, "awaiting_approval", A1),
      note("m1", "One moment."),
      callEvent(C1, "running", A1),
      callEvent(C1, "ok", A1),
    ]);
    expect(kinds(list)).toEqual(["prompt", "connector", "assistant"]);
    expect(list[1]).toMatchObject({
      kind: "connector",
      key: `c${C1}`,
      callId: C1,
      promptId: P1,
      state: "ok",
      approvalId: A1,
      prompt: { id: P1 },
    });
  });

  it("a card is one row, however often it changes", () => {
    const list = items([started(), card(), note("m1", "Sign in there."), card(), card()]);
    expect(kinds(list)).toEqual(["prompt", "connect", "assistant"]);
    expect(list[1]).toMatchObject({ kind: "connect", key: `k${K1}`, requestId: K1 });
  });

  it("the runtime's own row for the same call is not shown, and any other tool's still is", () => {
    const list = items([
      started(),
      toolStart("t1", "Connector"),
      callEvent(C1, "running"),
      toolStart("t2", "Tool"),
      callEvent(C1, "ok"),
      toolDone("t1"),
      toolDone("t2"),
    ]);
    expect(kinds(list)).toEqual(["prompt", "connector", "Tool"]);
    expect(list[2]).toMatchObject({ done: { ok: true } });
  });

  it("belongs to the prompt that leads the turn, also after a message joined it", () => {
    const calls = connectorCalls(
      live([started(), steered(P2), callEvent(C1, "ok"), completed(), started(P3), callEvent(C2, "ok")])
        .events,
      [],
    );
    expect(calls.get(C1)?.promptId).toBe(P1);
    expect(calls.get(C2)?.promptId).toBe(P3);
  });

  it("finds its prompt when the start of the turn is not loaded: by its end, else by the running one", () => {
    expect(connectorCalls(live([callEvent(C1, "ok"), completed(P2)]).events, []).get(C1)?.promptId).toBe(P2);
    const running = [prompt(P1, { status: "completed" }), prompt(P2)];
    expect(connectorCalls(live([callEvent(C1, "running")]).events, running).get(C1)?.promptId).toBe(P2);
  });

  it("shows nothing for a call whose prompt nobody knows: there is no way to read it", () => {
    expect(items([callEvent(C1, "ok")], [])).toEqual([]);
  });

  it("a finished turn keeps in sight what a person was asked, and folds the rest", () => {
    const turn = turnOf(
      [started(), callEvent(C1, "ok"), callEvent(C2, "ok", A1), card(), note("m1", "Done."), completed()],
      [prompt(P1)],
    );
    const [segment] = buildTurnView(turn, []).segments;
    expect(segment?.entries.map((e) => e.key)).toEqual([`c${C1}`]);
    expect(segment?.pinned.map((i) => i.key)).toEqual([`c${C2}`, `k${K1}`]);
    expect(turn.finalMessage?.text).toBe("Done.");
  });

  it("an unconfirmed call stays in sight too: somebody has to check it", () => {
    const turn = turnOf([started(), callEvent(C1, "unknown"), completed()], [prompt(P1)]);
    expect(buildTurnView(turn, []).segments[0]?.pinned.map((i) => i.key)).toEqual([`c${C1}`]);
  });

  it("the short reading leaves out a call that simply worked", () => {
    const turn = turnOf(
      [started(), callEvent(C1, "ok"), callEvent(C2, "failed"), card(), completed()],
      [prompt(P1)],
    );
    const keys = projectTurn(buildTurnView(turn, []), "summary").flatMap((s) => s.entries.map((e) => e.key));
    expect(keys).toEqual([`c${C2}`, `k${K1}`]);
  });

  it("a call after the last tool is what the turn does now, so that tool is not repeated below it", () => {
    const turn = turnOf([started(), toolStart("t1", "Read"), toolDone("t1"), callEvent(C1, "running")], []);
    const view = buildTurnView(turn, [], true);
    expect(view.segments[0]?.entries.map(shape)).toEqual(["group(Read)", "connector"]);
    expect(view.live?.tool).toBeNull();
  });

  describe("which question the banner asks", () => {
    const at = (s: number) => new Date(T0 + s * 1000).toISOString();
    const wants = (id: string, s: number) => ({ id, status: "pending", createdAt: at(s) }) as WorkApproval;
    const calls = connectorCalls(
      live([
        started(),
        callEvent(C1, "awaiting_approval", A1),
        callEvent(C2, "awaiting_approval", K1),
        callEvent(C2, "running", K1),
      ]).events,
      [],
    );
    it("the one that has waited longest, whoever asks it, with how many wait", () => {
      expect(oldestWaiting([wants("older", 1)], calls)).toMatchObject({
        count: 2,
        approval: { id: "older" },
        call: null,
      });
      expect(oldestWaiting([wants("newer", 9)], calls)).toMatchObject({
        count: 2,
        approval: null,
        call: { callId: C1, approvalId: A1, promptId: P1 },
      });
    });
    it("nothing when nobody waits; an answered call does not count", () => {
      expect(oldestWaiting([], new Map())).toBeNull();
      expect(oldestWaiting([], calls)?.count).toBe(1);
    });
  });
});
