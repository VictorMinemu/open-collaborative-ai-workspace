"use client";
import {
  AudioIntake,
  AudioSegmentAnswer,
  AudioSubmission,
  DICTATION_ENGINE_META,
  type DictationEngine,
  MEETING_AUDIO,
} from "@ocw/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { useMyDictation } from "@/lib/dictation-queries";
import { type OpenedAudio, readMeetingAudio } from "@/lib/meeting-audio";
import { action, lost, meetings, useMeetingRequest } from "./meeting-request";

const audio = meetings + "/audio";
const duration = (seconds: number) => `${Math.floor(seconds / 60)} min ${Math.floor(seconds % 60)} s`;
type Consent = {
  engine: DictationEngine;
  metered: boolean;
  parts: number;
  seconds: number;
  onProcess: () => void;
  onCancel: () => void;
};
export function AudioConsent({ engine, metered, parts, seconds, onProcess, onCancel }: Consent) {
  return (
    <section className="grid gap-3 rounded-lg border p-4">
      <h3 className="font-medium">
        {DICTATION_ENGINE_META[engine].label}
        {metered ? " · Metered" : ""}
      </h3>
      <p>
        {duration(seconds)} · {parts} {parts === 1 ? "part" : "parts"}, up to 5 minutes each
      </p>
      <p>Audio is processed temporarily and is not saved.</p>
      <p className="text-muted-foreground text-sm">
        {metered ? "Your organization may be charged for every part. " : ""}Your daily dictation limit
        applies. Leave this page and the temporary recording will be lost.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button className={action} onClick={onProcess}>
          Process audio
        </Button>
        <Button className={action} variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}
type Recovery = "charged" | "check" | null;
type Progress = {
  part: number;
  parts: number;
  seconds: number;
  recovery: Recovery;
  onRetry: () => void;
  onCancel: () => void;
};
export function AudioProgress({ part, parts, seconds, recovery, onRetry, onCancel }: Progress) {
  return (
    <section className="grid gap-3 rounded-lg border p-4">
      <p role="status">
        Part {part} of {parts} · {duration(seconds)} processed
      </p>
      <progress className="w-full" aria-label="Parts processed" value={part - 1} max={parts} />
      {recovery === "charged" && (
        <p>The last request may have reached the engine. You may be charged again if you retry.</p>
      )}
      {recovery === "check" && (
        <p>The last request is still being checked. No audio will be sent again until you confirm.</p>
      )}
      <div className="flex flex-wrap gap-2">
        {recovery && (
          <Button className={action} onClick={onRetry}>
            {recovery === "charged" ? "Retry this part" : "Check status"}
          </Button>
        )}
        <Button className={action} variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}
export function discardAudio(id: string) {
  void api.del(audio + "/" + id).catch(() => {
    /* The intake also has a short server expiry. */
  });
}

type Intake = { id: string; engine: DictationEngine; fragments: AudioSubmission["fragments"]; key?: string };
export function MeetingAudio({
  onReady,
  onCancel,
}: {
  onReady: (data: AudioSubmission) => void;
  onCancel: () => void;
}) {
  const audioId = useId();
  const settings = useMyDictation(true);
  const current = settings.data;
  const engine = current?.available ? current.engine : null;
  const opened = useRef<OpenedAudio | null>(null);
  const active = useRef<Intake | null>(null);
  const { busy, error, run, cancel } = useMeetingRequest();
  const [file, setFile] = useState<Pick<OpenedAudio, "parts" | "totalFrames"> | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [part, setPart] = useState(0);
  const [recovery, setRecovery] = useState<Recovery>(null);
  const [processing, setProcessing] = useState(false);
  useEffect(
    () => () => {
      opened.current?.close();
      opened.current = null;
      if (active.current) {
        active.current.fragments.length = 0;
        discardAudio(active.current.id);
        active.current = null;
      }
    },
    [],
  );
  const leave = () => {
    cancel();
    onCancel();
  };
  const process = () =>
    void run(
      async (signal) => {
        const source = opened.current;
        if (!source || !engine) return;
        setProcessing(true);
        let intake = active.current;
        if (!intake) {
          const status = await api.post(audio, {
            signal,
            schema: AudioIntake,
            body: { confirm: true, engine, totalFrames: source.totalFrames },
          });
          signal.throwIfAborted();
          intake = { id: status.id, engine, fragments: [] };
          active.current = intake;
        }
        if (intake.engine !== engine) {
          leave();
          return;
        }
        const path = audio + "/" + intake.id;
        let replace = "";
        if (recovery !== null) {
          const status = await api.get(path, { signal, schema: AudioIntake });
          signal.throwIfAborted();
          const last = status.segments[intake.fragments.length];
          if (last?.state === "processing") {
            setRecovery("check");
            return;
          }
          if (last && last.requestKey !== intake.key) {
            leave();
            return;
          }
          if (recovery === "check") {
            setRecovery("charged");
            return;
          }
          if (last) replace = "?replace=" + encodeURIComponent(last.requestKey);
        }
        setRecovery(null);
        for (let index = intake.fragments.length; index < source.parts; index++) {
          signal.throwIfAborted();
          setPart(index);
          const bytes = await source.part(index, signal);
          try {
            const key = crypto.randomUUID();
            intake.key = key;
            const reply = await api.postRaw(`${path}/segments/${index}/${key}${replace}`, {
              signal,
              schema: AudioSegmentAnswer,
              contentType: "audio/wav",
              body: new Blob([bytes], { type: "audio/wav" }),
            });
            signal.throwIfAborted();
            if (
              reply.part !== index ||
              reply.requestKey !== key ||
              reply.frames * 2 + 44 !== bytes.byteLength
            )
              throw new Error("Unverified part");
            intake.fragments.push({ requestKey: key, text: reply.text });
            replace = "";
          } finally {
            new Uint8Array(bytes).fill(0);
          }
        }
        const result = AudioSubmission.safeParse({ id: intake.id, fragments: intake.fragments });
        if (!result.success) {
          setInvalid(true);
          return;
        }
        intake.fragments.length = 0;
        active.current = null;
        onReady(result.data);
      },
      (err) => {
        if (lost(err)) {
          leave();
          return;
        }
        if (active.current) setRecovery("charged");
        else setProcessing(false);
      },
    );
  return (
    <section className="grid min-w-0 gap-3">
      <h2 className="font-medium text-lg">Upload audio</h2>
      <p className="text-muted-foreground text-sm">
        16-bit PCM WAV, mono or stereo, 8–96 kHz. Up to two hours, 230,400,044 bytes and 24 parts of five
        minutes each.
      </p>
      {error && <p role="alert">{error}</p>}
      {invalid ? (
        <div className="grid gap-2">
          <p role="alert">Choose a shorter 16-bit PCM WAV clip or a prepared transcript.</p>
          <Button className={action} variant="outline" onClick={leave}>
            Choose another source
          </Button>
        </div>
      ) : !engine ? (
        <>
          <p>
            {settings.isPending
              ? "Checking dictation…"
              : "Audio processing is unavailable. Ask an administrator about dictation or choose a prepared transcript."}
          </p>
          <Button className={action} onClick={leave} variant="outline">
            Cancel
          </Button>
        </>
      ) : !file ? (
        <>
          <label htmlFor={audioId} className="grid min-w-0 gap-1">
            Choose audio file
            <Input
              id={audioId}
              className="min-h-11"
              type="file"
              accept="audio/wav,.wav"
              disabled={busy}
              onChange={(e) => {
                const chosen = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (chosen)
                  void run(
                    async (signal) => {
                      const source = await readMeetingAudio(chosen, signal);
                      signal.throwIfAborted();
                      opened.current = source;
                      setFile({ parts: source.parts, totalFrames: source.totalFrames });
                    },
                    () => setInvalid(true),
                  );
              }}
            />
          </label>
          <Button className={action} variant="outline" onClick={leave}>
            Cancel
          </Button>
        </>
      ) : !processing ? (
        <AudioConsent
          engine={engine}
          metered={DICTATION_ENGINE_META[engine].metered}
          parts={file.parts}
          seconds={file.totalFrames / MEETING_AUDIO.rate}
          onProcess={process}
          onCancel={leave}
        />
      ) : (
        <AudioProgress
          part={part + 1}
          parts={file.parts}
          seconds={part * 300}
          recovery={busy ? null : recovery}
          onRetry={process}
          onCancel={leave}
        />
      )}
    </section>
  );
}
