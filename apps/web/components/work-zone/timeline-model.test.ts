import type { SessionEvent, WorkApproval, WorkPrompt } from "@ocw/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { LiveSession } from "@/lib/use-live-session";
import { buildItems, type Item } from "./event-stream";
import { ThoughtLine } from "./thought-line";
import { buildTurnView, type SegmentEntry, workSummary } from "./timeline-model";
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
const shape = (e: SegmentEntry): string =>
  e.kind === "group" ? `group(${e.members.map(kindName).join(",")})` : kindName(e.item);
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

  it("a done turn is one worked segment: its notes, then one group of thoughts, tools and resolved approvals", () => {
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
    expect(seg?.entries.map(shape)).toEqual(["assistant", "group(thinking,Read,approval:approved,Write)"]);
    const group = seg?.entries[1];
    if (group?.kind !== "group") throw new Error("expected a group");
    expect(group.tools.map((t) => t.name)).toEqual(["Read", "Write"]);
    expect(group.thoughts.map((t) => t.text)).toEqual(["Plan the change"]);
    expect(group.summary).toBe("Read 1 file, edited 1 file");
    expect(group.liveTool).toBeNull();
    expect(group.key).toBe(`g-${group.members[0]?.key}`);
    expect(seg?.pinned).toEqual([]);
    expect(view).toMatchObject({ live: null, steers: [], waiting: [], mark: null });
    expect(turn.finalMessage?.text).toBe("Done.");
  });

  it("a group of thoughts only reads Thought", () => {
    const turn = turnOf([started(), thought("Hmm"), note("m1", "Answer"), completed()], [prompt(P1)]);
    const view = buildTurnView(turn, []);
    expect(view.segments[0]?.entries.map(shape)).toEqual(["group(thinking)"]);
    const [group] = view.segments[0]?.entries ?? [];
    expect(group?.kind === "group" && group.summary).toBe("Thought");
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
    expect(seg?.entries.map(shape)).toEqual(["assistant", "group(thinking,Read,Bash)"]);
    const group = seg?.entries.at(-1);
    if (group?.kind !== "group") throw new Error("expected a group");
    expect(group.liveTool?.name).toBe("Bash");
    expect(group.earlierSummary).toBe("Read 1 file");
    expect(group.summary).toBe("Read 1 file, ran 1 command");
    expect(view.live?.startedAt).toBe(turn.startedAt);
    expect(view.live?.thought).toMatchObject({ kind: "thinking", text: "Plan" });
    expect(view.live?.tool).toMatchObject({ kind: "tool", name: "Bash", done: null });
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
    expect(view.live?.thought).toBeNull();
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

describe("ThoughtLine", () => {
  it("renders the thought as plain text, clamped to 2 lines, with a brain icon hidden from screen readers", () => {
    const html = renderToStaticMarkup(createElement(ThoughtLine, { text: "Checking <b>tests</b>" }));
    expect(html).toContain('data-testid="thought-line"');
    expect(html).toContain("line-clamp-2");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("Checking &lt;b&gt;tests&lt;/b&gt;");
  });

  it("says Thinking for an empty live thought and renders nothing for an empty settled one", () => {
    expect(renderToStaticMarkup(createElement(ThoughtLine, { text: "", live: true }))).toContain("Thinking");
    expect(renderToStaticMarkup(createElement(ThoughtLine, { text: "" }))).toBe("");
  });
});
