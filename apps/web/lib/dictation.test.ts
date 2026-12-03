import { DictationResult } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { api } from "./api";
import {
  createDictationRecorder,
  type DictationRecorderDeps,
  type DictationRecorderError,
  dictationSupported,
  formatElapsed,
  insertAtCaret,
  type MediaStreamLike,
  pickRecordingMime,
  type RecorderSnapshot,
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
    readonly options: { mimeType?: string; audioBitsPerSecond?: number },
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
  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.emit("|tail");
      this.onstop?.();
    });
  }
}

function harness(over: Partial<DictationRecorderDeps> = {}) {
  FakeMediaRecorder.instances = [];
  const tracks: FakeTrack[] = [{ stop: vi.fn<() => void>() }, { stop: vi.fn<() => void>() }];
  const stream: MediaStreamLike = { getTracks: () => tracks };
  const getUserMedia = vi.fn(async (_c: MediaStreamConstraints) => stream);
  let clock = 1_000;
  let tick: (() => void) | null = null;
  const cleared: unknown[] = [];
  const snapshots: RecorderSnapshot[] = [];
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
    expect(h.media().options).toEqual({ mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 32000 });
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
