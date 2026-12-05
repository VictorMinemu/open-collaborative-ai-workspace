import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DEFAULT_SELF_HOSTED_WHISPER_MODEL, type DictationEngine } from "@ocw/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeModelServer, type FakeModelRequest } from "../../../../../infra/fake-model/server.mjs";
import { FAKE_DICTATION_TEXT, wavBytes } from "../../testing-dictation";
import {
  buildTranscriptionModel,
  GROQ_TRANSCRIPTION_BASE_URL,
  type ModelsKeyCandidate,
  modelsKeyRows,
  OPENAI_TRANSCRIPTION_BASE_URL,
  type ResolvedTranscription,
  runTranscription,
  TranscriptionError,
  transcriptionBaseUrl,
} from "./transcription";

/**
 * 07.13.1.1.5 (D-01, D-03, D-05): the one transcription adapter against the in-process fake engine (plan 02). Every
 * engine speaks the OpenAI-compatible multipart request; failures are classified, never retried, never logged whole.
 */

const KEY = "test-key-not-real";
const seen: FakeModelRequest[] = [];
const server = createFakeModelServer({ onRequest: (r) => seen.push(r) });
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
);
beforeEach(() => {
  seen.length = 0;
});

const transcriptions = () => seen.filter((r) => r.kind === "transcription");

function resolved(engine: DictationEngine, modelId: string, url = `${baseUrl}/v1`): ResolvedTranscription {
  return {
    engine,
    modelId,
    metered: engine !== "self_hosted",
    model: buildTranscriptionModel({ engine, modelId, apiKey: KEY, baseURL: url, fetch }),
  };
}

const ENGINES: Array<{ engine: DictationEngine; modelId: string; duration: number | null }> = [
  { engine: "groq", modelId: "whisper-large-v3-turbo", duration: 2.5 },
  { engine: "openai", modelId: "gpt-4o-mini-transcribe", duration: null },
  { engine: "self_hosted", modelId: DEFAULT_SELF_HOSTED_WHISPER_MODEL, duration: 2.5 },
];

describe("runTranscription against the fake engine", () => {
  for (const { engine, modelId, duration } of ENGINES) {
    it(`${engine}: one request with the key, the model, the language, the prompt and temperature 0`, async () => {
      const out = await runTranscription(resolved(engine, modelId), {
        audio: wavBytes({ seconds: 1 }),
        language: "es",
        prompt: "Hola, ¿qué tal? Nombres: Autofy Labs.",
      });
      expect(out.text).toBe(FAKE_DICTATION_TEXT.es);
      expect(out.durationSeconds).toBe(duration);
      const [req, ...rest] = transcriptions();
      expect(rest).toHaveLength(0);
      expect(req?.path).toBe("/v1/audio/transcriptions");
      expect(req?.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(req?.body).toMatchObject({
        model: modelId,
        language: "es",
        prompt: "Hola, ¿qué tal? Nombres: Autofy Labs.",
        temperature: "0",
        response_format: engine === "openai" ? "json" : "verbose_json",
      });
      if (engine !== "openai") expect(out.language).toBe("es");
    });
  }

  it("no language (automatic) sends no `language` field; the engine's detection comes back mapped", async () => {
    const out = await runTranscription(resolved("self_hosted", DEFAULT_SELF_HOSTED_WHISPER_MODEL), {
      audio: wavBytes(),
      language: null,
      prompt: null,
    });
    expect(transcriptions()[0]?.body).toMatchObject({ language: null, prompt: null });
    expect(out.language).toBe("es");
  });

  it("FAKE:DUR sets the reported duration", async () => {
    const out = await runTranscription(resolved("groq", "whisper-large-v3-turbo"), {
      audio: wavBytes({ marker: "FAKE:DUR=12.5" }),
      language: "es",
      prompt: null,
    });
    expect(out.durationSeconds).toBe(12.5);
  });

  const failures: Array<[string, TranscriptionError["code"]]> = [
    ["FAKE:SILENCE", "no_speech"],
    ["FAKE:STATUS=401", "engine_refused"],
    ["FAKE:STATUS=400", "engine_refused"],
    ["FAKE:STATUS=413", "too_long"],
    ["FAKE:STATUS=503", "engine_down"],
    ["FAKE:STATUS=429", "engine_down"],
  ];
  for (const [marker, code] of failures) {
    it(`${marker} → ${code}, one request (no retry), a classified warning only`, async () => {
      const warn = vi.fn();
      const err = await runTranscription(
        resolved("groq", "whisper-large-v3-turbo"),
        { audio: wavBytes({ marker }), language: "es", prompt: "SECRET-PROMPT" },
        { warn },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TranscriptionError);
      expect((err as TranscriptionError).code).toBe(code);
      expect(transcriptions()).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      const [fields, message] = warn.mock.calls[0] as [Record<string, unknown>, string];
      expect(message).toBe("dictation engine failed");
      expect(Object.keys(fields).sort()).toEqual(["code", "engine", "status"]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/SECRET-PROMPT|FAKE:|Bearer/);
      // The error carries nothing of the request either.
      expect(JSON.stringify(err)).not.toMatch(/SECRET-PROMPT|FAKE:/);
      expect(String((err as Error).message)).not.toMatch(/SECRET-PROMPT|FAKE:/);
    });
  }

  it("a closed port → engine_down", async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const err = await runTranscription(resolved("self_hosted", "m", `http://127.0.0.1:${port}/v1`), {
      audio: wavBytes(),
      language: "es",
      prompt: null,
    }).catch((e: unknown) => e);
    expect((err as TranscriptionError).code).toBe("engine_down");
  });

  it("past the deadline → engine_down", async () => {
    const started = Date.now();
    const err = await runTranscription(resolved("groq", "whisper-large-v3-turbo"), {
      audio: wavBytes({ marker: "FAKE:SLOW=2" }),
      language: "es",
      prompt: null,
      timeoutMs: 300,
    }).catch((e: unknown) => e);
    expect((err as TranscriptionError).code).toBe("engine_down");
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(transcriptions()).toHaveLength(1);
  });
});

describe("transcriptionBaseUrl", () => {
  const env = (over: Record<string, string | null> = {}) =>
    ({ OCW_DICTATION_API_BASE_URL: null, OCW_WHISPER_URL: null, ...over }) as Parameters<
      typeof transcriptionBaseUrl
    >[1];

  it("cloud engines use their official hosts unless the test-only override is set", () => {
    expect(GROQ_TRANSCRIPTION_BASE_URL).toBe("https://api.groq.com/openai/v1");
    expect(OPENAI_TRANSCRIPTION_BASE_URL).toBe("https://api.openai.com/v1");
    expect(transcriptionBaseUrl("groq", env())).toBe(GROQ_TRANSCRIPTION_BASE_URL);
    expect(transcriptionBaseUrl("openai", env())).toBe(OPENAI_TRANSCRIPTION_BASE_URL);
    const over = env({ OCW_DICTATION_API_BASE_URL: "http://127.0.0.1:1/v1" });
    expect(transcriptionBaseUrl("groq", over)).toBe("http://127.0.0.1:1/v1");
    expect(transcriptionBaseUrl("openai", over)).toBe("http://127.0.0.1:1/v1");
  });

  it("the self-hosted engine is the operator's URL plus /v1, or none", () => {
    expect(transcriptionBaseUrl("self_hosted", env())).toBeNull();
    expect(transcriptionBaseUrl("self_hosted", env({ OCW_WHISPER_URL: "http://whisper:8000" }))).toBe(
      "http://whisper:8000/v1",
    );
    expect(transcriptionBaseUrl("self_hosted", env({ OCW_WHISPER_URL: "http://whisper:8000/" }))).toBe(
      "http://whisper:8000/v1",
    );
  });
});

describe("modelsKeyRows: which Settings › Models key each cloud engine may reuse", () => {
  const ref = {
    provider: "db",
    secretId: "00000000-0000-0000-0000-000000000001",
    organizationId: "o",
  } as const;
  const row = (over: Partial<ModelsKeyCandidate>): ModelsKeyCandidate => ({
    provider: "openai",
    enabled: true,
    secretRef: ref,
    baseUrl: null,
    ...over,
  });

  it("OpenAI: the openai provider, enabled, with a key, on OpenAI's own host", () => {
    expect(modelsKeyRows([row({})]).openai).not.toBeNull();
    expect(modelsKeyRows([row({ baseUrl: "https://api.openai.com/v1" })]).openai).not.toBeNull();
    expect(modelsKeyRows([row({ baseUrl: "https://api.openai.com/v1/" })]).openai).not.toBeNull();
    expect(modelsKeyRows([row({ baseUrl: "https://proxy.example.com/v1" })]).openai).toBeNull();
    expect(modelsKeyRows([row({ enabled: false })]).openai).toBeNull();
    expect(modelsKeyRows([row({ secretRef: null })]).openai).toBeNull();
    expect(modelsKeyRows([row({ provider: "openrouter" })]).openai).toBeNull();
  });

  it("Groq: an OpenAI-compatible provider on https://api.groq.com, enabled, with a key", () => {
    const groq = (baseUrl: string | null, over: Partial<ModelsKeyCandidate> = {}) =>
      modelsKeyRows([row({ provider: "openai-compatible", baseUrl, ...over })]).groq;
    expect(groq("https://api.groq.com/openai/v1")).not.toBeNull();
    expect(groq("https://API.groq.com/openai/v1")).not.toBeNull();
    expect(groq("http://api.groq.com/openai/v1")).toBeNull();
    expect(groq("https://api.groq.com.evil.example/openai/v1")).toBeNull();
    expect(groq("https://groq.example.com/openai/v1")).toBeNull();
    expect(groq(null)).toBeNull();
    expect(groq("not a url")).toBeNull();
    expect(groq("https://api.groq.com/openai/v1", { enabled: false })).toBeNull();
    expect(groq("https://api.groq.com/openai/v1", { secretRef: null })).toBeNull();
    // The openai provider pointed at Groq is not Groq's key (only OpenAI-compatible rows are).
    expect(modelsKeyRows([row({ baseUrl: "https://api.groq.com/openai/v1" })]).groq).toBeNull();
  });
});
