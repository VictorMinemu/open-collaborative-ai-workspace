import type { SessionEvent, WorkPrompt, WorkSession } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import type { LiveSession } from "@/lib/use-live-session";
import { buildItems, streamingTail } from "./event-stream";
import { groupTurns } from "./turn-summary";

/**
 * The session timeline's runtime update line (07.11-10, D-03): a turn held while the device updates its coding CLI says
 * why it waits, then how the update ended. The events come from the stored stream, so a reload shows the same lines.
 */

const AT = "2026-10-28T12:00:00.000Z";

it("shows one final per attempt even when the provider repeats the message ID", () => {
  const first = { type: "assistant.message" as const, messageId: "shared", text: "First", attemptId: "one" };
  const second = { ...first, attemptId: "two", text: "Second" };
  const rows = buildItems(live([first, first, second]));
  expect(rows).toMatchObject([
    { kind: "assistant", text: "First", seq: 1 },
    { kind: "assistant", text: "Second", seq: 3 },
  ]);
});

function live(events: SessionEvent[]): LiveSession {
  return {
    session: {} as WorkSession,
    prompts: [],
    approvals: [],
    events: events.map((event, i) => ({ seq: i + 1, at: AT, event })),
    streaming: {},
    changes: null,
    lastSeq: events.length,
  };
}

const update = (
  phase: "waiting" | "done" | "failed",
  version?: string,
  runtime: "claude-code" | "codex" = "claude-code",
): SessionEvent => ({
  type: "runtime.update",
  runtime,
  phase,
  ...(version ? { version } : {}),
});

describe("buildItems › runtime.update", () => {
  it("says the turn waits for the update, then which version it got", () => {
    const items = buildItems(live([update("waiting"), update("done", "2.1.300")]));
    expect(items).toEqual([
      {
        kind: "system",
        key: "e1",
        at: AT,
        text: "Updating Claude Code… your turn starts when it finishes",
        testId: "runtime-update-line",
      },
      {
        kind: "system",
        key: "e2",
        at: AT,
        text: "Claude Code updated to 2.1.300",
        testId: "runtime-update-line",
      },
    ]);
  });

  it("says a failed update leaves the turn on the installed version", () => {
    const [item] = buildItems(live([update("failed", undefined, "codex")]));
    expect(item).toMatchObject({
      kind: "system",
      text: "Codex update failed · your turn runs on the installed version",
    });
  });

  // 07.17.1 (PD-18): the hold is the OCW runtime's own restart, not the session's CLI.
  it("says the Tandem runtime is restarting when the hold is its own update", () => {
    const [item] = buildItems(
      live([{ type: "runtime.update", runtime: "codex", phase: "waiting", subject: "ocw-runtime" }]),
    );
    expect(item).toEqual({
      kind: "system",
      key: "e1",
      at: AT,
      text: "Restarting the Tandem runtime on this device… your turn starts when it is back",
      testId: "runtime-update-line",
    });
  });

  it("review IN-04: takes the restart line back when the Tandem runtime update did not run", () => {
    const [item] = buildItems(
      live([{ type: "runtime.update", runtime: "codex", phase: "failed", subject: "ocw-runtime" }]),
    );
    expect(item).toMatchObject({
      kind: "system",
      text: "The Tandem runtime update did not run; your turn continues",
      testId: "runtime-update-line",
    });
  });
});

/** ADR-0158: a session goes on with another agent; the timeline says where, for every viewer. */
describe("buildItems › runtime.switched", () => {
  it("names both agents and the model the person picked", () => {
    const event = { type: "runtime.switched", from: "codex", to: "claude-code", model: "opus" } as const;
    expect(buildItems(live([event, { ...event, model: null }]))).toMatchObject([
      { kind: "system", text: "Switched from Codex to Claude Code · opus", testId: "runtime-switch-line" },
      { kind: "system", text: "Switched from Codex to Claude Code", testId: "runtime-switch-line" },
    ]);
  });
});

/** ADR-0200: the agent's own conversation is gone, and the session says that it goes on with a summary. */
describe("buildItems › runtime.thread_renewed", () => {
  it("says it in one line", () => {
    expect(buildItems(live([{ type: "runtime.thread_renewed", runtime: "codex" }]))).toMatchObject([
      {
        kind: "system",
        text: "The earlier Codex conversation could not be reopened. The session goes on in a new one, with a summary of the work so far.",
        testId: "thread-renewed-line",
      },
    ]);
  });
});

/**
 * The account switch line (07.18-12, D-08, PD-14): the API appends `account.switched` to the stored stream when a
 * session moves to another pool account, so every viewer sees when and why, also after a reload. The time is the
 * viewer's own (the formatter the timeline uses); the tests pass a fixed one.
 */
describe("buildItems › account.switched", () => {
  const UNTIL = "2026-10-28T15:40:00.000Z";
  const at1540 = (iso: string) => (iso === UNTIL ? "15:40" : `?${iso}`);
  const switched = (
    over: Partial<Extract<SessionEvent, { type: "account.switched" }>> = {},
  ): SessionEvent => ({
    type: "account.switched",
    fromLabel: "A",
    toLabel: "B",
    reason: "limit",
    until: UNTIL,
    ...over,
  });

  it("says which account the session moved to, why and until when", () => {
    expect(buildItems(live([switched()]), at1540)).toEqual([
      {
        kind: "system",
        key: "e1",
        at: AT,
        text: "Switched to account B: A reached its limit until 15:40",
        testId: "account-switch-line",
      },
    ]);
  });

  it("names the device's own login when no pool account was left", () => {
    const [item] = buildItems(live([switched({ toLabel: null })]), at1540);
    expect(item).toMatchObject({
      text: "Switched to this device's login: A reached its limit until 15:40",
    });
  });

  it("says an account that was removed or disabled is no longer available", () => {
    const [item] = buildItems(live([switched({ reason: "unavailable", until: null })]), at1540);
    expect(item).toMatchObject({ text: "Switched to account B: A is no longer available" });
  });

  it("drops the until part when the reset time is unknown", () => {
    const [item] = buildItems(live([switched({ until: null })]), at1540);
    expect(item).toMatchObject({ text: "Switched to account B: A reached its limit" });
  });

  it("gives one line per switch, in order, and leaves the other events alone", () => {
    const items = buildItems(
      live([update("done", "2.1.300"), switched(), switched({ fromLabel: "B", toLabel: "C" })]),
      at1540,
    );
    expect(items.map((i) => (i.kind === "system" ? i.text : i.kind))).toEqual([
      "Claude Code updated to 2.1.300",
      "Switched to account B: A reached its limit until 15:40",
      "Switched to account C: B reached its limit until 15:40",
    ]);
  });

  it("uses the viewer's clock by default", () => {
    const [item] = buildItems(live([switched()]));
    const local = new Date(UNTIL).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    expect(item).toMatchObject({ text: `Switched to account B: A reached its limit until ${local}` });
  });
});

/**
 * The take-over line (07.13.1.1-06, D-03): the API appends `session.owner_changed` to the stored stream when a member
 * assigns a server session to themselves, so every viewer sees who took it from whom, also after a reload. Names come
 * from the member directory; an id it does not know reads "a former member". Plain text through React.
 */
describe("buildItems › session.owner_changed", () => {
  const LUIS = "01a11635-d6e7-7c87-9f17-0000000000a1";
  const ANA = "01a11635-d6e7-7c87-9f17-0000000000a2";
  const GONE = "01a11635-d6e7-7c87-9f17-0000000000a9";
  const names: Record<string, string> = { [LUIS]: "Luis Pérez", [ANA]: "Ana García" };
  const nameOf = (id: string) => names[id] ?? null;
  const changed = (fromUserId: string, toUserId: string): SessionEvent => ({
    type: "session.owner_changed",
    fromUserId,
    toUserId,
  });

  it("says who took the session over from whom", () => {
    expect(buildItems(live([changed(LUIS, ANA)]), undefined, nameOf)).toEqual([
      {
        kind: "system",
        key: "e1",
        at: AT,
        text: "Ana García took over this session from Luis Pérez",
        testId: "owner-changed-line",
      },
    ]);
  });

  it("names someone the directory does not know a former member", () => {
    const [from] = buildItems(live([changed(GONE, ANA)]), undefined, nameOf);
    expect(from).toMatchObject({ text: "Ana García took over this session from a former member" });
    const [to] = buildItems(live([changed(LUIS, GONE)]), undefined, nameOf);
    expect(to).toMatchObject({ text: "A former member took over this session from Luis Pérez" });
  });

  it("without a directory both names read a former member", () => {
    const [item] = buildItems(live([changed(LUIS, ANA)]));
    expect(item).toMatchObject({ text: "A former member took over this session from a former member" });
  });

  it("leaves the account switch line as it was", () => {
    const items = buildItems(
      live([
        changed(LUIS, ANA),
        { type: "account.switched", fromLabel: "A", toLabel: "B", reason: "unavailable", until: null },
      ]),
      undefined,
      nameOf,
    );
    expect(items.map((i) => (i.kind === "system" ? i.testId : i.kind))).toEqual([
      "owner-changed-line",
      "account-switch-line",
    ]);
    expect(items[1]).toMatchObject({ text: "Switched to account B: A is no longer available" });
  });
});

/**
 * 07.13.1.1.4 (D-03, D-08, ADR-0051): a steered prompt joins the turn that is running. `prompt.steered` puts it inside
 * that turn (never a new turn), its zero-usage `prompt.completed` adds no "Turn finished" line, and a prompt still
 * travelling (`dispatched` with `steeredInto`) is never a pending bubble.
 */
describe("buildItems + groupTurns › prompt.steered", () => {
  const P1 = "00000000-0000-4000-8000-000000000001";
  const P2 = "00000000-0000-4000-8000-000000000002";
  const P3 = "00000000-0000-4000-8000-000000000003";
  const zero = { inputTokens: 0, outputTokens: 0 };
  const prompt = (id: string, over: Partial<WorkPrompt> = {}): WorkPrompt =>
    ({ id, status: "running", body: id, attachments: [], steeredInto: null, ...over }) as WorkPrompt;
  const withPrompts = (events: SessionEvent[], prompts: WorkPrompt[]): LiveSession => ({
    ...live(events),
    prompts,
  });
  const joined: SessionEvent[] = [
    { type: "prompt.started", promptId: P1 },
    { type: "tool.started", toolUseId: "t1", name: "Read", summary: "Read a.ts" },
    { type: "tool.completed", toolUseId: "t1", ok: true, summary: "ok" },
    { type: "prompt.steered", promptId: P2, intoPromptId: P1 },
    { type: "assistant.message", messageId: "m1", text: "Done. Steered: also b" },
    { type: "prompt.completed", promptId: P1, usage: { inputTokens: 10, outputTokens: 5 } },
    { type: "prompt.completed", promptId: P2, usage: zero },
  ];
  const completed = [
    prompt(P1, { status: "completed" }),
    prompt(P2, { status: "completed", steeredInto: P1 }),
  ];

  it("puts the steered prompt inside the running turn and adds no turn line for it", () => {
    const items = buildItems(withPrompts(joined, completed));
    const steered = items.filter((i) => i.kind === "prompt" && i.steered);
    expect(steered).toHaveLength(1);
    expect(steered[0]).toMatchObject({ kind: "prompt", promptId: P2, steered: true, intoPromptId: P1 });
    const turnLines = items.filter((i) => i.kind === "turn");
    expect(turnLines.map((i) => (i.kind === "turn" ? i.promptId : null))).toEqual([P1]);

    const turns = groupTurns(items, completed);
    expect(turns.map((t) => t.promptId)).toEqual([P1]);
    const [turn] = turns;
    expect(turn?.done).toBe(true);
    expect(turn?.items.some((i) => i.kind === "prompt" && i.promptId === P2 && i.steered)).toBe(true);
    expect(turn?.finalMessage?.text).toBe("Done. Steered: also b");
  });

  it("keeps the turn open while it runs, with the steered prompt inside", () => {
    const running = [prompt(P1), prompt(P2, { steeredInto: P1 })];
    const turns = groupTurns(buildItems(withPrompts(joined.slice(0, 4), running)), running);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.done).toBe(false);
    expect(turns[0]?.items.at(-1)).toMatchObject({ kind: "prompt", promptId: P2, steered: true });
  });

  it("a steer confirmed after its turn ended (Codex race) still joins that turn", () => {
    const late: SessionEvent[] = [
      { type: "prompt.started", promptId: P1 },
      { type: "prompt.completed", promptId: P1, usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "prompt.steered", promptId: P2, intoPromptId: P1 },
      { type: "prompt.completed", promptId: P2, usage: zero },
    ];
    const turns = groupTurns(buildItems(withPrompts(late, completed)), completed);
    expect(turns.map((t) => t.promptId)).toEqual([P1]);
    expect(turns[0]?.items.some((i) => i.kind === "prompt" && i.promptId === P2)).toBe(true);
  });

  it("review WR-02: a steer that ended without prompt.steered shows as its own bubble and turn line, never hidden", () => {
    const events: SessionEvent[] = [
      { type: "prompt.started", promptId: P1 },
      { type: "prompt.completed", promptId: P1, usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "prompt.completed", promptId: P2, usage: zero, isError: true, steerEnded: true },
    ];
    const prompts = [prompt(P1, { status: "completed" }), prompt(P2, { status: "failed", steeredInto: P1 })];
    const items = buildItems(withPrompts(events, prompts));
    const bubble = items.findIndex((i) => i.kind === "prompt" && i.promptId === P2);
    const line = items.findIndex((i) => i.kind === "turn" && i.promptId === P2);
    expect(bubble).toBeGreaterThan(-1);
    expect(items[bubble]).not.toHaveProperty("steered");
    // 07.13.1.1.6 (D-02): it carries why it never ran.
    expect(items[bubble]).toMatchObject({ steerEnded: "failed" });
    expect(line).toBeGreaterThan(bubble);
    expect(items[line]).toMatchObject({ label: "Turn failed", tone: "error" });
    const turns = groupTurns(items, prompts);
    expect(turns.map((t) => t.promptId)).toEqual([P1, P2]);
  });

  it("review IN-07: a steer whose turn is outside the loaded window stays loose, never in another open turn", () => {
    const window: SessionEvent[] = [
      { type: "prompt.started", promptId: P3 },
      { type: "prompt.steered", promptId: P2, intoPromptId: P1 },
    ];
    const prompts = [prompt(P3), prompt(P2, { steeredInto: P1 })];
    const turns = groupTurns(buildItems(withPrompts(window, prompts)), prompts);
    const p3 = turns.find((t) => t.promptId === P3);
    expect(p3?.items.some((i) => i.kind === "prompt" && i.promptId === P2)).toBe(false);
    expect(turns.some((t) => t.promptId === null && t.items.some((i) => i.kind === "prompt"))).toBe(true);
  });

  it("never shows a prompt that is still steering as a pending bubble", () => {
    const steering = [prompt(P1), prompt(P2, { status: "dispatched", steeredInto: P1 })];
    const items = buildItems(withPrompts([{ type: "prompt.started", promptId: P1 }], steering));
    expect(
      items.filter((i) => i.kind === "prompt").map((i) => (i.kind === "prompt" ? i.promptId : null)),
    ).toEqual([P1]);
  });

  it("a prompt that ran as its own turn stays its own turn", () => {
    const own: SessionEvent[] = [
      { type: "prompt.started", promptId: P1 },
      { type: "prompt.completed", promptId: P1, usage: zero },
      { type: "prompt.started", promptId: P3 },
      { type: "prompt.completed", promptId: P3, usage: zero },
    ];
    const prompts = [prompt(P1, { status: "completed" }), prompt(P3, { status: "completed" })];
    const turns = groupTurns(buildItems(withPrompts(own, prompts)), prompts);
    expect(turns.map((t) => t.promptId)).toEqual([P1, P3]);
    expect(turns.every((t) => t.items.every((i) => i.kind !== "prompt"))).toBe(true);
  });

  // 07.13.1.1.6 (D-02): the API stamps `fromSteer` on a steer it ran as its own turn (plan 01); read structurally.
  it("marks the prompt of a prompt.started with fromSteer as run from a steer", () => {
    const events = [{ type: "prompt.started", promptId: P1, fromSteer: true } as SessionEvent];
    const [item] = buildItems(withPrompts(events, [prompt(P1)]));
    expect(item).toMatchObject({ kind: "prompt", promptId: P1, fromSteer: true });
    const [plain] = buildItems(withPrompts([{ type: "prompt.started", promptId: P1 }], [prompt(P1)]));
    expect(plain).not.toHaveProperty("fromSteer");
  });

  it("07.13.1.1.6: a completion the API stamped steerEnded is a steer that never ran (cancelled or failed)", () => {
    const events: SessionEvent[] = [
      { type: "prompt.started", promptId: P1 },
      { type: "prompt.completed", promptId: P1, usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "prompt.completed", promptId: P2, usage: zero, interrupted: true, steerEnded: true },
      { type: "prompt.completed", promptId: P3, usage: zero, steerEnded: true },
    ];
    // Its prompt may already read null `steeredInto` (it could not join); the stream alone decides.
    const prompts = [prompt(P1, { status: "completed" }), prompt(P2, { status: "cancelled" }), prompt(P3)];
    const items = buildItems(withPrompts(events, prompts));
    const bubbles = items.filter((i) => i.kind === "prompt" && i.promptId !== P1);
    expect(bubbles).toMatchObject([
      { promptId: P2, steerEnded: "cancelled" },
      { promptId: P3, steerEnded: "failed" },
    ]);
    expect(items.filter((i) => i.kind === "turn").map((i) => (i.kind === "turn" ? i.label : ""))).toEqual([
      "Turn finished · 2 tokens",
      "Interrupted",
      "Turn finished",
    ]);
  });

  it("07.13.1.1.6: a completion with usage whose start is outside the loaded window is never marked", () => {
    const events: SessionEvent[] = [
      { type: "prompt.completed", promptId: P1, usage: { inputTokens: 10, outputTokens: 5 } },
    ];
    const items = buildItems(withPrompts(events, [prompt(P1, { status: "completed", steeredInto: P2 })]));
    expect(items.map((i) => i.kind)).toEqual(["turn"]);
  });

  it("review WR-02: a crashed or stopped turn whose start is outside the window is never read as a steer", () => {
    // finish() ends the running prompt with zero usage when the process dies or Stop is pressed.
    const events: SessionEvent[] = [
      { type: "prompt.completed", promptId: P1, usage: zero, isError: true },
      { type: "prompt.completed", promptId: P2, usage: zero, isError: true, interrupted: true },
    ];
    const prompts = [prompt(P1, { status: "failed" }), prompt(P2, { status: "cancelled" })];
    const items = buildItems(withPrompts(events, prompts));
    expect(items.map((i) => i.kind)).toEqual(["turn", "turn"]);
    expect(items.some((i) => i.kind === "prompt")).toBe(false);
  });
});

// Review WR-07 (D-07): the streamed text is a cheap tail beside the memoized model, never a reason to rebuild it.
describe("streamingTail", () => {
  const events = live([{ type: "assistant.message", messageId: "m1", text: "Done" }]).events;

  it("is the live text of messages not finished yet, in arrival order; empty and finished ones are skipped", () => {
    const tail = streamingTail(events, { m1: "Do", m2: "Look", m3: "" });
    expect(tail).toEqual([{ kind: "assistant", key: "sm2", text: "Look", streaming: true }]);
  });

  it("buildItems without streaming keeps the stored items only", () => {
    const state = { ...live([{ type: "prompt.started", promptId: "p1" }]), streaming: {} };
    expect(buildItems(state).some((i) => i.kind === "assistant")).toBe(false);
  });
});
