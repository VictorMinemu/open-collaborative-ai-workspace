import { DICTATION_RECORDER_BITS_PER_SECOND, DictationResult } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { api } from "./api";
import {
  ANOTHER_DICTATION_NOTE,
  autoStopNote,
  bandLevels,
  claimDictation,
  createDictationRecorder,
  DICTATION_SHORTCUT_LABEL,
  type DictationRecorderDeps,
  type DictationRecorderError,
  dictationBlockedReason,
  dictationSupported,
  formatElapsed,
  insertAtCaret,
  type MediaStreamLike,
  MIC_LOST_NOTE,
  mapCaret,
  micBlockedMessage,
  pickRecordingMime,
  platformOf,
  type RecorderSnapshot,
  recorderErrorMessage,
  recordingKeyAction,
  recordingLimitMs,
  releaseAction,
  releaseDictation,
  shortcutAction,
} from "./dictation";
import { dictationKeys, transcribeDictation, transcribeMutation } from "./dictation-queries";

/**
 * 07.13.1.1.5 D-05, D-06: the browser half of dictation. Pure helpers, and the recorder state machine driven by a fake
 * `MediaRecorder` and a fake `getUserMedia` (node, no DOM, no microphone).
 */

describe("insertAtCaret", () => {
  it("trims the transcript and drops it into an empty composer", () => {
    expect(insertAtCaret("", 0, " hola ")).toEqual({ value: "hola", caret: 4 });
  });

  it("adds a space before only where the text before needs one", () => {
    expect(insertAtCaret("Antes", 5, "hola")).toEqual({ value: "Antes hola", caret: 10 });
    expect(insertAtCaret("Antes ", 6, "hola")).toEqual({ value: "Antes hola", caret: 10 });
  });

  it("adds a space on both sides in the middle of a word, the caret after the inserted text", () => {
    expect(insertAtCaret("ab", 1, "X")).toEqual({ value: "a X b", caret: 3 });
  });

  it("clamps a caret past the end (the member deleted text while recording)", () => {
    expect(insertAtCaret("Fin.", 99, "hola")).toEqual({ value: "Fin. hola", caret: 9 });
    expect(insertAtCaret("abc", -4, "hola")).toEqual({ value: "hola abc", caret: 4 });
  });

  it("leaves the text alone when the transcript is only whitespace", () => {
    expect(insertAtCaret("Hola", 2, "   ")).toEqual({ value: "Hola", caret: 2 });
    expect(insertAtCaret("Hola", 20, "")).toEqual({ value: "Hola", caret: 4 });
  });

  it("does not put a space before punctuation or after an opening bracket", () => {
    expect(insertAtCaret("Hola, mundo", 4, "amigo")).toEqual({ value: "Hola amigo, mundo", caret: 10 });
    expect(insertAtCaret("(", 1, "nota")).toEqual({ value: "(nota", caret: 5 });
  });

  it("keeps a newline as the separator", () => {
    expect(insertAtCaret("Línea\n", 6, "otra")).toEqual({ value: "Línea\notra", caret: 10 });
  });
});

describe("mapCaret: the caret saved at the start, carried through edits made while recording (review WR-05)", () => {
  it("unchanged text keeps the caret", () => {
    expect(mapCaret("Revisa el PR", 7, "Revisa el PR")).toBe(7);
  });

  it("text typed before the caret moves it along (the review's case)", () => {
    const now = "Urgente: Revisa el PR";
    expect(mapCaret("Revisa el PR", 12, now)).toBe(now.length);
    expect(insertAtCaret(now, mapCaret("Revisa el PR", 12, now), "hoy").value).toBe(
      "Urgente: Revisa el PR hoy",
    );
  });

  it("text typed or deleted after the caret leaves it where it was", () => {
    expect(mapCaret("Hola ", 5, "Hola  y adiós")).toBe(5);
    expect(mapCaret("Hola mundo cruel", 10, "Hola mundo")).toBe(10);
  });

  it("text deleted before the caret moves it back", () => {
    expect(mapCaret("Hola mundo cruel", 10, "mundo cruel")).toBe(5);
  });

  it("both sides edited: the end of the text, never inside a word", () => {
    expect(mapCaret("abc def", 3, "xyz uvw")).toBe(7);
  });

  it("a carried caret that lands inside a word moves to the word's end", () => {
    // "Rev|isa": the start kept "Rev", the rest of the word was typed after it.
    expect(mapCaret("Rev", 3, "Revisa el PR")).toBe(6);
  });

  it("a caret out of range is clamped first", () => {
    expect(mapCaret("abc", 99, "abc")).toBe(3);
    expect(mapCaret("abc", -4, "abc")).toBe(0);
  });
});

describe("one dictation per page (review IN-07)", () => {
  it("a second composer cannot start while the first holds the page's dictation", () => {
    const a = Symbol("chat");
    const b = Symbol("thread");
    expect(claimDictation(a)).toBe(true);
    expect(claimDictation(a)).toBe(true);
    expect(claimDictation(b)).toBe(false);
    // Only the holder releases it.
    releaseDictation(b);
    expect(claimDictation(b)).toBe(false);
    releaseDictation(a);
    expect(claimDictation(b)).toBe(true);
    releaseDictation(b);
    expect(ANOTHER_DICTATION_NOTE).toBe("Another composer is dictating. Finish it first.");
  });
});

describe("pickRecordingMime", () => {
  it("prefers webm/opus, then webm, then mp4, else null", () => {
    const only =
      (...types: string[]) =>
      (t: string) =>
        types.includes(t);
    expect(pickRecordingMime(only("audio/webm;codecs=opus", "audio/webm", "audio/mp4"))).toBe(
      "audio/webm;codecs=opus",
    );
    expect(pickRecordingMime(only("audio/webm", "audio/mp4"))).toBe("audio/webm");
    expect(pickRecordingMime(only("audio/mp4"))).toBe("audio/mp4");
    expect(pickRecordingMime(only())).toBeNull();
  });

  it("treats a throwing isTypeSupported as unsupported", () => {
    expect(
      pickRecordingMime(() => {
        throw new Error("nope");
      }),
    ).toBeNull();
  });
});

describe("dictationSupported", () => {
  const ok = {
    isSecureContext: true,
    MediaRecorder: class {},
    navigator: { mediaDevices: { getUserMedia: () => undefined } },
  };

  it("needs a secure context, MediaRecorder and getUserMedia", () => {
    expect(dictationSupported(ok)).toBe(true);
    expect(dictationSupported({ ...ok, isSecureContext: false })).toBe(false);
    expect(dictationSupported({ ...ok, MediaRecorder: undefined })).toBe(false);
    expect(dictationSupported({ ...ok, navigator: { mediaDevices: undefined } })).toBe(false);
    expect(dictationSupported({ ...ok, navigator: { mediaDevices: {} } })).toBe(false);
    expect(dictationSupported({ ...ok, navigator: undefined })).toBe(false);
  });
});

describe("formatElapsed", () => {
  it("prints m:ss", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(7_400)).toBe("0:07");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(300_000)).toBe("5:00");
    expect(formatElapsed(-5)).toBe("0:00");
  });
});

// ---------------------------------------------------------------- the recorder

interface FakeTrack {
  stop: Mock<() => void>;
  addEventListener(type: "ended", listener: () => void): void;
  /** The device went away (unplugged, revoked): fires `ended`. */
  end(): void;
}

function fakeTrack(): FakeTrack {
  const listeners: Array<() => void> = [];
  return {
    stop: vi.fn<() => void>(),
    addEventListener: (_type, listener) => {
      listeners.push(listener);
    },
    end: () => {
      for (const l of listeners) l();
    },
  };
}

class FakeMediaRecorder {
  static supported = new Set(["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]);
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported(type: string): boolean {
    return FakeMediaRecorder.supported.has(type);
  }
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  timeslice: number | undefined;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    readonly stream: MediaStreamLike,
    readonly options: { mimeType?: string; audioBitsPerSecond?: number; audioBitrateMode?: string },
  ) {
    this.mimeType = options.mimeType ?? "";
    FakeMediaRecorder.instances.push(this);
  }
  start(timeslice?: number) {
    this.timeslice = timeslice;
    this.state = "recording";
  }
  emit(text: string) {
    this.ondataavailable?.({ data: new Blob([text]) });
  }
  /** Set false for a browser that never fires `stop` (e.g. `stop()` on a recorder that is already inactive). */
  firesStop = true;
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    queueMicrotask(() => {
      this.emit("|tail");
      if (this.firesStop) this.onstop?.();
    });
  }
  /** Its tracks ended: the recorder goes inactive and flushes by itself (the spec's behaviour). */
  endByItself() {
    this.stop();
  }
}

function harness(over: Partial<DictationRecorderDeps> = {}) {
  FakeMediaRecorder.instances = [];
  const tracks: FakeTrack[] = [fakeTrack(), fakeTrack()];
  const stream: MediaStreamLike = { getTracks: () => tracks };
  const getUserMedia = vi.fn(async (_c: MediaStreamConstraints) => stream);
  let clock = 1_000;
  let tick: (() => void) | null = null;
  const cleared: unknown[] = [];
  const snapshots: RecorderSnapshot[] = [];
  const timeouts: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const deps: DictationRecorderDeps = {
    getUserMedia,
    MediaRecorder: FakeMediaRecorder,
    now: () => clock,
    setInterval: (fn) => {
      tick = fn;
      return 7;
    },
    clearInterval: (id) => {
      cleared.push(id);
      tick = null;
    },
    setTimeout: (fn, ms) => {
      timeouts.push({ fn, ms, cleared: false });
      return timeouts.length - 1;
    },
    clearTimeout: (id) => {
      const t = timeouts[id as number];
      if (t) t.cleared = true;
    },
    maxMs: 300_000,
    onChange: (s) => snapshots.push(s),
    ...over,
  };
  const recorder = createDictationRecorder(deps);
  return {
    recorder,
    tracks,
    getUserMedia,
    snapshots,
    cleared,
    media: () => FakeMediaRecorder.instances[0] as FakeMediaRecorder,
    advance(ms: number) {
      clock += ms;
      tick?.();
    },
    /** Runs the timeouts still pending. */
    runTimeouts() {
      for (const t of timeouts.splice(0)) if (!t.cleared) t.fn();
    },
  };
}

describe("createDictationRecorder", () => {
  it("asks for a mono, cleaned-up microphone and records webm/opus at 32 kbps in 1 s slices", async () => {
    const h = harness();
    const started = h.recorder.start();
    expect(h.snapshots.at(-1)?.phase).toBe("requesting");
    await started;
    expect(h.getUserMedia).toHaveBeenCalledWith({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    // Review CR-01: the fixed rate the API's byte bound assumes, constant where the browser allows it.
    expect(h.media().options).toEqual({
      mimeType: "audio/webm;codecs=opus",
      audioBitsPerSecond: DICTATION_RECORDER_BITS_PER_SECOND,
      audioBitrateMode: "constant",
    });
    expect(h.media().timeslice).toBe(1000);
    expect(h.snapshots.at(-1)).toEqual({ phase: "recording", elapsedMs: 0, levels: [0, 0, 0, 0, 0] });
  });

  it("ticks the elapsed time and reads the meter's five levels", async () => {
    const meter = { read: vi.fn(() => [0.1, 0.5, 1, 0.5, 0.1]), close: vi.fn() };
    const h = harness({ createMeter: () => meter });
    await h.recorder.start();
    h.advance(7_200);
    expect(h.snapshots.at(-1)).toEqual({
      phase: "recording",
      elapsedMs: 7_200,
      levels: [0.1, 0.5, 1, 0.5, 0.1],
    });
    await h.recorder.cancel();
    expect(meter.close).toHaveBeenCalledTimes(1);
  });

  it("stop() resolves the chunks' bytes, the duration and the type, and releases every track", async () => {
    const h = harness();
    await h.recorder.start();
    h.media().emit("abc");
    h.advance(3_000);
    h.media().emit("def");
    const result = await h.recorder.stop();
    expect(result).not.toBeNull();
    expect(await result?.blob.text()).toBe("abcdef|tail");
    expect(result?.blob.type).toBe("audio/webm;codecs=opus");
    expect(result).toMatchObject({
      durationMs: 3_000,
      mimeType: "audio/webm;codecs=opus",
      autoStopped: false,
    });
    for (const t of h.tracks) expect(t.stop).toHaveBeenCalled();
    expect(h.cleared).toContain(7);
    expect(h.snapshots.at(-1)?.phase).toBe("idle");
  });

  it("cancel() resolves nothing, releases every track and discards the chunks", async () => {
    const h = harness();
    await h.recorder.start();
    h.media().emit("secret words");
    await h.recorder.cancel();
    for (const t of h.tracks) expect(t.stop).toHaveBeenCalled();
    expect(h.snapshots.at(-1)?.phase).toBe("idle");
    // A later stop() has nothing to give.
    expect(await h.recorder.stop()).toBeNull();
  });

  it("a cancel while the browser still asks releases the microphone it then grants", async () => {
    let grant: (s: MediaStreamLike) => void = () => {};
    const h = harness({
      getUserMedia: () =>
        new Promise<MediaStreamLike>((resolve) => {
          grant = resolve;
        }),
    });
    const started = h.recorder.start();
    await h.recorder.cancel();
    grant({ getTracks: () => h.tracks });
    await started.catch(() => {});
    for (const t of h.tracks) expect(t.stop).toHaveBeenCalled();
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });

  it("falls back to audio/mp4 where webm is not supported (Safari)", async () => {
    FakeMediaRecorder.supported = new Set(["audio/mp4"]);
    try {
      const h = harness();
      await h.recorder.start();
      expect(h.media().options.mimeType).toBe("audio/mp4");
    } finally {
      FakeMediaRecorder.supported = new Set(["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]);
    }
  });

  it("maps getUserMedia refusals to denied, no_device and failed, and goes back to idle", async () => {
    const fail = async (name: string): Promise<DictationRecorderError> => {
      const h = harness({
        getUserMedia: async () => {
          throw new DOMException("x", name);
        },
      });
      const err = await h.recorder.start().then(
        () => null,
        (e: DictationRecorderError) => e,
      );
      expect(h.snapshots.at(-1)?.phase).toBe("idle");
      return err as DictationRecorderError;
    };
    expect(await fail("NotAllowedError")).toEqual({ kind: "denied" });
    expect(await fail("SecurityError")).toEqual({ kind: "denied" });
    expect(await fail("NotFoundError")).toEqual({ kind: "no_device" });
    expect(await fail("AbortError")).toEqual({ kind: "failed" });
  });

  it("refuses with unsupported when no recording type is available, without opening the microphone", async () => {
    FakeMediaRecorder.supported = new Set();
    try {
      const h = harness();
      await expect(h.recorder.start()).rejects.toEqual({ kind: "unsupported" });
      expect(h.getUserMedia).not.toHaveBeenCalled();
    } finally {
      FakeMediaRecorder.supported = new Set(["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]);
    }
  });

  it("dispose() releases a live recording (unmount)", async () => {
    const h = harness();
    await h.recorder.start();
    h.recorder.dispose();
    for (const t of h.tracks) expect(t.stop).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- the upload

describe("transcribeDictation: one raw POST of the recording", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("posts the Blob to /me/dictation with the rounded duration and the Blob's type, and parses the result", async () => {
    const answer: DictationResult = { text: "Hola, esto es un dictado.", language: "es", durationMs: 3000 };
    const fetch = vi.fn(async () => json(200, answer));
    vi.stubGlobal("fetch", fetch);
    const blob = new Blob(["audio-bytes"], { type: "audio/webm;codecs=opus" });
    const result = await transcribeDictation({ blob, durationMs: 2999.6 });
    expect(result).toEqual(answer);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/api\/v1\/me\/dictation\?durationMs=3000$/);
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    expect(init.headers).toEqual({ "content-type": "audio/webm;codecs=opus" });
    expect(init.body).toBe(blob);
  });

  it("surfaces the API's fixed sentence on a refusal", async () => {
    const message = "You've used today's dictation minutes. They reset at midnight UTC.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(429, { error: { code: "dictation_cap", message } })),
    );
    const blob = new Blob(["x"], { type: "audio/mp4" });
    await expect(transcribeDictation({ blob, durationMs: 1000 })).rejects.toMatchObject({
      status: 429,
      code: "dictation_cap",
      message,
    });
  });

  it("api.postRaw keeps the JSON calls' parsing: a response that does not match the schema is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(200, { nope: true })),
    );
    await expect(
      api.postRaw("/api/v1/me/dictation?durationMs=1", {
        body: new Blob(["x"]),
        contentType: "audio/webm",
        schema: DictationResult,
      }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("the mutation refreshes the member's minutes once it settles", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(200, { text: "x", language: "es", durationMs: 1000 })),
    );
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const options = transcribeMutation(client);
    const mutation = client.getMutationCache().build(client, options);
    await mutation.execute({ blob: new Blob(["x"], { type: "audio/webm" }), durationMs: 1000 });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: dictationKeys.mine });
  });
});

// ---------------------------------------------------------------- keyboard (Task 2)

describe("shortcutAction: hold Control+M in a focused composer to talk", () => {
  const key = { key: "m", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false };

  it("starts push-to-talk with Control+M when idle and focused", () => {
    expect(shortcutAction({ ...key, ctrlKey: true, focused: true, phase: "idle" })).toBe("start-ptt");
    expect(shortcutAction({ ...key, key: "M", ctrlKey: true, focused: true, phase: "idle" })).toBe(
      "start-ptt",
    );
  });

  it("review IN-10: never ⌘M (Minimize on macOS) nor a ⌘ or Shift combination", () => {
    expect(shortcutAction({ ...key, metaKey: true, focused: true, phase: "idle" })).toBeNull();
    expect(shortcutAction({ ...key, ctrlKey: true, metaKey: true, focused: true, phase: "idle" })).toBeNull();
    expect(
      shortcutAction({ ...key, ctrlKey: true, shiftKey: true, focused: true, phase: "idle" }),
    ).toBeNull();
    expect(DICTATION_SHORTCUT_LABEL).toBe("Control+M");
  });

  it("ignores a held key's repeats, an unfocused composer, a missing modifier, Alt, and a running dictation", () => {
    expect(shortcutAction({ ...key, ctrlKey: true, repeat: true, focused: true, phase: "idle" })).toBeNull();
    expect(shortcutAction({ ...key, ctrlKey: true, focused: false, phase: "idle" })).toBeNull();
    expect(shortcutAction({ ...key, focused: true, phase: "idle" })).toBeNull();
    expect(shortcutAction({ ...key, ctrlKey: true, altKey: true, focused: true, phase: "idle" })).toBeNull();
    expect(shortcutAction({ ...key, ctrlKey: true, focused: true, phase: "recording" })).toBeNull();
    expect(shortcutAction({ ...key, key: "n", ctrlKey: true, focused: true, phase: "idle" })).toBeNull();
  });
});

describe("releaseAction: letting go finishes push-to-talk", () => {
  it("M or Control released during push-to-talk is Done", () => {
    for (const k of ["m", "M", "Control"]) expect(releaseAction({ key: k, pushToTalk: true })).toBe("done");
  });

  it("anything else, or a click-started recording, is nothing", () => {
    expect(releaseAction({ key: "Shift", pushToTalk: true })).toBeNull();
    expect(releaseAction({ key: "Meta", pushToTalk: true })).toBeNull();
    expect(releaseAction({ key: "m", pushToTalk: false })).toBeNull();
  });
});

describe("recordingKeyAction: Enter and Esc while dictating never reach the composer", () => {
  type Phase = Parameters<typeof recordingKeyAction>[0]["phase"];
  const none = { shiftKey: false, ctrlKey: false, metaKey: false, altKey: false };
  const k = (key: string, phase: Phase, shiftKey = false) =>
    recordingKeyAction({ ...none, key, shiftKey, phase });

  it("recording: Esc cancels, Enter is Done, Shift+Enter stays a newline", () => {
    expect(k("Escape", "recording")).toBe("cancel");
    expect(k("Enter", "recording")).toBe("done");
    expect(k("Enter", "recording", true)).toBeNull();
    expect(k("a", "recording")).toBeNull();
  });

  it("review WR-07: every other Enter combination is swallowed while dictating, so no submit shortcut fires", () => {
    const combos = [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { ctrlKey: true, shiftKey: true },
      { metaKey: true, shiftKey: true },
      { altKey: true, shiftKey: true },
    ];
    for (const phase of ["requesting", "recording", "transcribing"] as const) {
      for (const combo of combos) {
        expect(recordingKeyAction({ ...none, ...combo, key: "Enter", phase }), JSON.stringify(combo)).toBe(
          "swallow",
        );
      }
    }
    expect(
      recordingKeyAction({ ...none, metaKey: true, shiftKey: true, key: "Enter", phase: "idle" }),
    ).toBeNull();
  });

  it("while the browser asks or the text is on its way, Esc cancels and Enter is swallowed (nothing sends early)", () => {
    expect(k("Escape", "requesting")).toBe("cancel");
    expect(k("Enter", "requesting")).toBe("swallow");
    // Review IN-06: the clip is already sent and counted; Esc no longer throws its text away.
    expect(k("Escape", "transcribing")).toBe("swallow");
    expect(k("Enter", "transcribing")).toBe("swallow");
  });

  it("idle: nothing", () => {
    expect(k("Escape", "idle")).toBeNull();
    expect(k("Enter", "idle")).toBeNull();
  });
});

// ---------------------------------------------------------------- limits (Task 2)

describe("recordingLimitMs: 5 minutes, or what is left of today's minutes", () => {
  it("is the smaller of the clip limit and today's remaining minutes", () => {
    expect(recordingLimitMs({ cap: 60, secondsUsedToday: 3570 })).toBe(30_000);
    expect(recordingLimitMs({ cap: 60, secondsUsedToday: 0 })).toBe(300_000);
    expect(recordingLimitMs({ cap: 60, secondsUsedToday: 0, maxSeconds: 120 })).toBe(120_000);
  });

  it("is 0 at or over the cap, and the button then says why", () => {
    expect(recordingLimitMs({ cap: 60, secondsUsedToday: 3600 })).toBe(0);
    expect(recordingLimitMs({ cap: 60, secondsUsedToday: 4000 })).toBe(0);
    expect(dictationBlockedReason(0)).toBe("You've used today's dictation minutes.");
    expect(dictationBlockedReason(30_000)).toBeNull();
  });

  it("the auto-stop note names the limit that stopped it", () => {
    expect(autoStopNote(300_000)).toBe("Stopped at 5 minutes.");
    expect(autoStopNote(30_000)).toBe("Stopped: today's dictation minutes are used.");
  });
});

describe("the recorder stops by itself at maxMs", () => {
  it("resolves autoStopped once the limit passes, and tells the caller", async () => {
    const onAutoStop = vi.fn();
    const h = harness({ maxMs: 30_000, onAutoStop });
    await h.recorder.start();
    h.media().emit("abc");
    h.advance(29_900);
    expect(onAutoStop).not.toHaveBeenCalled();
    h.advance(200);
    expect(onAutoStop).toHaveBeenCalledTimes(1);
    const result = await h.recorder.stop();
    expect(result).toMatchObject({ autoStopped: true, durationMs: 30_000 });
    for (const t of h.tracks) expect(t.stop).toHaveBeenCalled();
  });
});

describe("the microphone goes away mid-recording (review WR-04)", () => {
  it("a track that ends tells the caller once, and Done keeps what was recorded", async () => {
    const onInterrupted = vi.fn();
    const h = harness({ onInterrupted });
    await h.recorder.start();
    h.media().emit("abc");
    h.advance(4_000);
    h.tracks[0]?.end();
    h.tracks[1]?.end();
    expect(onInterrupted).toHaveBeenCalledTimes(1);
    const result = await h.recorder.stop();
    expect(await result?.blob.text()).toBe("abc|tail");
    expect(result?.durationMs).toBe(4_000);
    for (const t of h.tracks) expect(t.stop).toHaveBeenCalled();
    expect(h.snapshots.at(-1)?.phase).toBe("idle");
  });

  it("a recorder that stops by itself before anyone asks keeps its clip for the next stop()", async () => {
    const onInterrupted = vi.fn();
    const h = harness({ onInterrupted });
    await h.recorder.start();
    h.media().emit("abc");
    h.advance(2_000);
    h.media().endByItself();
    await Promise.resolve();
    await Promise.resolve();
    expect(onInterrupted).toHaveBeenCalledTimes(1);
    const result = await h.recorder.stop();
    expect(await result?.blob.text()).toBe("abc|tail");
    // Given once.
    expect(await h.recorder.stop()).toBeNull();
  });

  it("Done on a recorder that went inactive and never fires stop still resolves, with the chunks", async () => {
    const h = harness();
    await h.recorder.start();
    h.media().emit("abc");
    h.media().firesStop = false;
    h.media().state = "inactive";
    const pending = h.recorder.stop();
    h.runTimeouts();
    const result = await pending;
    expect(await result?.blob.text()).toBe("abc");
    for (const t of h.tracks) expect(t.stop).toHaveBeenCalled();
  });

  it("a recorder error tells the caller, and the clip so far is kept", async () => {
    const onInterrupted = vi.fn();
    const h = harness({ onInterrupted });
    await h.recorder.start();
    h.media().emit("abc");
    h.media().onerror?.();
    expect(onInterrupted).toHaveBeenCalledTimes(1);
    const result = await h.recorder.stop();
    expect(await result?.blob.text()).toBe("abc|tail");
  });

  it("a stop() that throws keeps the clip instead of dropping it", async () => {
    const h = harness();
    await h.recorder.start();
    h.media().emit("abc");
    h.media().stop = () => {
      throw new Error("InvalidStateError");
    };
    const result = await h.recorder.stop();
    expect(await result?.blob.text()).toBe("abc");
  });

  it("dispose() while a stop is pending settles it with nothing", async () => {
    const h = harness();
    await h.recorder.start();
    h.media().firesStop = false;
    const pending = h.recorder.stop();
    h.recorder.dispose();
    expect(await pending).toBeNull();
    for (const t of h.tracks) expect(t.stop).toHaveBeenCalled();
  });

  it("the fixed line says the clip is still transcribed", () => {
    expect(MIC_LOST_NOTE).toBe("The microphone stopped. Transcribing what was recorded.");
  });

  it("a normal Done is no interruption", async () => {
    const onInterrupted = vi.fn();
    const h = harness({ onInterrupted });
    await h.recorder.start();
    await h.recorder.stop();
    expect(onInterrupted).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- the blocked microphone (Task 2)

describe("micBlockedMessage: one line on how to allow the microphone", () => {
  it("in a browser: the site settings", () => {
    expect(micBlockedMessage({ desktop: false })).toBe(
      "Microphone blocked. Allow it for this site in your browser's site settings, then try again.",
    );
  });

  it("in the desktop app: the system's privacy settings, per platform", () => {
    expect(micBlockedMessage({ desktop: true, platform: "mac" })).toBe(
      "Microphone blocked. Allow Tandem in System Settings › Privacy & Security › Microphone, then try again.",
    );
    expect(micBlockedMessage({ desktop: true, platform: "windows" })).toBe(
      "Microphone blocked. Allow Tandem in Settings › Privacy & security › Microphone, then try again.",
    );
    expect(micBlockedMessage({ desktop: true, platform: "linux" })).toBe(
      "Microphone blocked. Allow microphone access for Tandem in your system settings, then try again.",
    );
  });

  it("recorderErrorMessage: denied is that line, no_device and the rest their own", () => {
    const ctx = { desktop: false } as const;
    expect(recorderErrorMessage({ kind: "denied" }, ctx)).toBe(micBlockedMessage(ctx));
    expect(recorderErrorMessage({ kind: "no_device" }, ctx)).toBe(
      "No microphone found. Connect one and try again.",
    );
    expect(recorderErrorMessage({ kind: "unsupported" }, ctx)).toBe(
      "This browser can't record audio for dictation.",
    );
    expect(recorderErrorMessage({ kind: "failed" }, ctx)).toBe("The microphone couldn't start. Try again.");
  });

  it("platformOf reads the desktop bridge first, then the user agent", () => {
    expect(platformOf("darwin", "")).toBe("mac");
    expect(platformOf("win32", "")).toBe("windows");
    expect(platformOf("linux", "")).toBe("linux");
    expect(platformOf(undefined, "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)")).toBe("mac");
    expect(platformOf(undefined, "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
    expect(platformOf(undefined, "Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux");
  });
});

describe("bandLevels: five voice bands of an analyser's spectrum, 0…1", () => {
  it("silence is five zeros, a loud spectrum caps at 1", () => {
    expect(bandLevels(new Uint8Array(128))).toEqual([0, 0, 0, 0, 0]);
    const loud = bandLevels(new Uint8Array(128).fill(255));
    expect(loud).toHaveLength(5);
    for (const l of loud) expect(l).toBe(1);
  });

  it("a mid-level spectrum lands strictly between", () => {
    for (const l of bandLevels(new Uint8Array(128).fill(60))) {
      expect(l).toBeGreaterThan(0);
      expect(l).toBeLessThan(1);
    }
  });
});
