import { describe, expect, it } from "vitest";
import { EventFrame } from "./device-link";
import {
  ASSISTANT_THINKING_MAX_CHARS,
  EPHEMERAL_SESSION_EVENTS,
  SERVER_ONLY_SESSION_EVENTS,
  SessionEvent,
} from "./session-events";

/**
 * 07.13.1.1.6 (D-02, D-03, ADR-0053): the Work Zone timeline's two contract additions. `assistant.thinking` carries one
 * finished thought of the running turn; `prompt.started.fromSteer` marks a steer that ran as its own turn.
 */

describe("the thinking event", () => {
  const thought = { type: "assistant.thinking", promptId: "p1", text: "Reading the README" };

  it("parses with text, and with empty text (redacted or omitted thinking)", () => {
    expect(ASSISTANT_THINKING_MAX_CHARS).toBe(16_000);
    expect(SessionEvent.parse(thought)).toEqual(thought);
    expect(SessionEvent.parse({ ...thought, text: "" })).toEqual({ ...thought, text: "" });
    expect(SessionEvent.safeParse({ ...thought, text: "t".repeat(16_000) }).success).toBe(true);
  });

  it("refuses a missing, empty or overlong prompt id and an oversized thought", () => {
    expect(SessionEvent.safeParse({ type: "assistant.thinking", text: "x" }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...thought, promptId: "" }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...thought, promptId: "p".repeat(129) }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...thought, promptId: "p".repeat(128) }).success).toBe(true);
    expect(SessionEvent.safeParse({ ...thought, text: "t".repeat(16_001) }).success).toBe(false);
    expect(SessionEvent.safeParse({ type: "assistant.thinking", promptId: "p1" }).success).toBe(false);
  });

  it("crosses the Device Link in an event frame", () => {
    const frame = EventFrame.parse({
      type: "event",
      sessionId: "0199f0a0-0000-7000-8000-000000000001",
      event: thought,
      localSeq: 3,
    });
    expect(frame.event).toEqual(thought);
  });

  it("is device-written and persisted", () => {
    expect(SERVER_ONLY_SESSION_EVENTS.has("assistant.thinking")).toBe(false);
    expect(EPHEMERAL_SESSION_EVENTS.has("assistant.thinking")).toBe(false);
  });
});

describe("a steer that ran as its own turn (prompt.started.fromSteer)", () => {
  const started = { type: "prompt.started", promptId: "p2" };

  it("parses with and without fromSteer: true", () => {
    expect(SessionEvent.parse(started)).toEqual(started);
    expect(SessionEvent.parse({ ...started, fromSteer: true })).toEqual({ ...started, fromSteer: true });
  });

  it("refuses any other fromSteer value", () => {
    expect(SessionEvent.safeParse({ ...started, fromSteer: false }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...started, fromSteer: "yes" }).success).toBe(false);
  });
});

// 07.13.1.1.6 review WR-02: positive evidence that a prompt ended as a steer that never ran (never inferred from usage).
describe("a steer that ended without running (prompt.completed.steerEnded)", () => {
  const done = { type: "prompt.completed", promptId: "p2", usage: { inputTokens: 0, outputTokens: 0 } };

  it("parses with and without steerEnded: true", () => {
    expect(SessionEvent.parse(done)).toEqual(done);
    expect(SessionEvent.parse({ ...done, steerEnded: true })).toEqual({ ...done, steerEnded: true });
  });

  it("parses a message that was never sent (ADR-0207)", () => {
    expect(SessionEvent.parse({ ...done, unsent: true })).toEqual({ ...done, unsent: true });
    expect(SessionEvent.safeParse({ ...done, unsent: false }).success).toBe(false);
  });

  it("refuses any other steerEnded value", () => {
    expect(SessionEvent.safeParse({ ...done, steerEnded: false }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...done, steerEnded: "failed" }).success).toBe(false);
  });
});
