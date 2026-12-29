import type { SessionEvent, WorkSession } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LiveSession } from "@/lib/use-live-session";
import { ActivityPanel, activityRows } from "./activity-panel";
import { panelTabsOf, restoreSessionPanel } from "./session-panels";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));

const at = "2026-01-01T10:02:00Z";
const sequence: SessionEvent[] = [
  { type: "prompt.started", promptId: "prompt" },
  { type: "assistant.thinking", promptId: "prompt", text: "private-thought" },
  { type: "tool.started", toolUseId: "first", name: "Read", summary: "private-argument" },
  {
    type: "tool.completed",
    toolUseId: "first",
    ok: true,
    summary: "private-result",
    output: "private-output",
  },
  { type: "runtime.raw", rawType: "unknown", data: "private-raw" },
  { type: "tool.started", toolUseId: "second", name: "private-tool", summary: "private-data" },
  { type: "tool.completed", toolUseId: "second", ok: false, summary: "private-result" },
  { type: "session.error", message: "private-context" },
  { type: "assistant.message", messageId: "answer", text: "private-answer" },
  { type: "prompt.completed", promptId: "prompt", isError: true, usage: { inputTokens: 1, outputTokens: 2 } },
];

function session(events = sequence): LiveSession {
  return {
    session: { id: "session", status: "idle", deviceOnline: true } as WorkSession,
    prompts: [
      {
        id: "prompt",
        workSessionId: "session",
        body: "private-request",
        authorUserId: "user",
        authorName: "Writer",
        status: "failed",
        position: 1,
        createdAt: at,
        dispatchedAt: at,
        completedAt: at,
        originDeviceId: null,
        proposedBy: null,
        attachments: [],
      },
    ],
    approvals: [],
    events: events.map((event, index) => ({ event, seq: index + 1, at })),
    streaming: {},
    changes: null,
    lastSeq: events.length,
  };
}

function panel(state: LiveSession, current = true, id = "session") {
  return renderToStaticMarkup(
    <ActivityPanel state={state} scope={{ id, current: () => current }} onReturn={() => undefined} />,
  );
}

describe("Activity", () => {
  it.each([true, false])("ends an unresolved tool on completion, interrupted %s", (interrupted) => {
    const start = sequence.slice(0, 3);
    const live = session(start);
    live.prompts[0]!.status = "running";
    expect(activityRows(live).at(-1)?.status).toBe("Working");
    const ended = session([
      ...start,
      {
        type: "prompt.completed",
        promptId: "prompt",
        isError: true,
        interrupted,
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    ]);
    for (const source of [ended, { ...ended, events: [...ended.events].reverse().concat(ended.events) }]) {
      expect(activityRows(source).find((row) => row.action === "File read")?.status).toBe(
        interrupted ? "Interrupted" : "Outcome unknown",
      );
      expect(panel(source)).not.toContain("Working");
    }
  });

  it("registers between Changes and Browser when the timeline can receive focus", () => {
    const tabs = panelTabsOf({ status: "available", live: false }, true, true);
    expect(tabs).toEqual(["queue", "changes", "activity", "browser"]);
    expect(panelTabsOf(undefined, false, true)).toEqual(["queue", "activity"]);
    expect(restoreSessionPanel("activity", tabs)).toBeNull();
  });

  it("gives each step one stable destination and follows server order on reconnect", () => {
    const state = session();
    const rows = activityRows(state);
    expect(rows.map((row) => row.key)).toEqual(["e1", "e3", "e6", "e8", "e9", "e10"]);
    expect(rows.every((row) => row.target === "e1")).toBe(true);
    expect(rows[0]).toMatchObject({ author: "Writer", action: "Prompt", status: "Failed", at });
    expect(rows[1]).toMatchObject({ action: "File read", status: "Completed" });
    expect(rows[2]).toMatchObject({ action: "Tool call", status: "Failed" });
    expect(rows.at(-1)).toMatchObject({ action: "Turn", status: "Failed" });
    expect(activityRows({ ...state, events: [...state.events].reverse().concat(state.events) })).toEqual(
      rows,
    );
    const html = panel(state);
    expect(html).toContain("Writer");
    expect(html).toContain(at);
    expect(html.match(/data-testid="activity-step"/gu)).toHaveLength(rows.length);
    expect(html).not.toContain("private-");
    expect(JSON.stringify(rows)).not.toContain("private-");
  });

  it("does not transfer a viewer's author or restricted output to another session snapshot", () => {
    const first = session(sequence.slice(0, 3));
    const other = { ...first, prompts: [] };
    expect(panel(first)).toContain("Writer");
    expect(panel(other)).not.toContain("Writer");
    expect(panel(other)).not.toContain("private-");
    expect(activityRows(other).at(-1)).toMatchObject({ action: "File read", status: "Working" });
    expect(panel(first, false)).toBe("");
    expect(panel(first, true, "other")).toBe("");
    expect(panel({ ...first, rightsPending: true })).not.toContain("Writer");
    expect(panel({ ...first, rightsPending: true })).not.toContain("activity-step");
  });

  it("distinguishes a partial window, an empty list, reconnect and an offline host", () => {
    const partial = session(sequence.slice(-1));
    expect(activityRows(partial)[0]).toMatchObject({ key: "e1", target: "e1", status: "Failed" });
    expect(panel(partial)).toContain("Earlier events");
    expect(panel(session([]))).toContain("No activity yet");
    const loading = panel({ ...partial, refreshFrom: 0 });
    expect(loading).toContain("Loading activity");
    expect(loading).not.toContain("activity-step");
    const offline = panel({ ...partial, session: { ...partial.session, status: "host_offline" } });
    expect(offline).toContain("Host offline");
    expect(offline).toContain("Failed");
  });
});

it("a command is a step that says its exit code, never what it ran", () => {
  const command = { commandId: "c0000000-0000-4000-8000-000000000001", origin: "codex" as const };
  const state = session([
    { type: "prompt.started", promptId: "prompt" },
    { type: "command.started", ...command, summary: "private-command" },
    { type: "command.completed", ...command, exitCode: 127, ok: false },
  ]);
  expect(activityRows(state).at(-1)).toMatchObject({ action: "Command", status: "Failed · exit code 127" });
  expect(panel(state)).not.toContain("private-");
});

it("a connector call and a connect card are steps with a state, never a name or a second row (07.42-17)", () => {
  const callId = "c0000000-0000-4000-8000-000000000001";
  const cardId = "d0000000-0000-4000-8000-000000000001";
  const live = session([
    { type: "prompt.started", promptId: "prompt" },
    { type: "tool.started", toolUseId: "t", name: "Connector", summary: "private-argument" },
    { type: "connector.call", callId, state: "awaiting_approval", approvalId: cardId },
    { type: "connector.call", callId, state: "refused", approvalId: cardId },
    { type: "tool.completed", toolUseId: "t", ok: false, summary: "private-result" },
    { type: "connector.card", cardId },
  ]);
  const rows = activityRows(live).slice(1);
  expect(rows.map((r) => `${r.action}: ${r.status}`)).toEqual(["Connector: Not done", "Connection: Updated"]);
  expect(new Set(rows.map((r) => r.target)).size).toBe(1);
});
