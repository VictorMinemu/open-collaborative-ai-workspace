import { createOpenAI } from "@ai-sdk/openai";
import type { DictationEngine } from "@ocw/contracts";
import { APICallError, NoTranscriptGeneratedError, type TranscriptionModel, transcribe } from "ai";
import type { Env } from "../../config/env";
import type { SecretReference } from "../../lib/secret-store";
import { longFetch } from "./long-fetch";

/**
 * 07.13.1.1.5 (D-01, D-05, ADR-0052): the only place a transcription model is built, like every model here (P-04),
 * always a provider instance with an explicit key and base URL. One adapter, `@ai-sdk/openai`'s `.transcription()`,
 * serves all three engines because Groq and speaches (the self-hosted Whisper) are OpenAI-compatible. Never a
 * subscription. Failures are classified from status and type only: the AI SDK error object carries the multipart
 * request body (the audio and the prompt included), so it is never logged, copied or rethrown.
 */

export const GROQ_TRANSCRIPTION_BASE_URL = "https://api.groq.com/openai/v1";
export const OPENAI_TRANSCRIPTION_BASE_URL = "https://api.openai.com/v1";
/** One engine call's deadline (a 5-minute clip on a CPU engine takes about a minute). */
export const DICTATION_ENGINE_TIMEOUT_MS = 120_000;
/** The self-hosted engine has no key; speaches ignores the bearer, the client library needs one. */
const SELF_HOSTED_PLACEHOLDER_KEY = "ocw-internal";

/** The fields of a Settings › Models provider row the reuse rule reads. */
export interface ModelsKeyCandidate {
  provider: string;
  enabled: boolean;
  secretRef: SecretReference | null;
  baseUrl: string | null;
}

const trimSlash = (url: string) => url.replace(/\/+$/u, "");
const isGroqHost = (url: string | null) => {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname.toLowerCase() === "api.groq.com";
  } catch {
    return false;
  }
};

/**
 * Which Settings › Models row's KEY each cloud dictation engine may reuse (PURE). Only a row aimed at the engine's own
 * host, so the key is never sent somewhere it was not meant for: OpenAI = the `openai` provider with no base URL or
 * OpenAI's own; Groq = an `openai-compatible` provider on https://api.groq.com. Enabled and keyed in both cases. The
 * row's base URL is never used for the call: the engine's fixed host is.
 */
export function modelsKeyRows<T extends ModelsKeyCandidate>(
  rows: readonly T[],
): { groq: T | null; openai: T | null } {
  const usable = (r: T) => r.enabled && r.secretRef !== null;
  const openai =
    rows.find(
      (r) =>
        usable(r) &&
        r.provider === "openai" &&
        (r.baseUrl === null || trimSlash(r.baseUrl) === OPENAI_TRANSCRIPTION_BASE_URL),
    ) ?? null;
  const groq =
    rows.find((r) => usable(r) && r.provider === "openai-compatible" && isGroqHost(r.baseUrl)) ?? null;
  return { groq, openai };
}

export type TranscriptionErrorCode =
  | "not_configured"
  | "engine_down"
  | "engine_refused"
  | "no_speech"
  | "too_long";

/** A transcription that did not happen, by class only (never the provider's message or body). */
export class TranscriptionError extends Error {
  constructor(
    readonly code: TranscriptionErrorCode,
    readonly status: number | null = null,
  ) {
    super(`dictation: ${code}`);
    this.name = "TranscriptionError";
  }
}

/** Where an engine's key comes from: the organization's own sealed key or the one in Settings › Models. */
export type TranscriptionKey = { source: "own"; ref: SecretReference | null } | { source: "models" };

export interface TranscriptionChoice {
  engine: DictationEngine;
  modelId: string;
  key: TranscriptionKey;
}

export interface ResolvedTranscription {
  engine: DictationEngine;
  modelId: string;
  /** Billed to the organization (Groq, OpenAI). */
  metered: boolean;
  model: TranscriptionModel;
}

export interface TranscriptionInput {
  audio: Uint8Array;
  /** ISO-639-1 code; null = let the engine detect it. */
  language: string | null;
  /** The spelling bias (D-03); null = none. */
  prompt: string | null;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
}

export interface TranscriptionOutcome {
  text: string;
  /** The engine's detected or confirmed language (ISO-639-1), when it reports one. */
  language: string | null;
  /** The audio's length as the engine measured it, when it reports one. */
  durationSeconds: number | null;
  /** The engine's timed passages, when it reports them (`verbose_json`). */
  segments: { start: number; text: string }[];
}

/** The engine's OpenAI-compatible base URL; null = the self-hosted engine is not configured. */
export function transcriptionBaseUrl(
  engine: DictationEngine,
  env: Pick<Env, "OCW_DICTATION_API_BASE_URL" | "OCW_WHISPER_URL">,
): string | null {
  switch (engine) {
    case "groq":
      return env.OCW_DICTATION_API_BASE_URL ?? GROQ_TRANSCRIPTION_BASE_URL;
    case "openai":
      return env.OCW_DICTATION_API_BASE_URL ?? OPENAI_TRANSCRIPTION_BASE_URL;
    case "self_hosted":
      return env.OCW_WHISPER_URL ? `${env.OCW_WHISPER_URL.replace(/\/+$/u, "")}/v1` : null;
  }
}

export function buildTranscriptionModel(opts: {
  engine: DictationEngine;
  modelId: string;
  apiKey: string;
  baseURL: string;
  fetch?: typeof fetch;
}): TranscriptionModel {
  return createOpenAI({
    apiKey: opts.apiKey,
    baseURL: opts.baseURL,
    name: `dictation-${opts.engine}`,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  }).transcription(opts.modelId);
}

/** The self-hosted engine's model with its placeholder key; `not_configured` when the operator set no URL. */
export function selfHostedTranscription(
  env: Pick<Env, "OCW_DICTATION_API_BASE_URL" | "OCW_WHISPER_URL" | "OCW_WHISPER_MODEL">,
  fetchImpl?: typeof fetch,
): ResolvedTranscription {
  const baseURL = transcriptionBaseUrl("self_hosted", env);
  if (!baseURL) throw new TranscriptionError("not_configured");
  const modelId = env.OCW_WHISPER_MODEL;
  return {
    engine: "self_hosted",
    modelId,
    metered: false,
    model: buildTranscriptionModel({
      engine: "self_hosted",
      modelId,
      apiKey: SELF_HOSTED_PLACEHOLDER_KEY,
      baseURL,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    }),
  };
}

/** What the `transcribe` profile's engine runs (infra/transcribe/fetch_model.py pins the file). */
const RECORDING_MODEL = "cohere-transcribe-2.0-nano";

/**
 * ADR-0164: the operator's own engine for recordings (`transcribe` profile), or null while it is off. Not a dictation
 * engine: nobody chooses it in Settings and it never costs anything.
 */
export function recordingTranscription(env: Pick<Env, "OCW_TRANSCRIBE_URL">): ResolvedTranscription | null {
  if (!env.OCW_TRANSCRIBE_URL) return null;
  return {
    engine: "self_hosted",
    modelId: RECORDING_MODEL,
    metered: false,
    model: buildTranscriptionModel({
      engine: "self_hosted",
      modelId: RECORDING_MODEL,
      apiKey: SELF_HOSTED_PLACEHOLDER_KEY,
      baseURL: `${trimSlash(env.OCW_TRANSCRIBE_URL)}/v1`,
      fetch: longFetch,
    }),
  };
}

const REFUSED_STATUSES = new Set([400, 401, 403, 404, 415, 422]);

/** Status → class (PURE): 413 = the clip is too long for the engine, a client error = refused, the rest = down. */
function classifyTranscriptionFailure(err: unknown): { code: TranscriptionErrorCode; status: number | null } {
  if (err instanceof TranscriptionError) return { code: err.code, status: err.status };
  if (NoTranscriptGeneratedError.isInstance(err)) return { code: "no_speech", status: null };
  if (APICallError.isInstance(err)) {
    const status = typeof err.statusCode === "number" ? err.statusCode : null;
    if (status === 413) return { code: "too_long", status };
    if (status !== null && REFUSED_STATUSES.has(status)) return { code: "engine_refused", status };
    return { code: "engine_down", status };
  }
  // Network errors, our deadline, the caller's abort and anything unexpected.
  return { code: "engine_down", status: null };
}

/**
 * One transcription: exactly one engine request (`maxRetries: 0`), bounded by `timeoutMs` and the caller's signal.
 * Temperature 0; `language` and `prompt` only when given; `verbose_json` from Groq and speaches for the duration
 * (OpenAI's `gpt-4o-*` models answer plain JSON). Throws `TranscriptionError` only.
 */
export async function runTranscription(
  resolved: ResolvedTranscription,
  input: TranscriptionInput,
  log?: { warn(obj: Record<string, unknown>, msg: string): void },
): Promise<TranscriptionOutcome> {
  const deadline = AbortSignal.timeout(input.timeoutMs ?? DICTATION_ENGINE_TIMEOUT_MS);
  const abortSignal = input.abortSignal ? AbortSignal.any([input.abortSignal, deadline]) : deadline;
  try {
    const result = await transcribe({
      model: resolved.model,
      audio: input.audio,
      maxRetries: 0,
      abortSignal,
      providerOptions: {
        openai: {
          temperature: 0,
          ...(input.language ? { language: input.language } : {}),
          ...(input.prompt ? { prompt: input.prompt } : {}),
          ...(resolved.engine !== "openai" ? { responseFormat: "verbose_json" } : {}),
        },
      },
    });
    return {
      text: result.text,
      language: result.language ?? null,
      durationSeconds: typeof result.durationInSeconds === "number" ? result.durationInSeconds : null,
      segments: result.segments.map((s) => ({ start: s.startSecond, text: s.text })),
    };
  } catch (err) {
    const { code, status } = classifyTranscriptionFailure(err);
    // The class only: the error object holds the request body (audio, prompt) and the engine's answer.
    log?.warn({ engine: resolved.engine, status, code }, "dictation engine failed");
    throw new TranscriptionError(code, status);
  }
}
