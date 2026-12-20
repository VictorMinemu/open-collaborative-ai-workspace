import type { WorkPrompt, WorkSession } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { recordingKeyAction } from "@/lib/dictation";
import {
  composerQueueHint,
  composerShortcut,
  composerSteer,
  firstSteerable,
  isSteering,
  isSteerKey,
  STEER_TOOLTIP,
  silentSteerFailure,
  steerAvailability,
  steerShortcutAction,
  steerShortcutLabel,
} from "./steer";

/**
 * 07.13.1.1.4 (D-08, ADR-0051): when a queued Work Zone prompt offers Steer, and how a steered prompt reads. The API
 * decides every steer again; these only decide what the web shows.
 */

const P1 = "00000000-0000-4000-8000-000000000001";
const P2 = "00000000-0000-4000-8000-000000000002";

const session = (over: Partial<WorkSession> = {}): WorkSession =>
  ({ id: "s1", status: "running", steerable: true, ...over }) as WorkSession;

const prompt = (over: Partial<WorkPrompt> = {}): WorkPrompt =>
  ({
    id: P2,
    status: "queued",
    authorUserId: "u1",
    authorAgent: null,
    attachments: [],
    steeredInto: null,
    ...over,
  }) as WorkPrompt;

const file = { id: "a1" } as WorkPrompt["attachments"][number];

it("does not announce an exact queue position while refreshing", () => {
  expect(composerQueueHint(false, undefined)).toBe("Will show in the chat");
});

describe("steerAvailability", () => {
  it("offers Steer on a person's queued prompt while a turn runs on a device that steers", () => {
    expect(steerAvailability({ session: session(), prompt: prompt(), canPrompt: true })).toBe("steer");
  });

  it("offers it while the turn waits for an approval too", () => {
    const s = session({ status: "waiting_approval" });
    expect(steerAvailability({ session: s, prompt: prompt(), canPrompt: true })).toBe("steer");
  });

  it("says files wait for the next turn when the prompt carries attachments", () => {
    const p = prompt({ attachments: [file] });
    expect(steerAvailability({ session: session(), prompt: p, canPrompt: true })).toBe("files");
  });

  it.each([
    ["a bot wrote the prompt", session(), prompt({ authorAgent: { id: "b1" } as never }), true],
    ["the viewer may not prompt", session(), prompt(), false],
    ["the device does not steer", session({ steerable: false }), prompt(), true],
    ["an older API sent no steerable", session({ steerable: undefined }), prompt(), true],
    ["the session is idle", session({ status: "idle" }), prompt(), true],
    ["the session is provisioning", session({ status: "provisioning" }), prompt(), true],
    ["the prompt is no longer queued", session(), prompt({ status: "dispatched" }), true],
  ])("hides it when %s", (_why, s, p, canPrompt) => {
    expect(steerAvailability({ session: s, prompt: p, canPrompt })).toBe("hidden");
  });

  it("hides it for a bot's prompt with files too (no reason to explain)", () => {
    const p = prompt({ authorAgent: { id: "b1" } as never, attachments: [file] });
    expect(steerAvailability({ session: session(), prompt: p, canPrompt: true })).toBe("hidden");
  });
});

describe("isSteering", () => {
  it("a dispatched prompt with steeredInto is travelling into the turn", () => {
    expect(isSteering(prompt({ status: "dispatched", steeredInto: P1 }))).toBe(true);
  });

  it.each(["running", "completed", "failed", "cancelled"] as const)(
    "a %s prompt is no longer steering",
    (status) => {
      expect(isSteering(prompt({ status, steeredInto: P1 }))).toBe(false);
    },
  );

  it("a prompt without steeredInto (null or an older API) is not steering", () => {
    for (const p of [
      prompt({ status: "dispatched" }),
      prompt({ status: "running", steeredInto: undefined }),
      prompt({ status: "queued", steeredInto: P1 }),
    ]) {
      expect(isSteering(p)).toBe(false);
    }
  });
});

describe("steerShortcutAction (review IN-05)", () => {
  it("steers when Steer is ready, explains the files note when the tray holds files, else leaves the key alone", () => {
    expect(steerShortcutAction("ready")).toBe("steer");
    expect(steerShortcutAction("files")).toBe("explain");
    expect(steerShortcutAction("hidden")).toBe("none");
  });

  // 07.13.1.1.5 (review WR-07) after the 07.13.1.1.4 merge: dictation's capture-phase listener decides every key with
  // `recordingKeyAction` before the composer's `onKeyDown`; "swallow" stops the key there, so Steer never fires.
  it("⌘/Ctrl+Shift+Enter never steers while dictation records, asks for the microphone or transcribes", () => {
    const none = { shiftKey: false, ctrlKey: false, metaKey: false, altKey: false };
    for (const phase of ["requesting", "recording", "transcribing"] as const) {
      for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
        const key = { ...none, ...mod, shiftKey: true, key: "Enter", phase };
        expect(recordingKeyAction(key), `${phase} ${JSON.stringify(mod)}`).toBe("swallow");
      }
    }
    // Idle, the key passes through to the composer, which steers when Steer is ready.
    expect(
      recordingKeyAction({ ...none, metaKey: true, shiftKey: true, key: "Enter", phase: "idle" }),
    ).toBeNull();
    expect(steerShortcutAction("ready")).toBe("steer");
  });
});

describe("steerShortcutLabel / STEER_TOOLTIP", () => {
  it("names ⌘⇧Enter on Apple and Ctrl+Shift+Enter elsewhere", () => {
    expect(steerShortcutLabel(true)).toBe("⌘⇧Enter");
    expect(steerShortcutLabel(false)).toBe("Ctrl+Shift+Enter");
  });

  it("is the D-08 tooltip", () => {
    expect(STEER_TOOLTIP("⌘⇧Enter")).toBe("Send into the current turn · ⌘⇧Enter");
  });
});

describe("composerSteer", () => {
  const base = { session: session(), canPrompt: true, text: "also check b.ts", trayCount: 0 };

  it("is ready while a turn runs on a device that steers", () => {
    expect(composerSteer(base)).toBe("ready");
    expect(composerSteer({ ...base, session: session({ status: "waiting_approval" }) })).toBe("ready");
  });

  it("says files wait for the next turn while the tray holds files", () => {
    expect(composerSteer({ ...base, trayCount: 2 })).toBe("files");
  });

  it.each([
    ["the session is idle", { session: session({ status: "idle" }) }],
    ["the device does not steer", { session: session({ steerable: false }) }],
    ["an older API sent no steerable", { session: session({ steerable: undefined }) }],
    ["the viewer may not prompt", { canPrompt: false }],
    ["the text is a /command", { text: "  /model opus" }],
  ])("is hidden when %s", (_why, over) => {
    expect(composerSteer({ ...base, ...over })).toBe("hidden");
  });

  it("stays offered for an empty text (the button is disabled like Send)", () => {
    expect(composerSteer({ ...base, text: "" })).toBe("ready");
  });
});

/** 07.13.1.1.6 (D-01, D-06): every queued prompt shows in the chat; the composer says so and steers the first. */
describe("composerQueueHint", () => {
  it("says the prompt will show in the chat, and either Steer or its place in the queue", () => {
    expect(composerQueueHint(true, 1)).toBe("Will show in the chat · Steer to send it now");
    expect(composerQueueHint(false, 2)).toBe("Will show in the chat · #2 in queue");
    expect(composerQueueHint(false, 3)).toBe("Will show in the chat · #3 in queue");
  });
});

describe("firstSteerable", () => {
  const queued = (id: string, position: number, over: Partial<WorkPrompt> = {}) =>
    prompt({ id, position, createdAt: "2026-12-04T10:00:00.000Z", ...over });

  it("is the first queued prompt in queue order that can steer, skipping bot prompts and prompts with files", () => {
    const prompts = [
      queued("c", 3),
      queued("bot", 0, { authorAgent: { id: "b1" } as never }),
      queued("files", 1, { attachments: [file] }),
      queued("b", 2),
      prompt({ id: "steering", status: "dispatched", steeredInto: P1, position: -1 }),
    ];
    expect(firstSteerable({ session: session(), prompts, canPrompt: true })?.id).toBe("b");
  });

  it.each([
    ["the device does not steer", session({ steerable: false }), true],
    ["no turn runs", session({ status: "idle" }), true],
    ["the viewer may not prompt", session(), false],
  ])("is null when %s", (_why, s, canPrompt) => {
    expect(firstSteerable({ session: s, prompts: [queued("a", 0)], canPrompt })).toBeNull();
  });

  it("is null when nothing queued can steer", () => {
    const prompts = [queued("files", 0, { attachments: [file] })];
    expect(firstSteerable({ session: session(), prompts, canPrompt: true })).toBeNull();
  });
});

describe("composerShortcut", () => {
  const first = prompt();

  it("steers the typed text when Steer is ready and there is text", () => {
    expect(composerShortcut({ mode: "ready", text: "also b.ts", first })).toBe("steer-text");
    expect(composerShortcut({ mode: "ready", text: "also b.ts", first: null })).toBe("steer-text");
  });

  it("with an empty composer, steers the first queued prompt, or leaves the key alone", () => {
    expect(composerShortcut({ mode: "ready", text: "  ", first })).toBe("steer-first");
    expect(composerShortcut({ mode: "ready", text: "", first: null })).toBe("none");
  });

  it("explains the files note when the tray holds files; does nothing when Steer is hidden", () => {
    expect(composerShortcut({ mode: "files", text: "also b.ts", first })).toBe("explain");
    expect(composerShortcut({ mode: "hidden", text: "also b.ts", first })).toBe("none");
    expect(composerShortcut({ mode: "hidden", text: "", first })).toBe("none");
  });
});

describe("silentSteerFailure", () => {
  it.each(["not_running", "prompt_not_queued"])(
    "a %s refusal is silent: the prompt runs as its own turn",
    (code) => {
      expect(silentSteerFailure(new ApiRequestError(409, code, "x"))).toBe(true);
    },
  );

  it.each(["has_files", "steer_unsupported", "author_not_allowed", "bot_prompt", "forbidden"])(
    "a %s refusal is said",
    (code) => {
      expect(silentSteerFailure(new ApiRequestError(409, code, "x"))).toBe(false);
    },
  );

  it("any other error is said", () => {
    expect(silentSteerFailure(new Error("boom"))).toBe(false);
    expect(silentSteerFailure(new ApiRequestError(0, "network", "offline"))).toBe(false);
  });
});

describe("the current queue owns the shortcut target", () => {
  const active = session({ queueRevision: 9 });
  const allow = { steer: true, edit: false, cancel: false, priority: false, reorder: false, runNext: false };
  const rows = [
    prompt({ id: "no", runNext: true, version: 4 }),
    prompt({ id: "late", version: 1, position: 1 }),
    prompt({ id: "high", priority: "high", version: 2, position: 5 }),
  ];
  const input = { session: active, prompts: rows, canPrompt: true };
  it("skips a denied pin and retargets after a new authoritative decision", () => {
    const promptActions = { no: { ...allow, steer: false }, late: allow, high: allow };
    expect(firstSteerable({ ...input, promptActions })?.id).toBe("high");
    expect(firstSteerable({ ...input, promptActions: { late: allow } })?.id).toBe("late");
    expect(firstSteerable({ ...input, promptActions: {} })).toBeNull();
    expect(firstSteerable({ ...input, promptActions: undefined })).toBeNull();
    expect(firstSteerable({ ...input, session: session(), promptActions })).toBeNull();
  });
  it("does not steer a file, a pending join, or an unversioned row", () => {
    const eligible = (over: Partial<WorkPrompt>) =>
      firstSteerable({
        ...input,
        prompts: [prompt({ id: "p", version: 1, ...over })],
        promptActions: { p: allow },
      });
    expect(eligible({ attachments: [file] })).toBeNull();
    expect(eligible({ version: undefined })).toBeNull();
    expect(eligible({ steeredInto: P1 })).toBeNull();
  });
  it("ignores held keys, handled events, dialog focus and input method composition", () => {
    const key = (over: Partial<KeyboardEvent> = {}) =>
      ({
        key: "Enter",
        shiftKey: true,
        ctrlKey: true,
        ...over,
      }) as KeyboardEvent;
    expect(isSteerKey(key())).toBe(true);
    for (const guard of [
      { repeat: true },
      { keyCode: 229 },
      { isComposing: true },
      { altKey: true },
      { defaultPrevented: true },
      { target: { closest: () => ({}) } as unknown as EventTarget },
    ]) {
      expect(isSteerKey(key(guard))).toBe(false);
    }
  });
});
