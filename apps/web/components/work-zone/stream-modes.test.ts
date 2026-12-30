import type { SessionEvent, WorkPrompt, WorkSession } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import type { LiveSession } from "@/lib/use-live-session";
import { buildItems, streamingTail } from "./event-stream";
import {
  hasSummaryDetails,
  missingStart,
  projectTurn,
  promptDelivery,
  readingAnchor,
  streamModes,
} from "./stream-modes";
import { buildTurnView } from "./timeline-model";
import { groupTurns } from "./turn-summary";

const at = "2026-01-01T00:00:00Z";
const usage = { inputTokens: 1, outputTokens: 2 };
const promptBase = {
  workSessionId: "session",
  originDeviceId: null,
  position: 1,
  dispatchedAt: at,
  completedAt: null,
  createdAt: at,
  proposedBy: null,
  attachments: [],
};
const prompts: WorkPrompt[] = [
  {
    ...promptBase,
    id: "past",
    authorUserId: "first",
    authorName: "Ada",
    body: "Check",
    status: "completed",
    completedAt: at,
  },
  {
    ...promptBase,
    id: "active",
    authorUserId: "second",
    authorName: "Kai",
    body: "Continue",
    status: "running",
  },
];
function replay(events: SessionEvent[]): LiveSession {
  return {
    session: { status: "running" } as WorkSession,
    prompts,
    approvals: [],
    events: events.map((event, index) => ({ event, seq: index + 1, at })),
    streaming: {},
    changes: null,
    lastSeq: events.length,
  };
}

const sequence: SessionEvent[] = [
  { type: "prompt.started", promptId: "past" },
  { type: "assistant.message", messageId: "progress", text: "First note" },
  { type: "tool.started", toolUseId: "first", name: "Read", summary: "private-argument" },
  {
    type: "tool.completed",
    toolUseId: "first",
    ok: true,
    summary: "private-result",
    output: "private-output",
  },
  { type: "assistant.message", messageId: "final", text: "Done" },
  { type: "prompt.completed", promptId: "past", usage },
  { type: "prompt.started", promptId: "active" },
  { type: "assistant.thinking", promptId: "active", text: "" },
  { type: "tool.started", toolUseId: "second", name: "private-tool", summary: "private-input" },
  { type: "runtime.raw", rawType: "unknown", data: { text: "private-raw" } },
];

describe("Summary and reading position", () => {
  it("keeps attribution, outcomes and final text with a way to reveal the same steps", () => {
    expect(streamModes).toEqual(["normal", "verbose", "summary"]);
    const [past, active] = groupTurns(buildItems(replay(sequence)), prompts).map((turn) =>
      buildTurnView(turn, prompts),
    );
    expect(hasSummaryDetails(past!)).toBe(true);
    expect(projectTurn(past!, "summary")[0]?.entries).toEqual([]);
    expect(projectTurn(past!, "summary", true)).toEqual(projectTurn(past!, "verbose"));
    expect(past?.turn.prompt).toMatchObject({ prompt: { authorName: "Ada", body: "Check" } });
    expect(past?.turn.finalMessage?.text).toBe("Done");
    expect(past?.turn.outcome?.tone).toBe("ok");
    expect(active?.live?.tool?.name).toBe("Tool");
  });
  it.each(["pending", "denied", "expired"] as const)(
    "keeps %s approval, failures and warnings outside details",
    (status) => {
      const state = replay([
        sequence[0]!,
        sequence[2]!,
        { type: "tool.completed", toolUseId: "first", ok: false, summary: "private-out" },
        {
          type: "approval.requested",
          approvalId: "one",
          tool: "private-name",
          summary: "private-approval",
          paths: [],
        },
        { type: "session.error", message: "Could not continue" },
        { type: "runtime.update", runtime: "codex", phase: "failed" },
        { type: "prompt.completed", promptId: "past", isError: true, usage },
      ]);
      state.approvals = [
        {
          id: "one",
          workSessionId: "session",
          request: { tool: "a tool", summary: "", paths: [] },
          status,
          decision: null,
          decidedBy: null,
          decidedByName: null,
          comment: null,
          createdAt: at,
          decidedAt: null,
        },
      ];
      const view = buildTurnView(groupTurns(buildItems(state), prompts)[0]!, prompts);
      const projected = projectTurn(view, "summary");
      expect(projected[0]?.entries.map((entry) => entry.key)).toEqual(["e2", "e4", "e5", "e6"]);
      expect(JSON.stringify(projected)).not.toContain("private-");
      expect(view.turn.outcome?.tone).toBe("error");
      expect(hasSummaryDetails(view)).toBe(false);
    },
  );
  it("retains interrupted prefixes, out-of-window outcomes and actual steer fallback", () => {
    const state = replay([{ type: "prompt.completed", promptId: "unknown", usage, interrupted: true }]);
    state.prompts = [];
    state.confirmed = new Map([
      ["prefix", { text: "Partial", at, end: 7, firstSeq: 1, lastSeq: 1, interrupted: true }],
    ]);
    expect(buildItems(state)).toMatchObject([{ interrupted: true, text: "Partial" }, { tone: "warn" }]);
    expect(missingStart(state.events)).toBe(true);
    expect(missingStart([])).toBe(false);
    expect(promptDelivery({ requestedMode: "steer", executionMode: "queue" })).toBe(
      "Requested Steer · Ran from queue",
    );
    expect(promptDelivery({ requestedMode: "interrupt", executionMode: null })).toBe("Requested Interrupt");
    expect(promptDelivery({})).toBeNull();
  });
  it("falls back to a surviving turn when a checkpoint replaces the one being read", () => {
    const before = [
      { key: "first", top: -211, bottom: -18 },
      { key: "second", top: -18, bottom: 54 },
      { key: "third", top: 54, bottom: 184 },
    ];
    expect(readingAnchor(before, new Set(["first", "second", "third"]))).toEqual(before[1]);
    expect(readingAnchor(before, new Set(["first", "third"]))).toEqual(before[2]);
    expect(readingAnchor(before, new Set())).toBeNull();
  });
});

describe("one authorized transcript", () => {
  it("orders unique sequence numbers without mutating a delivered snapshot", () => {
    const state = replay(sequence);
    const source = structuredClone(state);
    const rows = buildItems(state);
    const repeated = buildItems({ ...state, events: [...state.events].reverse().concat(state.events) });
    expect(repeated.map(({ key }) => key)).toEqual(rows.map(({ key }) => key));
    expect(rows.map(({ key }) => key)).toEqual(["e1", "e2", "e3", "e5", "e6", "e7", "e8", "e9"]);
    expect(state).toEqual(source);
  });
  it("projects Normal folds and Verbose steps in original sequence without copying raw details", () => {
    const rows = buildItems(replay(sequence));
    const views = groupTurns(rows, prompts).map((turn) => buildTurnView(turn, prompts));
    const before = structuredClone(views);
    const past = views[0]!;
    const active = views[1]!;
    const normal = projectTurn(past, "normal");
    expect(normal[0]?.fold).toBe(true);
    expect(normal[0]?.entries[0]?.kind).toBe("group");
    expect(normal[0]?.pinned.map((item) => item.key)).toEqual(["e2"]);
    const verbose = projectTurn(past, "verbose");
    expect(verbose[0]?.fold).toBe(false);
    expect(verbose[0]?.entries.map((entry) => entry.key)).toEqual(["e2", "e3"]);
    expect(projectTurn(active, "verbose")[0]?.entries.map((entry) => entry.key)).toEqual(["e9"]);
    expect(past.turn.finalMessage?.text).toBe("Done");
    expect(active.live?.tool?.name).toBe("Tool");
    for (const mode of streamModes) {
      expect(JSON.stringify(views.map((view) => projectTurn(view, mode)))).not.toContain("private-");
    }
    expect(views).toEqual(before);
  });
  it("Verbose merges consecutive thoughts and opens them; Summary leaves thoughts out", () => {
    const state = replay([
      sequence[0]!,
      { type: "assistant.thinking", promptId: "past", text: "One" },
      { type: "assistant.thinking", promptId: "past", text: "" },
      { type: "assistant.thinking", promptId: "past", text: "Two" },
      ...sequence.slice(2, 6),
    ]);
    const view = buildTurnView(groupTurns(buildItems(state), prompts)[0]!, prompts);
    expect(projectTurn(view, "verbose")[0]?.entries[0]).toMatchObject({
      kind: "thought",
      text: "One\n\nTwo",
      open: true,
    });
    expect(projectTurn(view, "summary")[0]?.entries).toEqual([]);
  });
  it("keeps an empty stream empty and removes late deltas behind a final answer", () => {
    expect(buildItems({ ...replay([]), prompts: [] })).toEqual([]);
    expect(streamingTail(replay(sequence).events, { final: "late", draft: "partial" })).toMatchObject([
      { key: "sdraft", text: "partial" },
    ]);
  });
});
