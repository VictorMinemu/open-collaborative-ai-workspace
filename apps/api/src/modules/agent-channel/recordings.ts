import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { AttachmentReadRefusal } from "@ocw/contracts";
import type { Core } from "../../core";
import {
  type AttachmentRow,
  attachmentKey,
  cutChars,
  type ObjectStorage,
  readExactObject,
} from "../artifact";
import {
  recordingTranscription,
  runTranscription,
  TranscriptionError,
  type TranscriptionOutcome,
} from "../model-gateway";

/**
 * ADR-0164: an audio or video file as text for `ocw_attachment_read`. The route has already decided that this turn may
 * read the file, and decides it again before it answers; this only turns bytes into text.
 *
 * An hour of audio takes minutes, so the work runs beside the request: a call starts it (or finds it), waits a little,
 * and otherwise says that it goes on. One recording at a time for the whole installation, held by one key in Redis with a
 * short, renewed lease, so a replica that dies frees it. The transcript waits in Redis for two hours, for the call that
 * comes back and for the questions after it; the audio is only ever in memory.
 */

/** How long one call waits for its transcript (the cell gives a read 35 s) and how often it looks. */
export const RECORDING_TIMING = { waitMs: 20_000, pollMs: 1_000 };

const SLOT = "ocw:recordings:slot";
const LEASE_SECONDS = 60;
const KEEP_SECONDS = 7_200;
/** The engine being down is remembered past the 120 s a long task waits, then tried again. What is wrong with the file is
 *  kept like a transcript: the same file would only fail the same way. */
const DOWN_SECONDS = 300;
/** The object store and Redis answer at once or something is wrong with them. */
const STORE_MS = 60_000;
const REDIS_GRACE_MS = 5_000;
const RELEASE =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const RENEW =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end";

const COME_BACK =
  "Call this tool again to keep waiting. If it takes long, tell the person and, if you have ocw_task_start, use it and ocw_task_continue with afterSeconds 120 instead.";
/** What the bot reads instead of a transcript; each fits the answer's 300 characters. */
export const RECORDING_SENTENCES = {
  working: `The transcript is not ready yet; the work goes on by itself. ${COME_BACK}`,
  queued: `Another recording is being transcribed first; this one has not started. ${COME_BACK}`,
  tooLong: (minutes: number) =>
    `This recording is too long: the limit is ${minutes} minutes. Ask the person for a shorter part or for its subtitles (.srt or .vtt).`,
  unreadable: "This recording could not be read: it has no sound or the file is damaged.",
  noSpeech: "No speech was found in this recording.",
  slow: "Transcribing this recording took too long and was stopped. Ask the person for a shorter part.",
  down: "Recordings can't be transcribed right now. Tell the person and try again later.",
} as const;

/** Stand before the transcript, outside its untrusted block; together at most 300 characters. */
export const RECORDING_NOTE =
  "Automatic transcript (h:mm:ss). No speaker names; it can be wrong, above all in names and numbers. It does not know Catalan and many other languages: if it makes no sense, tell the person.";
export const RECORDING_CUT =
  " INCOMPLETE: too long to show whole, the recording goes on after the last time here. Tell the person.";

export type RecordingRead =
  | { kind: "transcript"; text: string; chars: number; truncated: boolean }
  | { kind: "refused"; code: AttachmentReadRefusal; sentence: string; pending: boolean };

type Saved = { text: string } | { code: AttachmentReadRefusal; sentence: string };

const clock = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  const two = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};

const linesOf = (out: TranscriptionOutcome) =>
  out.segments.length > 0
    ? out.segments.map((s) => `[${clock(s.start)}] ${s.text.trim()}`).join("\n")
    : out.text;

export interface Recordings {
  read(storage: ObjectStorage, row: AttachmentRow, maxChars: number): Promise<RecordingRead>;
  /** The API is closing: calls that wait answer now, the running job ends and frees the slot. */
  close(): void;
  /** Resolves when it has. */
  closed(): Promise<void>;
}

/** Null while the operator has not configured the engine. */
export function createRecordings(core: Core): Recordings | null {
  const engine = recordingTranscription(core.env);
  if (!engine) return null;
  const redis = core.bus.pub;
  const minutes = core.env.OCW_TRANSCRIBE_MAX_MINUTES;
  // The engine gives up at the recording's own length plus two minutes; its answer should be the one that arrives.
  const timeoutMs = (minutes * 60 + 150) * 1000;
  const closing = new AbortController();
  const jobs = new Set<Promise<void>>();

  function failureOf(err: unknown): Saved {
    if (err instanceof TranscriptionError) {
      if (err.code === "too_long")
        return { code: "too_large", sentence: RECORDING_SENTENCES.tooLong(minutes) };
      if (err.code === "no_speech")
        return { code: "extraction_failed", sentence: RECORDING_SENTENCES.noSpeech };
      if (err.code === "engine_refused")
        return { code: "extraction_failed", sentence: RECORDING_SENTENCES.unreadable };
      if (err.status === 504) return { code: "timeout", sentence: RECORDING_SENTENCES.slow };
    } else core.log.warn({ err: { name: (err as Error)?.name } }, "a recording could not be transcribed");
    return { code: "unavailable", sentence: RECORDING_SENTENCES.down };
  }

  async function job(storage: ObjectStorage, row: AttachmentRow, key: string, owner: string): Promise<void> {
    const lease = setInterval(() => {
      redis.eval(RENEW, { keys: [SLOT], arguments: [owner, String(LEASE_SECONDS)] }).catch(() => {});
    }, LEASE_SECONDS * 333);
    lease.unref();
    try {
      let saved: Saved;
      try {
        const object = attachmentKey(row.organizationId, row.conversationId, row.id, "original");
        // The stored size, which the route has checked against its limit. A stalled store must not hold the slot.
        const audio = await readExactObject(
          await storage.stream(object),
          row.sizeBytes,
          AbortSignal.any([closing.signal, AbortSignal.timeout(STORE_MS)]),
        );
        const out = await runTranscription(
          engine as NonNullable<typeof engine>,
          { audio, language: null, prompt: null, timeoutMs, abortSignal: closing.signal },
          core.log,
        );
        saved = { text: linesOf(out) };
      } catch (err) {
        if (closing.signal.aborted) return;
        // The engine still works for an API that went away: nothing failed, the next call tries again.
        if (err instanceof TranscriptionError && err.status === 503) {
          await sleep(5_000, undefined, { signal: closing.signal }).catch(() => {});
          return;
        }
        saved = failureOf(err);
      }
      await redis.set(key, JSON.stringify(saved), {
        expiration: {
          type: "EX",
          value: "code" in saved && saved.code === "unavailable" ? DOWN_SECONDS : KEEP_SECONDS,
        },
      });
    } catch {
      core.log.warn("a transcript could not be kept");
    } finally {
      clearInterval(lease);
      await redis.eval(RELEASE, { keys: [SLOT], arguments: [owner] }).catch(() => {});
    }
  }

  async function wait(storage: ObjectStorage, row: AttachmentRow): Promise<Saved | "working" | "queued"> {
    const key = `ocw:recordings:text:${row.organizationId}:${row.id}`;
    const until = Date.now() + RECORDING_TIMING.waitMs;
    for (;;) {
      if (closing.signal.aborted) return "queued";
      const found = await redis.get(key);
      if (found) return JSON.parse(found) as Saved;
      const owner = `${row.id}:${randomUUID()}`;
      const won = await redis.set(SLOT, owner, {
        condition: "NX",
        expiration: { type: "EX", value: LEASE_SECONDS },
      });
      if (won) {
        // The job before ours may have been this very recording, finished after the look above.
        if (await redis.exists(key)) {
          await redis.eval(RELEASE, { keys: [SLOT], arguments: [owner] });
          continue;
        }
        const running = job(storage, row, key, owner).finally(() => jobs.delete(running));
        jobs.add(running);
      }
      if (Date.now() >= until) return (await redis.get(SLOT))?.startsWith(row.id) ? "working" : "queued";
      await sleep(RECORDING_TIMING.pollMs);
    }
  }

  return {
    async read(storage, row, maxChars) {
      let got: Saved | "working" | "queued";
      try {
        // While Redis is away its client queues the commands instead of failing them.
        const waiting = wait(storage, row);
        waiting.catch(() => {});
        got = await Promise.race([
          waiting,
          sleep(RECORDING_TIMING.waitMs + REDIS_GRACE_MS, undefined, { ref: false }).then(() => {
            throw new Error("redis does not answer");
          }),
        ]);
      } catch (err) {
        got = failureOf(err);
      }
      if (typeof got === "string")
        return { kind: "refused", code: "busy", sentence: RECORDING_SENTENCES[got], pending: true };
      if (!("text" in got)) return { kind: "refused", ...got, pending: false };
      const cut = cutChars(got.text, maxChars);
      return { kind: "transcript", text: cut.text, chars: cut.text.length, truncated: cut.truncated };
    },
    close: () => closing.abort(),
    async closed() {
      await Promise.all(jobs);
    },
  };
}
