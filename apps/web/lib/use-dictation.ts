"use client";

import { DICTATION_MAX_MS } from "@ocw/contracts";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { errorMessage } from "./api";
import {
  createDictationRecorder,
  type DictationRecorder,
  type DictationRecorderError,
  dictationSupported,
  insertAtCaret,
  type MediaRecorderCtor,
} from "./dictation";
import { useMyDictation, useTranscribe } from "./dictation-queries";
import { useCan } from "./permissions";

/**
 * 07.13.1.1.5 D-06: the one dictation hook every composer mounts. It records, posts once and inserts the text at the
 * caret saved when recording started; it never sends anything. The API decides access again on every upload.
 */

export type DictationPhase = "idle" | "requesting" | "recording" | "transcribing";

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
const DENIED = "Microphone blocked. Allow it for this site in your browser's site settings, then try again.";

function recorderErrorMessage(err: DictationRecorderError): string {
  switch (err.kind) {
    case "denied":
      return DENIED;
    case "no_device":
      return "No microphone found. Connect one and try again.";
    case "unsupported":
      return "This browser can't record audio for dictation.";
    default:
      return "The microphone couldn't start. Try again.";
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
  onValueChange: (next: string) => void;
  disabled?: boolean;
}): Dictation {
  const canUse = useCan("dictation.use");
  // Feature detection after mount: SSR and the first client render agree (no microphone on the server).
  const [supported, setSupported] = useState(false);
  useEffect(() => {
    setSupported(dictationSupported(window));
  }, []);
  const mine = useMyDictation(canUse && supported);
  const transcribe = useTranscribe();
  const available = canUse && supported && mine.data?.available === true;
  const limitMs = DICTATION_MAX_MS;
  const blockedReason: string | null = null;

  const [phase, setPhase] = useState<DictationPhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<readonly number[]>(SILENT);
  const [announcement, setAnnouncement] = useState("");

  const recorderRef = useRef<DictationRecorder | null>(null);
  const caretRef = useRef(0);
  /** Bumped by every start and cancel: a transcript that arrives for an older run is dropped. */
  const runRef = useRef(0);
  const mountedRef = useRef(true);
  // The latest text and setter, read when the transcript arrives (the member may have typed meanwhile).
  const valueRef = useRef(value);
  valueRef.current = value;
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;
  const transcribeRef = useRef(transcribe.mutateAsync);
  transcribeRef.current = transcribe.mutateAsync;

  const off = !available || disabled || blockedReason !== null;

  const start = useCallback(() => {
    if (recorderRef.current) return;
    const textarea = textareaRef.current;
    caretRef.current =
      textarea && document.activeElement === textarea ? textarea.selectionEnd : valueRef.current.length;
    const run = ++runRef.current;
    const recorder = createDictationRecorder({
      getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
      MediaRecorder: window.MediaRecorder as unknown as MediaRecorderCtor,
      now: () => performance.now(),
      setInterval: (fn, ms) => window.setInterval(fn, ms),
      clearInterval: (id) => window.clearInterval(id as number),
      maxMs: limitMs,
      onChange: (s) => {
        if (!mountedRef.current || run !== runRef.current) return;
        if (s.phase !== "idle") setPhase(s.phase);
        setElapsedMs(s.elapsedMs);
        setLevels(s.levels);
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
        setPhase("idle");
        const message = recorderErrorMessage(err);
        setAnnouncement(message);
        toast.error(message);
      },
    );
  }, [textareaRef]);

  const cancel = useCallback(() => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    runRef.current++;
    recorder?.dispose();
    setPhase((p) => {
      if (p !== "idle") setAnnouncement("Dictation cancelled");
      return "idle";
    });
    setElapsedMs(0);
    setLevels(SILENT);
  }, []);

  const done = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    const run = runRef.current;
    const result = await recorder.stop();
    if (recorderRef.current === recorder) recorderRef.current = null;
    if (run !== runRef.current || !mountedRef.current) return;
    setLevels(SILENT);
    if (!result || result.blob.size === 0) {
      // Done before the microphone opened: nothing was recorded.
      cancel();
      return;
    }
    setPhase("transcribing");
    setAnnouncement("Transcribing…");
    try {
      const { text } = await transcribeRef.current({ blob: result.blob, durationMs: result.durationMs });
      if (run !== runRef.current || !mountedRef.current) return;
      const next = insertAtCaret(valueRef.current, caretRef.current, text);
      onValueChangeRef.current(next.value);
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
        setPhase("idle");
        setElapsedMs(0);
      }
    }
  }, [cancel, textareaRef]);

  const toggle = useCallback(() => {
    if (recorderRef.current) {
      void done();
      return;
    }
    if (off || phase !== "idle") return;
    start();
  }, [done, off, phase, start]);

  // Unmount releases the microphone and drops any transcript still on its way.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runRef.current++;
      recorderRef.current?.dispose();
      recorderRef.current = null;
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
