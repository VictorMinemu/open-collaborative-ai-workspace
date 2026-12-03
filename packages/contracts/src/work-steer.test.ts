import { describe, expect, it } from "vitest";
import { DEVICE_STEER_VERSION } from "./device";
import { EventFrame, HelloFrame, PromptPayload, RuntimeMaintenanceFrame } from "./device-link";
import { EPHEMERAL_SESSION_EVENTS, SERVER_ONLY_SESSION_EVENTS, SessionEvent } from "./session-events";
import { STEER_FILES_NOTE, STEER_REFUSAL_TEXT, SteerRefusal, steerSupported } from "./work-steer";

/** 07.13.1.1.4 (D-01, D-02, D-03, D-08, ADR-0051): steer a queued prompt into a running Work Zone turn. */

const AT = "2026-10-28T10:00:00.000Z";
const steerClaude = { id: "claude-code", installed: true, version: "2.1.332", loggedIn: true, steer: 1 };
const plainCodex = { id: "codex", installed: true, version: "0.172.0", loggedIn: true };

describe("the per-runtime steer capability", () => {
  const hello = {
    type: "hello",
    protocolVersion: 1,
    device: { name: "Mac", platform: "darwin" },
    runtimes: [steerClaude, plainCodex],
  };

  it("rides each hello runtime entry; older entries still parse", () => {
    expect(DEVICE_STEER_VERSION).toBe(1);
    const parsed = HelloFrame.parse(hello);
    expect(parsed.runtimes[0]?.steer).toBe(1);
    expect(parsed.runtimes[1]?.steer).toBeUndefined();
  });

  it("refuses an unknown steer version or type", () => {
    expect(HelloFrame.safeParse({ ...hello, runtimes: [{ ...steerClaude, steer: 2 }] }).success).toBe(false);
    expect(HelloFrame.safeParse({ ...hello, runtimes: [{ ...steerClaude, steer: true }] }).success).toBe(
      false,
    );
  });

  it("survives a runtime.maintenance snapshot", () => {
    const frame = RuntimeMaintenanceFrame.parse({
      type: "runtime.maintenance",
      runtimes: [
        {
          runtime: "claude-code",
          installedVersion: "2.1.332",
          method: "native",
          location: "~/.local/bin",
          canUpdate: true,
          reason: null,
          updateCommand: "claude update",
          channel: "latest",
          latestVersion: "2.1.332",
          advisory: "current",
          installedCompatibility: "supported",
          candidateCompatibility: "supported",
          state: "idle",
          pendingSince: null,
          stale: false,
          lastRun: null,
          checkedAt: AT,
        },
      ],
      runtimeInfo: [steerClaude, plainCodex],
      localLevel: "automatic",
      localLevelSource: "config",
      effectiveLevel: "automatic",
      orgLevelReceived: true,
    });
    expect(frame.runtimeInfo[0]?.steer).toBe(1);
    expect(frame.runtimeInfo[1]?.steer).toBeUndefined();
  });

  it("steerSupported answers true only for the runtime whose entry carries the version", () => {
    const codexSteers = [{ ...plainCodex, steer: 1 }];
    expect(steerSupported(codexSteers, "codex")).toBe(true);
    expect(steerSupported(codexSteers, "claude-code")).toBe(false);
    expect(steerSupported([plainCodex], "codex")).toBe(false);
    expect(steerSupported([steerClaude, plainCodex], "claude-code")).toBe(true);
    expect(steerSupported([steerClaude, plainCodex], "codex")).toBe(false);
  });

  it("steerSupported answers false on anything that does not parse, never throws", () => {
    for (const input of [null, undefined, "x", {}, 1, [{ id: "codex", steer: 2 }], [{ nope: 1 }]]) {
      expect(steerSupported(input, "codex"), JSON.stringify(input)).toBe(false);
    }
  });
});

describe("the joined-steer event", () => {
  const steered = { type: "prompt.steered", promptId: "p2", intoPromptId: "p1" };

  it("parses with bounded ids", () => {
    expect(SessionEvent.parse(steered)).toEqual(steered);
    expect(SessionEvent.safeParse({ type: "prompt.steered", promptId: "p2" }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...steered, promptId: "" }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...steered, intoPromptId: "" }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...steered, promptId: "p".repeat(129) }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...steered, intoPromptId: "p".repeat(129) }).success).toBe(false);
    expect(SessionEvent.safeParse({ ...steered, promptId: "p".repeat(128) }).success).toBe(true);
  });

  it("crosses the Device Link in an event frame", () => {
    const frame = EventFrame.parse({
      type: "event",
      sessionId: "0199f0a0-0000-7000-8000-000000000001",
      event: steered,
      localSeq: 7,
    });
    expect(frame.event).toEqual(steered);
  });

  it("is device-written and persisted", () => {
    expect(SERVER_ONLY_SESSION_EVENTS.has("prompt.steered")).toBe(false);
    expect(EPHEMERAL_SESSION_EVENTS.has("prompt.steered")).toBe(false);
  });

  it("a steer prompt payload keeps its shape", () => {
    const payload = PromptPayload.parse({
      promptId: "p2",
      text: "also add tests",
      delivery: "steer",
      permissionMode: "acceptEdits",
    });
    expect(payload.delivery).toBe("steer");
    expect(PromptPayload.safeParse({ promptId: "p2", text: "t", delivery: "now" }).success).toBe(false);
  });
});

describe("the steer route's refusals", () => {
  it("are exactly seven codes, each with its fixed sentence", () => {
    expect(SteerRefusal.options).toEqual([
      "not_running",
      "prompt_not_queued",
      "has_files",
      "steer_unsupported",
      "bot_prompt",
      "author_not_allowed",
      "account_unavailable",
    ]);
    expect(STEER_REFUSAL_TEXT).toEqual({
      not_running: "Nothing is running to steer into. The prompt stays in the queue.",
      prompt_not_queued: "Only a queued prompt can be steered.",
      has_files: "Files wait for the next turn. The prompt stays in the queue.",
      steer_unsupported:
        "This device can't steer a running turn yet. Update it (Settings › Devices); the prompt stays in the queue.",
      bot_prompt: "A bot's prompt waits for its own turn.",
      author_not_allowed: "Its author can't run prompts in this session now. The prompt stays in the queue.",
      account_unavailable:
        "The session's account can't take a steer now. The prompt stays in the queue and runs as its own turn.",
    });
    for (const code of SteerRefusal.options) expect(STEER_REFUSAL_TEXT[code].length).toBeGreaterThan(0);
  });

  it("the files sentence starts with the note the web shows", () => {
    expect(STEER_FILES_NOTE).toBe("Files wait for the next turn");
    expect(STEER_REFUSAL_TEXT.has_files.startsWith(STEER_FILES_NOTE)).toBe(true);
  });
});
