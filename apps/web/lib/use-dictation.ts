"use client";

import { DICTATION_MAX_MS } from "@ocw/contracts";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { errorMessage } from "./api";
import { useDesktop } from "./desktop";
import {
  ANOTHER_DICTATION_NOTE,
  autoStopNote,
  bandLevels,
  claimDictation,
  createDictationRecorder,
  type DictationPhase,
  type DictationRecorder,
  type DictationRecorderError,
  dictationBlockedReason,
  dictationSupported,
  insertAtCaret,
  type LevelMeter,
  type MediaRecorderCtor,
  type MediaStreamLike,
  MIC_LOST_NOTE,
  mapCaret,
  platformOf,
  recorderErrorMessage,
  recordingKeyAction,
  recordingLimitMs,
  releaseAction,
  releaseDictation,
  shortcutAction,
} from "./dictation";
import { useMyDictation, useTranscribe } from "./dictation-queries";
import { useCan } from "./permissions";

/**
 * 07.13.1.1.5 D-06: the one dictation hook every composer mounts. It records, posts once and inserts the text at the
 * caret saved when recording started; it never sends anything. The API decides access again on every upload.
 */

export type { DictationPhase };

export interface Dictation {
  /** `dictation.use` ∩ the organization's engine ∩ a browser that records (D-06). */
  available: boolean;
  /** The composer is closed to the member (archived, no prompt right), or `blockedReason` is set. */
  disabled: boolean;
  /** Why the microphone cannot start now (today's minutes used), else null. */
  blockedReason: string | null;
  phase: DictationPhase;
  elapsedMs: number;
  /** Where this recording stops by itself. */
  limitMs: number;
  levels: readonly number[];
  /** The polite live region's text. */
  announcement: string;
  toggle(): void;
  done(): void;
  cancel(): void;
}

const SILENT = [0, 0, 0, 0, 0] as const;

/** An `AudioContext` analyser on the recording's stream; closed with the recording. Null where there is none. */
function createAudioMeter(stream: MediaStreamLike): LevelMeter | null {
  const Ctx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  try {
    const ctx = new Ctx();
    const source = ctx.createMediaStreamSource(stream as MediaStream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);
    const bins = new Uint8Array(analyser.frequencyBinCount);
    return {
      read() {
        analyser.getByteFrequencyData(bins);
        return bandLevels(bins);
      },
      close() {
        source.disconnect();
        void ctx.close().catch(() => {});
      },
    };
  } catch {
    return null;
  }
}

export function useDictation({
  textareaRef,
  value,
  onValueChange,
  disabled = false,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  /** The new text and where its caret goes (a composer that detects @mentions runs its detection there). */
  onValueChange: (next: string, caret: number) => void;
  disabled?: boolean;
}): Dictation {
  const canUse = useCan("dictation.use");
  // Feature detection after mount: SSR and the first client render agree (no microphone on the server).
  const [supported, setSupported] = useState(false);
  useEffect(() => {
    setSupported(dictationSupported(window));
  }, []);
  const desktop = useDesktop();
  const mine = useMyDictation(canUse && supported);
  const transcribe = useTranscribe();
  const available = canUse && supported && mine.data?.available === true;
  const limitMs = mine.data
    ? recordingLimitMs({
        cap: mine.data.dailyMinutesCap,
        secondsUsedToday: mine.data.secondsUsedToday,
        maxSeconds: mine.data.maxSeconds,
      })
    : DICTATION_MAX_MS;
  const blockedReason = mine.data ? dictationBlockedReason(limitMs) : null;

  const [phase, setPhase] = useState<DictationPhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<readonly number[]>(SILENT);
  const [announcement, setAnnouncement] = useState("");

  const recorderRef = useRef<DictationRecorder | null>(null);
  const caretRef = useRef(0);
  /** The text when recording started, so the caret can be carried through edits made meanwhile (WR-05). */
  const startValueRef = useRef("");
  /** Bumped by every start and cancel: a transcript that arrives for an older run is dropped. */
  const runRef = useRef(0);
  const mountedRef = useRef(true);
  /** The recording was started by holding Control+M; releasing it finishes. */
  const pttRef = useRef(false);
  /** This composer's claim on the page's one dictation (review IN-07). */
  const ownerRef = useRef(Symbol("dictation"));
  // The latest values, read by the window listeners and when the transcript arrives (the member may have typed).
  const valueRef = useRef(value);
  valueRef.current = value;
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;
  const transcribeRef = useRef(transcribe.mutateAsync);
  transcribeRef.current = transcribe.mutateAsync;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const limitRef = useRef(limitMs);
  limitRef.current = limitMs;
  const off = !available || disabled || blockedReason !== null;
  const offRef = useRef(off);
  offRef.current = off;
  const micContextRef = useRef({
    desktop: false,
    platform: undefined as ReturnType<typeof platformOf> | undefined,
  });
  micContextRef.current = {
    desktop: desktop !== null,
    platform:
      typeof navigator === "undefined" ? undefined : platformOf(desktop?.platform, navigator.userAgent),
  };

  const cancel = useCallback(() => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    pttRef.current = false;
    runRef.current++;
    recorder?.dispose();
    releaseDictation(ownerRef.current);
    if (phaseRef.current !== "idle") setAnnouncement("Dictation cancelled");
    phaseRef.current = "idle";
    setPhase("idle");
    setElapsedMs(0);
    setLevels(SILENT);
  }, []);

  const done = useCallback(async () => {
    const recorder = recorderRef.current;
    pttRef.current = false;
    if (!recorder) return;
    const run = runRef.current;
    const result = await recorder.stop();
    if (recorderRef.current === recorder) recorderRef.current = null;
    if (run !== runRef.current || !mountedRef.current) return;
    setLevels(SILENT);
    if (!result || result.blob.size === 0) {
      // Done before the microphone opened (a quick tap of Control+M): nothing was recorded.
      cancel();
      return;
    }
    phaseRef.current = "transcribing";
    setPhase("transcribing");
    setAnnouncement("Transcribing…");
    try {
      const { text } = await transcribeRef.current({ blob: result.blob, durationMs: result.durationMs });
      if (run !== runRef.current || !mountedRef.current) return;
      // Review WR-05: the saved caret, carried through whatever the member typed while dictating.
      const now = valueRef.current;
      const next = insertAtCaret(now, mapCaret(startValueRef.current, caretRef.current, now), text);
      onValueChangeRef.current(next.value, next.caret);
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(next.caret, next.caret);
      });
      setAnnouncement("Dictation inserted");
    } catch (err) {
      if (run !== runRef.current || !mountedRef.current) return;
      // The API's fixed sentence (DICTATION_ERRORS), or the network line.
      const message = errorMessage(err);
      setAnnouncement(message);
      toast.error(message);
    } finally {
      if (run === runRef.current && mountedRef.current) {
        releaseDictation(ownerRef.current);
        phaseRef.current = "idle";
        setPhase("idle");
        setElapsedMs(0);
      }
    }
  }, [cancel, textareaRef]);

  const start = useCallback(() => {
    if (recorderRef.current || offRef.current || phaseRef.current !== "idle") return;
    // Review IN-07: one composer dictates at a time on a page (one microphone, one Enter target).
    if (!claimDictation(ownerRef.current)) {
      pttRef.current = false;
      setAnnouncement(ANOTHER_DICTATION_NOTE);
      toast.info(ANOTHER_DICTATION_NOTE);
      return;
    }
    const textarea = textareaRef.current;
    caretRef.current =
      textarea && document.activeElement === textarea ? textarea.selectionEnd : valueRef.current.length;
    startValueRef.current = valueRef.current;
    const run = ++runRef.current;
    const maxMs = limitRef.current;
    const recorder = createDictationRecorder({
      getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
      MediaRecorder: window.MediaRecorder as unknown as MediaRecorderCtor,
      now: () => performance.now(),
      setInterval: (fn, ms) => window.setInterval(fn, ms),
      clearInterval: (id) => window.clearInterval(id as number),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (id) => window.clearTimeout(id as number),
      createMeter: createAudioMeter,
      maxMs,
      onChange: (s) => {
        if (!mountedRef.current || run !== runRef.current) return;
        if (s.phase !== "idle") {
          phaseRef.current = s.phase;
          setPhase(s.phase);
        }
        setElapsedMs(s.elapsedMs);
        setLevels(s.levels);
      },
      onAutoStop: () => {
        if (run !== runRef.current) return;
        const note = autoStopNote(maxMs);
        toast.info(note);
        setAnnouncement(note);
        void done();
      },
      // Review WR-04: the microphone went away (unplugged, revoked): stop cleanly and keep what was recorded.
      onInterrupted: () => {
        if (run !== runRef.current) return;
        toast.info(MIC_LOST_NOTE);
        setAnnouncement(MIC_LOST_NOTE);
        void done();
      },
    });
    recorderRef.current = recorder;
    recorder.start().then(
      () => {
        if (run === runRef.current) setAnnouncement("Recording. Press Enter to insert, Escape to cancel.");
      },
      (err: DictationRecorderError) => {
        if (run !== runRef.current) return;
        recorderRef.current = null;
        pttRef.current = false;
        releaseDictation(ownerRef.current);
        phaseRef.current = "idle";
        setPhase("idle");
        const message = recorderErrorMessage(err, micContextRef.current);
        setAnnouncement(message);
        toast.error(message);
      },
    );
  }, [done, textareaRef]);

  const toggle = useCallback(() => {
    if (recorderRef.current) {
      void done();
      return;
    }
    start();
  }, [done, start]);

  // Keyboard: one capture-phase listener per mounted composer. Control+M (never ⌘M, review IN-10) held in this
  // textarea talks; while this composer dictates, Enter and Esc are taken here so its own handler never sends
  // (T-04-03).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const current = phaseRef.current;
      const dictating = recorderRef.current !== null || current !== "idle";
      if (dictating) {
        if (pttRef.current && e.ctrlKey && e.key.toLowerCase() === "m") {
          e.preventDefault();
          return;
        }
        if (e.isComposing) return;
        const action = recordingKeyAction({
          key: e.key,
          shiftKey: e.shiftKey,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          phase: current,
        });
        if (!action) return;
        e.preventDefault();
        // Immediate: no later listener, on the window or below it, sees the key (a composer's or dialog's submit).
        e.stopImmediatePropagation();
        if (action === "cancel") cancel();
        else if (action === "done") void done();
        return;
      }
      const textarea = textareaRef.current;
      const action = shortcutAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        repeat: e.repeat,
        focused: textarea !== null && document.activeElement === textarea,
        phase: current,
      });
      if (action !== "start-ptt" || offRef.current) return;
      e.preventDefault();
      pttRef.current = true;
      start();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (releaseAction({ key: e.key, pushToTalk: pttRef.current }) === "done") void done();
    };
    // The window lost focus mid push-to-talk: the key-up will never come, so finish now.
    const onBlur = () => {
      if (pttRef.current) void done();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [cancel, done, start, textareaRef]);

  // Unmount releases the microphone and drops any transcript still on its way.
  useEffect(() => {
    mountedRef.current = true;
    const owner = ownerRef.current;
    return () => {
      mountedRef.current = false;
      runRef.current++;
      recorderRef.current?.dispose();
      recorderRef.current = null;
      releaseDictation(owner);
    };
  }, []);

  return {
    available,
    disabled: disabled || blockedReason !== null,
    blockedReason,
    phase,
    elapsedMs,
    limitMs,
    levels,
    announcement,
    toggle,
    done: () => void done(),
    cancel,
  };
}
