import type { WorkPrompt, WorkSessionEventRecord } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { buildItems } from "./event-stream";
import { queuedPrompts } from "./prompt-state";
import { waitingText } from "./session-waiting";
import { groupTurns } from "./turn-summary";

const now = new Date(2026, 11, 29, 10, 0);
const P = "018f3c1e-0000-7000-8000-000000000001";

describe("what a paused turn waits for (ADR-0178)", () => {
  it("says what happened and what happens next, never to start the session again", () => {
    const at = new Date(2026, 11, 29, 14, 5).toISOString();
    expect(waitingText({ reason: "usage", until: at, promptId: P }, now)).toMatch(
      /^Usage limit reached\. It continues by itself around .*05/,
    );
    expect(waitingText({ reason: "usage", until: null, promptId: P }, now)).toBe(
      "Usage limit reached. It continues by itself in a moment.",
    );
    expect(waitingText({ reason: "account", until: null, promptId: P }, now)).toContain(
      "once an admin adds or reconnects one",
    );
  });

  it("keeps one turn and one prompt through a pause", () => {
    const usage = { inputTokens: 0, outputTokens: 0 };
    const events = [
      { type: "prompt.started", promptId: P },
      { type: "prompt.completed", promptId: P, usage, isError: true, paused: "usage" },
      { type: "prompt.started", promptId: P, resumed: true },
      { type: "assistant.message", messageId: "m", text: "Done." },
      { type: "prompt.completed", promptId: P, usage },
    ].map((event, i) => ({ seq: i + 1, at: now.toISOString(), event })) as WorkSessionEventRecord[];
    const state = { events, streaming: new Map(), prompts: [], approvals: [] };
    const items = buildItems(state as unknown as Parameters<typeof buildItems>[0]);
    expect(items.filter((i) => i.kind === "prompt")).toHaveLength(1);
    expect(items.flatMap((i) => (i.kind === "system" ? [i.text] : []))).toEqual([
      "Paused: the usage limit was reached. This turn continues by itself.",
      "Continuing where it stopped",
    ]);
    expect(groupTurns(items, [])).toMatchObject([
      { promptId: P, done: true, outcome: { tone: "ok" }, finalMessage: { text: "Done." } },
    ]);
  });

  it("places it ahead of the queue, as the API does", () => {
    const base = { status: "queued", steeredInto: null, createdAt: "", position: 1 };
    const rows = [
      { ...base, id: "high", priority: "high" },
      { ...base, id: "waits", continues: true, position: 9 },
      { ...base, id: "pin", runNext: true, position: 10 },
    ] as unknown as WorkPrompt[];
    expect(queuedPrompts(rows).map((p) => p.id)).toEqual(["pin", "waits", "high"]);
  });
});
