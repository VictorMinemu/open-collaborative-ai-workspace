import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DICTATION_DAILY_MINUTES,
  DEFAULT_DICTATION_LANGUAGE,
  DEFAULT_SELF_HOSTED_WHISPER_MODEL,
  DICTATION_AUDIO_CEILING_BPS,
  DICTATION_AUDIO_SLACK_BYTES,
  DICTATION_AUDIO_TYPES,
  DICTATION_CLOUD_MODELS,
  DICTATION_ENGINE_META,
  DICTATION_ERRORS,
  DICTATION_LANGUAGE_CODES,
  DICTATION_MAX_BYTES,
  DICTATION_MAX_MS,
  DICTATION_RECORDER_BITS_PER_SECOND,
  DictationEngine,
  DictationErrorCode,
  DictationLanguage,
  DictationResult,
  DictationSettings,
  DictationTranscribeQuery,
  defaultDictationModel,
  dictationBytesToMs,
  dictationMaxBytes,
  isMultilingualWhisperModel,
  MAX_DICTATION_DAILY_MINUTES,
  MyDictation,
  UpdateDictationSettingsRequest,
  UpdateMyDictationPreferencesRequest,
} from "./dictation";

/** Never a real or real-looking provider key. */
const FAKE_KEY = "test-key-not-real";

describe("dictation languages (07.13.1.1.5 D-01, D-03)", () => {
  it("are Whisper's 98 two-letter codes in its own order, without haw and yue", () => {
    // Whisper's tokenizer table has 100 entries (99 + `yue` since large-v3); without `haw` and `yue`, 98.
    expect(DICTATION_LANGUAGE_CODES).toHaveLength(98);
    expect(new Set(DICTATION_LANGUAGE_CODES).size).toBe(98);
    expect(DICTATION_LANGUAGE_CODES[0]).toBe("en");
    expect(DICTATION_LANGUAGE_CODES.slice(0, 4)).toEqual(["en", "zh", "de", "es"]);
    expect(DICTATION_LANGUAGE_CODES.at(-1)).toBe("su");
    for (const code of ["es", "ca", "eu", "gl", "jw"]) expect(DICTATION_LANGUAGE_CODES, code).toContain(code);
    for (const code of ["haw", "yue"])
      expect(DICTATION_LANGUAGE_CODES as readonly string[], code).not.toContain(code);
    for (const code of DICTATION_LANGUAGE_CODES) expect(code, code).toMatch(/^[a-z]{2}$/);
  });

  it("a member's language is auto or one of the codes", () => {
    for (const ok of ["auto", "es", "en"]) expect(DictationLanguage.safeParse(ok).success, ok).toBe(true);
    for (const bad of ["xx", "ES", "spa", ""])
      expect(DictationLanguage.safeParse(bad).success, bad).toBe(false);
  });

  it("defaults: Spanish, 60 minutes a day, at most a day of minutes; 10 MB and 5 minutes per recording", () => {
    expect(DEFAULT_DICTATION_LANGUAGE).toBe("es");
    expect(DEFAULT_DICTATION_DAILY_MINUTES).toBe(60);
    expect(MAX_DICTATION_DAILY_MINUTES).toBe(1440);
    expect(DICTATION_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(DICTATION_MAX_MS).toBe(300_000);
    expect(DICTATION_AUDIO_TYPES).toEqual([
      "audio/webm",
      "audio/ogg",
      "audio/mp4",
      "audio/mpeg",
      "audio/wav",
    ]);
  });
});

describe("dictation engines and models (D-01)", () => {
  it("never lists an English-only model", () => {
    const ids = [
      ...DICTATION_CLOUD_MODELS.groq.map((m) => m.id),
      ...DICTATION_CLOUD_MODELS.openai.map((m) => m.id),
      DEFAULT_SELF_HOSTED_WHISPER_MODEL,
    ];
    for (const id of ids) expect(isMultilingualWhisperModel(id), id).toBe(true);
    expect(DEFAULT_SELF_HOSTED_WHISPER_MODEL).toBe("deepdml/faster-whisper-large-v3-turbo-ct2");
  });

  it("isMultilingualWhisperModel refuses .en, distil and Parakeet models", () => {
    for (const id of [
      "Systran/faster-whisper-small.en",
      "distil-whisper/distil-large-v3",
      "Systran/faster-distil-whisper-large-v3",
      "nvidia/parakeet-tdt-0.6b-v2",
      "NVIDIA/Parakeet-TDT-0.6B-v2",
    ]) {
      expect(isMultilingualWhisperModel(id), id).toBe(false);
    }
    for (const id of [
      "Systran/faster-whisper-large-v3",
      "whisper-large-v3-turbo",
      "gpt-4o-mini-transcribe",
    ]) {
      expect(isMultilingualWhisperModel(id), id).toBe(true);
    }
  });

  it("review IN-03: the same cases as fetch-model.py (infra/whisper/model-language-cases.json)", () => {
    const cases = JSON.parse(
      readFileSync(new URL("../../../infra/whisper/model-language-cases.json", import.meta.url), "utf8"),
    ) as { englishOnly: string[]; multilingual: string[] };
    for (const id of cases.englishOnly) expect(isMultilingualWhisperModel(id), id).toBe(false);
    for (const id of cases.multilingual) expect(isMultilingualWhisperModel(id), id).toBe(true);
  });

  it("the cloud catalog: one default per engine, labels and hints", () => {
    expect(DICTATION_CLOUD_MODELS.groq).toEqual([
      {
        id: "whisper-large-v3-turbo",
        label: "Whisper Large v3 Turbo",
        hint: "Fastest, lowest cost",
        isDefault: true,
      },
      { id: "whisper-large-v3", label: "Whisper Large v3", hint: "Most accurate", isDefault: false },
    ]);
    expect(DICTATION_CLOUD_MODELS.openai).toEqual([
      {
        id: "gpt-4o-mini-transcribe",
        label: "GPT-4o mini Transcribe",
        hint: "Fast, lower cost",
        isDefault: true,
      },
      { id: "gpt-4o-transcribe", label: "GPT-4o Transcribe", hint: "Most accurate", isDefault: false },
    ]);
    for (const engine of ["groq", "openai"] as const) {
      expect(
        DICTATION_CLOUD_MODELS[engine].filter((m) => m.isDefault),
        engine,
      ).toHaveLength(1);
    }
    expect(defaultDictationModel("groq", "x")).toBe("whisper-large-v3-turbo");
    expect(defaultDictationModel("openai", "x")).toBe("gpt-4o-mini-transcribe");
    expect(defaultDictationModel("self_hosted", "m")).toBe("m");
  });

  it("Groq and OpenAI are metered, the self-hosted Whisper is not", () => {
    expect(DictationEngine.options).toEqual(["groq", "openai", "self_hosted"]);
    expect(DICTATION_ENGINE_META).toEqual({
      groq: { label: "Groq", metered: true },
      openai: { label: "OpenAI", metered: true },
      self_hosted: { label: "Self-hosted Whisper", metered: false },
    });
  });
});

describe("UpdateDictationSettingsRequest (D-02)", () => {
  it("takes any subset of the editable keys", () => {
    for (const body of [
      { engine: null },
      { engine: "groq", apiKey: FAKE_KEY },
      { engine: "openai", keySource: "models" },
      { defaultLanguage: "en", dailyMinutesCap: 1440 },
      { model: "whisper-large-v3" },
    ]) {
      expect(UpdateDictationSettingsRequest.safeParse(body).success, JSON.stringify(body)).toBe(true);
    }
  });

  it("refuses an empty body, bad values, an extra key and a key that is both own and from Settings › Models", () => {
    for (const body of [
      {},
      { apiKey: "x" },
      { dailyMinutesCap: 0 },
      { dailyMinutesCap: 1441 },
      { dailyMinutesCap: 1.5 },
      { defaultLanguage: "auto" },
      { engine: "openai", keySource: "models", apiKey: FAKE_KEY },
      { engine: "whisper" },
      { engine: "groq", extra: true },
      { model: "" },
    ]) {
      expect(UpdateDictationSettingsRequest.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
    const empty = UpdateDictationSettingsRequest.safeParse({});
    expect(empty.error?.issues[0]?.message).toBe("nothing to update");
    const both = UpdateDictationSettingsRequest.safeParse({ keySource: "models", apiKey: FAKE_KEY });
    expect(both.error?.issues[0]?.message).toBe("a key is either your own or the one in Settings › Models");
  });
});

describe("UpdateMyDictationPreferencesRequest (D-03)", () => {
  it("takes auto, a code or null (the organization default), nothing else", () => {
    for (const body of [{ language: "auto" }, { language: "en" }, { language: null }]) {
      expect(UpdateMyDictationPreferencesRequest.safeParse(body).success, JSON.stringify(body)).toBe(true);
    }
    for (const body of [{}, { language: "xx" }, { language: "es", extra: 1 }]) {
      expect(UpdateMyDictationPreferencesRequest.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe("dictation views (D-02, D-03, D-05)", () => {
  const keyState = { source: "own", hint: "5678", modelsKeyAvailable: false } as const;
  const settings = {
    engine: "groq",
    model: "whisper-large-v3-turbo",
    defaultLanguage: "es",
    dailyMinutesCap: 60,
    keys: { groq: keyState, openai: { source: "models", hint: null, modelsKeyAvailable: true } },
    selfHosted: { available: false, model: DEFAULT_SELF_HOSTED_WHISPER_MODEL },
  } as const;

  it("the admin view never carries a key value", () => {
    expect(DictationSettings.parse(settings)).toEqual(settings);
    expect(DictationSettings.safeParse({ ...settings, engine: null, model: null }).success).toBe(true);
    expect(DictationSettings.safeParse({ ...settings, key: FAKE_KEY }).success).toBe(false);
    expect(
      DictationSettings.safeParse({
        ...settings,
        keys: { ...settings.keys, groq: { ...keyState, key: "x" } },
      }).success,
    ).toBe(false);
    expect(DictationSettings.safeParse({ ...settings, defaultLanguage: "auto" }).success).toBe(false);
    expect(DictationSettings.safeParse({ ...settings, dailyMinutesCap: 0 }).success).toBe(false);
  });

  it("the member view and the result parse their samples", () => {
    const mine = {
      available: true,
      engine: "self_hosted",
      language: null,
      effectiveLanguage: "es",
      orgDefaultLanguage: "es",
      dailyMinutesCap: 60,
      secondsUsedToday: 42,
      maxSeconds: 300,
    } as const;
    expect(MyDictation.parse(mine)).toEqual(mine);
    expect(MyDictation.safeParse({ ...mine, language: "auto", effectiveLanguage: "auto" }).success).toBe(
      true,
    );
    expect(MyDictation.safeParse({ ...mine, apiKey: "x" }).success).toBe(false);
    const result = { text: "Hola, ¿qué tal?", language: "es", durationMs: 3_000 };
    expect(DictationResult.parse(result)).toEqual(result);
    expect(DictationResult.safeParse({ ...result, language: null, durationMs: 0 }).success).toBe(true);
    expect(DictationResult.safeParse({ ...result, durationMs: -1 }).success).toBe(false);
  });

  it("the transcribe query coerces the duration and refuses a non-positive or fractional one", () => {
    expect(DictationTranscribeQuery.parse({ durationMs: "3000" })).toEqual({ durationMs: 3000 });
    for (const durationMs of [0, -1, 1.5, "0", "abc"]) {
      expect(DictationTranscribeQuery.safeParse({ durationMs }).success, String(durationMs)).toBe(false);
    }
  });
});

describe("DICTATION_ERRORS (D-05)", () => {
  it("has the fixed status and sentence of every code", () => {
    expect(Object.keys(DICTATION_ERRORS).sort()).toEqual([...DictationErrorCode.options].sort());
    expect(DICTATION_ERRORS).toEqual({
      dictation_not_configured: {
        status: 409,
        message: "Dictation isn't set up yet. An admin can turn it on in Settings › Dictation.",
      },
      dictation_unsupported_audio: {
        status: 415,
        message: "This recording format isn't supported. Try again in an up-to-date browser.",
      },
      dictation_too_large: { status: 413, message: "This recording is too large. Keep it under 5 minutes." },
      dictation_too_long: { status: 413, message: "Recordings can be up to 5 minutes." },
      dictation_cap: {
        status: 429,
        message: "You've used today's dictation minutes. They reset at midnight UTC.",
      },
      dictation_rate_limited: {
        status: 429,
        message: "Too many dictations in a row. Wait a moment and try again.",
      },
      dictation_no_speech: {
        status: 422,
        message: "No speech was heard. Try again a little closer to the microphone.",
      },
      dictation_engine_down: {
        status: 502,
        message: "The dictation service didn't answer. Try again in a moment.",
      },
      dictation_engine_refused: {
        status: 502,
        message: "The dictation service refused the request. An admin can check Settings › Dictation.",
      },
      dictation_key_required: { status: 400, message: "Add an API key for this engine." },
      dictation_models_key_unavailable: {
        status: 400,
        message: "Settings › Models has no usable key for this engine.",
      },
      dictation_key_not_applicable: { status: 400, message: "Only Groq and OpenAI use a key." },
      dictation_model_invalid: { status: 400, message: "Choose one of this engine's models." },
      dictation_self_hosted_unavailable: {
        status: 409,
        message: "The self-hosted Whisper service isn't running. Turn on the whisper profile first.",
      },
      dictation_in_progress: {
        status: 429,
        message: "Another dictation is still being transcribed. Wait for it to finish.",
      },
      dictation_busy: { status: 503, message: "Dictation is busy right now. Try again in a moment." },
    });
  });

  it("every sentence ends with a period and none mentions a price", () => {
    for (const [code, { message }] of Object.entries(DICTATION_ERRORS)) {
      expect(message.endsWith("."), code).toBe(true);
      expect(message, code).not.toMatch(/\$|€|per hour|\/h\b|price|cost/i);
    }
  });
});

describe("audio bounds measured on the server (review CR-01)", () => {
  it("the recorder's fixed bitrate sits under every compressed type's ceiling", () => {
    expect(DICTATION_RECORDER_BITS_PER_SECOND).toBe(32_000);
    for (const type of DICTATION_AUDIO_TYPES) {
      const ceiling = DICTATION_AUDIO_CEILING_BPS[type];
      if (ceiling !== null) expect(ceiling, type).toBeGreaterThan(DICTATION_RECORDER_BITS_PER_SECOND);
    }
    expect(DICTATION_AUDIO_CEILING_BPS["audio/wav"]).toBeNull();
  });

  it("the body cap per type is 5 minutes at that type's ceiling plus headers, never over 10 MB", () => {
    expect(dictationMaxBytes("audio/webm")).toBe(300 * 6_000 + DICTATION_AUDIO_SLACK_BYTES);
    expect(dictationMaxBytes("audio/ogg")).toBe(dictationMaxBytes("audio/webm"));
    expect(dictationMaxBytes("audio/mp4")).toBe(300 * 16_000 + DICTATION_AUDIO_SLACK_BYTES);
    expect(dictationMaxBytes("audio/wav")).toBe(DICTATION_MAX_BYTES);
    for (const type of DICTATION_AUDIO_TYPES)
      expect(dictationMaxBytes(type)).toBeLessThanOrEqual(DICTATION_MAX_BYTES);
    // A 5-minute recording from the web recorder always fits.
    expect(dictationMaxBytes("audio/webm")).toBeGreaterThan(300 * (DICTATION_RECORDER_BITS_PER_SECOND / 8));
  });

  it("the byte estimate is the shortest a clip of that size can last at its type's ceiling", () => {
    // 48 kbps = 6 000 bytes a second: 600 000 bytes last at least 100 s.
    expect(dictationBytesToMs("audio/webm", 600_000)).toBe(100_000);
    expect(dictationBytesToMs("audio/mp4", 16_000)).toBe(1_000);
    expect(dictationBytesToMs("audio/webm", 1)).toBe(1);
    expect(dictationBytesToMs("audio/webm", 0)).toBe(0);
    // WAV is measured from its header, never estimated.
    expect(dictationBytesToMs("audio/wav", 1_000_000)).toBeNull();
  });
});
