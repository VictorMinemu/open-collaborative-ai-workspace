/**
 * 07.13.1.1.5 D-05, D-06, ADR-0052: the browser half of dictation. The audio stays in memory (the recorder's chunks)
 * until it is posted once to the API, and is never stored: no IndexedDB, cache or local storage. Everything here is
 * pure or takes its browser APIs as arguments, so it runs in node tests with fakes.
 */

import { DICTATION_MAX_MS, DICTATION_RECORDER_BITS_PER_SECOND } from "@ocw/contracts";

// ---------------------------------------------------------------- pure helpers

/** What `dictationSupported` reads from `window` (a structural subset, so tests pass plain objects). */
export interface DictationEnv {
  isSecureContext?: boolean;
  MediaRecorder?: unknown;
  navigator?: { mediaDevices?: { getUserMedia?: unknown } };
}

/** The browser can record: a secure context, `MediaRecorder` and `getUserMedia` (D-06). */
export function dictationSupported(env: DictationEnv): boolean {
  return (
    env.isSecureContext === true &&
    typeof env.MediaRecorder === "function" &&
    typeof env.navigator?.mediaDevices?.getUserMedia === "function"
  );
}

/** Recording types in order of preference; the API accepts each (codec parameters aside). */
const RECORDING_MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"] as const;

/** The first type the browser records, else null (D-06: webm/opus, else webm, else mp4 for Safari). */
export function pickRecordingMime(isTypeSupported: (type: string) => boolean): string | null {
  for (const type of RECORDING_MIMES) {
    try {
      if (isTypeSupported(type)) return type;
    } catch {
      // A browser that throws for a type does not record it.
    }
  }
  return null;
}

/**
 * Inserts a transcript at `caret` in `value`: trimmed, with a space before it only when the text before needs one and
 * a space after it only when the text after starts a word. The caret lands right after the inserted words. A caret out
 * of range is clamped (the member may have edited while recording); a blank transcript changes nothing.
 */
export function insertAtCaret(value: string, caret: number, text: string): { value: string; caret: number } {
  const at = Math.min(Math.max(0, Math.trunc(Number.isFinite(caret) ? caret : value.length)), value.length);
  const words = text.trim();
  if (!words) return { value, caret: at };
  const before = value.slice(0, at);
  const after = value.slice(at);
  const lead = before.length > 0 && !/[\s([{¿¡"“'‘]$/.test(before) ? " " : "";
  const trail = after.length > 0 && !/^[\s.,;:!?)\]}…"”'’]/.test(after) ? " " : "";
  const head = `${before}${lead}${words}`;
  return { value: `${head}${trail}${after}`, caret: head.length };
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Review WR-05: where the caret saved when recording started (`caret` in `before`) is in `now`, the text after the
 * member kept editing while dictating. The text before the caret still there → the same place; else the text after it
 * still there → just before it; else the end. A place carried through edits never lands inside a word (it moves to
 * the word's end). Unchanged text keeps the caret exactly.
 */
export function mapCaret(before: string, caret: number, now: string): number {
  const at = Math.min(Math.max(0, Math.trunc(Number.isFinite(caret) ? caret : before.length)), before.length);
  if (now === before) return at;
  const head = before.slice(0, at);
  const tail = before.slice(at);
  let pos: number;
  if (head && now.startsWith(head)) pos = head.length;
  else if (now.endsWith(tail)) pos = now.length - tail.length;
  else if (!head) pos = 0;
  else pos = now.length;
  while (pos > 0 && pos < now.length && WORD_CHAR.test(now[pos - 1] ?? "") && WORD_CHAR.test(now[pos] ?? ""))
    pos++;
  return pos;
}

/** `m:ss` (65 000 → "1:05"). */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// ---------------------------------------------------------------- keyboard (D-06)

/** Every dictation phase the composer shows. */
export type DictationPhase = "idle" | "requesting" | "recording" | "transcribing";

/**
 * Review IN-10: push-to-talk is Control+M on every platform, never ⌘M (Minimize in every macOS app and browser, and
 * in the desktop app's Window menu) and never with Shift (Ctrl+Shift+M is the browsers' profile / device-mode key).
 * Control+M is bound by no browser or OS shortcut a page cannot take, and on a Mac Control is a key of its own.
 */
export const DICTATION_SHORTCUT_LABEL = "Control+M";

/**
 * Control+M held in this composer's focused textarea starts push-to-talk. Repeats of a held key, ⌘, Alt or Shift
 * combinations and a dictation already running do nothing.
 */
export function shortcutAction(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  focused: boolean;
  phase: DictationPhase;
}): "start-ptt" | null {
  if (!e.focused || e.repeat || e.altKey || e.metaKey || e.shiftKey || e.phase !== "idle") return null;
  if (!e.ctrlKey) return null;
  return e.key.toLowerCase() === "m" ? "start-ptt" : null;
}

/** Releasing M or Control during push-to-talk finishes the recording. */
export function releaseAction(e: { key: string; pushToTalk: boolean }): "done" | null {
  if (!e.pushToTalk) return null;
  return e.key.toLowerCase() === "m" || e.key === "Control" ? "done" : null;
}

/**
 * Enter and Esc while this composer dictates: Esc cancels (but is swallowed once the clip is being transcribed, review
 * IN-06), Enter is Done while recording and is swallowed while the
 * browser asks or the text is on its way, so the composer never sends mid-dictation (T-04-03). Only a plain
 * Shift+Enter passes (a newline in the still-editable textarea); review WR-07: every other Enter combination (⌘/Ctrl
 * +Enter, ⌘/Ctrl+Shift+Enter, Alt+Enter …) is swallowed, so no submit or steer shortcut of any composer or dialog fires
 * while dictating.
 */
export function recordingKeyAction(e: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  phase: DictationPhase;
}): "cancel" | "done" | "swallow" | null {
  if (e.phase === "idle") return null;
  // Review IN-06: once the clip is on its way it is counted; Esc then keeps the text instead of dropping it.
  if (e.key === "Escape") return e.phase === "transcribing" ? "swallow" : "cancel";
  if (e.key !== "Enter") return null;
  const modified = e.ctrlKey || e.metaKey || e.altKey;
  if (e.shiftKey && !modified) return null;
  return e.phase === "recording" && !modified ? "done" : "swallow";
}

// ---------------------------------------------------------------- one dictation per page (review IN-07)

/** The composer dictating on this page, if any: one microphone and one Enter target at a time. */
let pageDictation: symbol | null = null;

export const ANOTHER_DICTATION_NOTE = "Another composer is dictating. Finish it first.";

/** Takes the page's dictation for `owner`; false while another composer holds it. */
export function claimDictation(owner: symbol): boolean {
  if (pageDictation !== null && pageDictation !== owner) return false;
  pageDictation = owner;
  return true;
}

/** Gives the page's dictation back; only its holder can. */
export function releaseDictation(owner: symbol): void {
  if (pageDictation === owner) pageDictation = null;
}

// ---------------------------------------------------------------- limits (D-05, D-06)

/** The smaller of the clip limit (5 minutes, or the API's `maxSeconds`) and today's remaining minutes; 0 = none left. */
export function recordingLimitMs({
  cap,
  secondsUsedToday,
  maxSeconds,
}: {
  cap: number;
  secondsUsedToday: number;
  maxSeconds?: number;
}): number {
  const clip = Math.min(DICTATION_MAX_MS, maxSeconds !== undefined ? maxSeconds * 1000 : DICTATION_MAX_MS);
  const left = (cap * 60 - secondsUsedToday) * 1000;
  return left <= 0 ? 0 : Math.min(clip, left);
}

/** Review WR-04: the one line when the microphone went away mid-recording; what was recorded is still transcribed. */
export const MIC_LOST_NOTE = "The microphone stopped. Transcribing what was recorded.";

/** Why the microphone is off for the rest of the day, else null. */
export function dictationBlockedReason(limitMs: number): string | null {
  return limitMs <= 0 ? "You've used today's dictation minutes." : null;
}

/** The one note after the recorder stopped itself. */
export function autoStopNote(limitMs: number): string {
  return limitMs >= DICTATION_MAX_MS
    ? "Stopped at 5 minutes."
    : "Stopped: today's dictation minutes are used.";
}

// ---------------------------------------------------------------- the blocked microphone (D-06, D-07)

export type DictationPlatform = "mac" | "windows" | "linux" | "other";

/** The platform from the desktop bridge (`process.platform`) when there is one, else from the user agent. */
export function platformOf(desktopPlatform: string | undefined, userAgent: string): DictationPlatform {
  const p = desktopPlatform ?? "";
  if (p === "darwin" || (!p && /Mac OS X|Macintosh/.test(userAgent))) return "mac";
  if (p === "win32" || (!p && /Windows/.test(userAgent))) return "windows";
  if (p === "linux" || (!p && /Linux|X11/.test(userAgent))) return "linux";
  return "other";
}

export interface MicContext {
  desktop: boolean;
  platform?: DictationPlatform;
}

/** One line on how to allow the microphone, worded for the browser or for the desktop app. */
export function micBlockedMessage({ desktop, platform }: MicContext): string {
  if (!desktop)
    return "Microphone blocked. Allow it for this site in your browser's site settings, then try again.";
  if (platform === "mac")
    return "Microphone blocked. Allow Tandem in System Settings › Privacy & Security › Microphone, then try again.";
  if (platform === "windows")
    return "Microphone blocked. Allow Tandem in Settings › Privacy & security › Microphone, then try again.";
  return "Microphone blocked. Allow microphone access for Tandem in your system settings, then try again.";
}

export function recorderErrorMessage(err: DictationRecorderError, ctx: MicContext): string {
  switch (err.kind) {
    case "denied":
      return micBlockedMessage(ctx);
    case "no_device":
      return "No microphone found. Connect one and try again.";
    case "unsupported":
      return "This browser can't record audio for dictation.";
    default:
      return "The microphone couldn't start. Try again.";
  }
}

// ---------------------------------------------------------------- live levels

/** Bin ranges of a 128-bin spectrum (fftSize 256 at 44.1–48 kHz, ~180 Hz a bin) covering the voice, ~90 Hz–4 kHz. */
const BANDS: ReadonlyArray<readonly [number, number]> = [
  [1, 3],
  [3, 6],
  [6, 10],
  [10, 15],
  [15, 23],
];

/** Five 0…1 levels from an analyser's byte frequency data: each band's mean, lifted so speech fills the bars. */
export function bandLevels(bins: ArrayLike<number>): number[] {
  return BANDS.map(([from, to]) => {
    let sum = 0;
    let n = 0;
    for (let i = from; i < to && i < bins.length; i++) {
      sum += bins[i] ?? 0;
      n++;
    }
    const mean = n > 0 ? sum / n / 255 : 0;
    return Math.min(1, Math.round(Math.sqrt(mean) * 1.15 * 100) / 100);
  });
}

// ---------------------------------------------------------------- the recorder

export type RecorderPhase = "idle" | "requesting" | "recording";

export interface RecorderSnapshot {
  phase: RecorderPhase;
  elapsedMs: number;
  levels: number[];
}

export interface DictationRecorderError {
  kind: "denied" | "no_device" | "unsupported" | "failed";
}

export interface RecordingResult {
  blob: Blob;
  durationMs: number;
  mimeType: string;
  /** The recorder stopped itself at `maxMs`. */
  autoStopped: boolean;
}

export interface MediaTrackLike {
  stop(): void;
  /** `ended`: the device went away (unplugged, revoked, the tab's microphone blocked). */
  addEventListener?(type: "ended", listener: () => void): void;
}

export interface MediaStreamLike {
  getTracks(): ReadonlyArray<MediaTrackLike>;
}

export interface MediaRecorderLike {
  readonly state: string;
  readonly mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface MediaRecorderCtor {
  new (
    stream: MediaStreamLike,
    options: { mimeType: string; audioBitsPerSecond: number; audioBitrateMode: "constant" },
  ): MediaRecorderLike;
  isTypeSupported(type: string): boolean;
}

/** Five live input levels, 0…1 (an `AudioContext` analyser in the browser). */
export interface LevelMeter {
  read(): number[];
  close(): void;
}

export interface DictationRecorderDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike>;
  MediaRecorder: MediaRecorderCtor;
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
  /** For the grace after a stop whose `stop` event never comes; without it, that wait has no end. */
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(id: unknown): void;
  createMeter?: (stream: MediaStreamLike) => LevelMeter | null;
  /** The recording stops by itself here (5 minutes, or the member's remaining daily minutes). */
  maxMs: number;
  onChange(snapshot: RecorderSnapshot): void;
  /** Called once when the recorder stopped itself; the caller then takes the result with `stop()`. */
  onAutoStop?: () => void;
  /**
   * Review WR-04: called once when the microphone went away mid-recording (a track ended, the recorder errored or
   * stopped on its own); the caller then takes what was recorded with `stop()`.
   */
  onInterrupted?: () => void;
}

export interface DictationRecorder {
  /** Opens the microphone and records; rejects with a `DictationRecorderError`. */
  start(): Promise<void>;
  /** Stops and resolves the recording, or null when nothing was recorded (cancelled, never started). */
  stop(): Promise<RecordingResult | null>;
  /** Discards the recording and releases the microphone. */
  cancel(): Promise<void>;
  /** Same as `cancel`, synchronous (unmount). */
  dispose(): void;
}

const TIMESLICE_MS = 1_000;
const TICK_MS = 100;
/** How long Done waits for a `stop` event that may never come before it takes the chunks it has. */
const STOP_GRACE_MS = 1_500;
const SILENT = [0, 0, 0, 0, 0];

function errorKind(err: unknown): DictationRecorderError["kind"] {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError")
    return "denied";
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError")
    return "no_device";
  return "failed";
}

/**
 * One recording at a time: `idle` → `requesting` (the browser asks for the microphone) → `recording` → `idle`. Mono
 * at 32 kbps in one-second slices; every track is stopped on stop, cancel, error, auto-stop and dispose (T-04-01).
 */
export function createDictationRecorder(deps: DictationRecorderDeps): DictationRecorder {
  let phase: RecorderPhase = "idle";
  let stream: MediaStreamLike | null = null;
  let media: MediaRecorderLike | null = null;
  let meter: LevelMeter | null = null;
  let timer: unknown = null;
  let chunks: Blob[] = [];
  let startedAt = 0;
  let elapsedMs = 0;
  let levels = SILENT;
  let mimeType = "";
  let autoStopped = false;
  /** Bumped by cancel/dispose so a getUserMedia that resolves later is released at once. */
  let generation = 0;
  let finishing: Promise<RecordingResult | null> | null = null;
  // Review WR-04, per recording: who waits for the result, the result when nobody asked yet, when it ended.
  let settle: ((result: RecordingResult | null) => void) | null = null;
  let kept: RecordingResult | null = null;
  let endedAt: number | null = null;
  let finalized = false;
  let interrupted = false;
  let grace: unknown = null;

  const emit = () => deps.onChange({ phase, elapsedMs, levels: [...levels] });

  /** The recording's result, once: to whoever waits in `stop()`, else kept for the next `stop()`. */
  function finalize(ok: boolean) {
    if (finalized) return;
    finalized = true;
    if (grace !== null) deps.clearTimeout?.(grace);
    grace = null;
    // Clamped to the limit: the last tick may land a little past it, and the API refuses a clip over the limit.
    const end = endedAt ?? deps.now();
    const durationMs = Math.min(Math.max(0, end - startedAt), deps.maxMs > 0 ? deps.maxMs : Infinity);
    const result: RecordingResult | null = ok
      ? { blob: new Blob(chunks, { type: mimeType }), durationMs, mimeType, autoStopped }
      : null;
    if (media) {
      media.ondataavailable = null;
      media.onstop = null;
      media.onerror = null;
    }
    reset();
    const waiting = settle;
    settle = null;
    finishing = null;
    if (waiting) waiting(result);
    else kept = result;
  }

  /** The microphone went away by itself: tell the caller once (a Done in progress is no interruption). */
  function interrupt() {
    if (phase !== "recording" || interrupted || settle) return;
    interrupted = true;
    endedAt ??= deps.now();
    deps.onInterrupted?.();
  }

  function release() {
    if (timer !== null) deps.clearInterval(timer);
    timer = null;
    meter?.close();
    meter = null;
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
  }

  function reset() {
    release();
    media = null;
    chunks = [];
    elapsedMs = 0;
    levels = SILENT;
    phase = "idle";
    emit();
  }

  function tick() {
    if (phase !== "recording") return;
    elapsedMs = Math.max(0, deps.now() - startedAt);
    levels = meter?.read() ?? SILENT;
    emit();
    if (elapsedMs >= deps.maxMs && !finishing) {
      autoStopped = true;
      void stop();
      deps.onAutoStop?.();
    }
  }

  async function start(): Promise<void> {
    if (phase !== "idle") return;
    const type = pickRecordingMime((t) => deps.MediaRecorder.isTypeSupported(t));
    if (!type) throw { kind: "unsupported" } satisfies DictationRecorderError;
    const mine = ++generation;
    autoStopped = false;
    finishing = null;
    settle = null;
    kept = null;
    endedAt = null;
    finalized = false;
    interrupted = false;
    phase = "requesting";
    emit();
    let granted: MediaStreamLike;
    try {
      granted = await deps.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch (err) {
      if (mine === generation) reset();
      throw { kind: errorKind(err) } satisfies DictationRecorderError;
    }
    if (mine !== generation) {
      // Cancelled while the browser asked: release what it then granted.
      for (const track of granted.getTracks()) track.stop();
      return;
    }
    stream = granted;
    try {
      media = new deps.MediaRecorder(granted, {
        mimeType: type,
        audioBitsPerSecond: DICTATION_RECORDER_BITS_PER_SECOND,
        audioBitrateMode: "constant",
      });
      mimeType = media.mimeType || type;
      media.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      // Review WR-04: the recorder stops by itself when its tracks end, and fires `error` before stopping. Either way
      // the chunks so far are kept and the caller is told; a stop the caller asked for is no interruption.
      media.onstop = () => {
        if (!settle) interrupt();
        finalize(true);
      };
      media.onerror = () => interrupt();
      media.start(TIMESLICE_MS);
    } catch {
      reset();
      throw { kind: "failed" } satisfies DictationRecorderError;
    }
    for (const track of granted.getTracks()) {
      track.addEventListener?.("ended", () => {
        if (mine === generation) interrupt();
      });
    }
    meter = deps.createMeter?.(granted) ?? null;
    startedAt = deps.now();
    elapsedMs = 0;
    levels = SILENT;
    phase = "recording";
    timer = deps.setInterval(tick, TICK_MS);
    emit();
  }

  /**
   * Stops and resolves what was recorded. Always settles (review WR-04): a recorder that already stopped by itself
   * gives its kept clip; one that is inactive, or whose `stop()` throws, gives the chunks so far, at once or after a
   * short grace for the `stop` event that flushes the last chunk.
   */
  function stop(): Promise<RecordingResult | null> {
    if (finishing) return finishing;
    if (kept) {
      const result = kept;
      kept = null;
      return Promise.resolve(result);
    }
    const recorder = media;
    if (phase !== "recording" || !recorder || finalized) return Promise.resolve(null);
    endedAt ??= deps.now();
    if (timer !== null) deps.clearInterval(timer);
    timer = null;
    const pending = new Promise<RecordingResult | null>((resolve) => {
      settle = resolve;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        finalize(true);
        return;
      }
      if (!finalized && deps.setTimeout) grace = deps.setTimeout(() => finalize(true), STOP_GRACE_MS);
    });
    if (!finalized) finishing = pending;
    return pending;
  }

  function dispose() {
    generation++;
    if (media) {
      media.ondataavailable = null;
      media.onstop = null;
      media.onerror = null;
      try {
        if (media.state !== "inactive") media.stop();
      } catch {
        // Already stopped.
      }
    }
    if (grace !== null) deps.clearTimeout?.(grace);
    grace = null;
    finalized = true;
    kept = null;
    finishing = null;
    const waiting = settle;
    settle = null;
    if (phase !== "idle" || stream) reset();
    // A Done still waiting gets nothing (WR-04): its promise never hangs.
    waiting?.(null);
  }

  return {
    start,
    stop,
    cancel: async () => dispose(),
    dispose,
  };
}
