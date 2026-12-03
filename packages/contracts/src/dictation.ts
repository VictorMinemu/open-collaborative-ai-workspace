import { z } from "zod";

/**
 * Phase 07.13.1.1.5 (D-01 … D-05, ADR-0052): dictation turns speech into text in any composer. The organization's
 * engine is chosen by an admin in Settings › Dictation: Groq and OpenAI are metered and billed to the organization, the
 * self-hosted Whisper of the `whisper` compose profile is free and private. Never a ChatGPT or Claude subscription and
 * never an English-only model. Audio is held in memory only by the API and never stored, logged or audited.
 */

// ---------------------------------------------------------------- engines and models (D-01)

export const DictationEngine = z.enum(["groq", "openai", "self_hosted"]);
export type DictationEngine = z.infer<typeof DictationEngine>;

/** Where a cloud engine's key comes from: the admin's own (sealed here) or the one already in Settings › Models. */
export const DictationKeySource = z.enum(["own", "models"]);
export type DictationKeySource = z.infer<typeof DictationKeySource>;

export const DictationModelOption = z.object({
  id: z.string(),
  label: z.string(),
  hint: z.string(),
  isDefault: z.boolean(),
});
export type DictationModelOption = z.infer<typeof DictationModelOption>;

/** The cloud engines' models; every one multilingual (D-01). The first of each list is its default. */
export const DICTATION_CLOUD_MODELS: Readonly<Record<"groq" | "openai", readonly DictationModelOption[]>> = {
  groq: [
    {
      id: "whisper-large-v3-turbo",
      label: "Whisper Large v3 Turbo",
      hint: "Fastest, lowest cost",
      isDefault: true,
    },
    { id: "whisper-large-v3", label: "Whisper Large v3", hint: "Most accurate", isDefault: false },
  ],
  openai: [
    {
      id: "gpt-4o-mini-transcribe",
      label: "GPT-4o mini Transcribe",
      hint: "Fast, lower cost",
      isDefault: true,
    },
    { id: "gpt-4o-transcribe", label: "GPT-4o Transcribe", hint: "Most accurate", isDefault: false },
  ],
};

/**
 * The self-hosted engine's model when the operator sets no `OCW_WHISPER_MODEL`: Whisper large-v3-turbo converted for
 * faster-whisper (CTranslate2), multilingual. The self-hosted model is the operator's choice, never a contract list.
 */
export const DEFAULT_SELF_HOSTED_WHISPER_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2";

/**
 * D-01: false for English-only models, true otherwise. T3 Code's Spanish problem was exactly an English-only default.
 * Review IN-03: one rule, the same in `infra/whisper/fetch-model.py` (both tested on
 * `infra/whisper/model-language-cases.json`): the id, trimmed and lowercased, ends in `.en`, `-en` or `_en`, or names
 * an English-only family anywhere (`distil`, `parakeet`, `moonshine`).
 */
export function isMultilingualWhisperModel(id: string): boolean {
  const lower = id.trim().toLowerCase();
  if ([".en", "-en", "_en"].some((suffix) => lower.endsWith(suffix))) return false;
  return !["distil", "parakeet", "moonshine"].some((family) => lower.includes(family));
}

/** The model an engine uses when the admin picked none: the catalog default, or the operator's self-hosted model. */
export function defaultDictationModel(engine: DictationEngine, selfHostedModel: string): string {
  if (engine === "self_hosted") return selfHostedModel;
  const models = DICTATION_CLOUD_MODELS[engine];
  return (models.find((m) => m.isDefault) ?? models[0])?.id ?? "";
}

export const DICTATION_ENGINE_META: Readonly<Record<DictationEngine, { label: string; metered: boolean }>> = {
  groq: { label: "Groq", metered: true },
  openai: { label: "OpenAI", metered: true },
  self_hosted: { label: "Self-hosted Whisper", metered: false },
};

// ---------------------------------------------------------------- languages (D-03)

/**
 * The two-letter keys of Whisper's tokenizer `LANGUAGES` table, in its own order. `haw` and `yue` are left out because
 * the OpenAI-compatible APIs take ISO-639-1 codes.
 */
export const DICTATION_LANGUAGE_CODES = [
  "en",
  "zh",
  "de",
  "es",
  "ru",
  "ko",
  "fr",
  "ja",
  "pt",
  "tr",
  "pl",
  "ca",
  "nl",
  "ar",
  "sv",
  "it",
  "id",
  "hi",
  "fi",
  "vi",
  "he",
  "uk",
  "el",
  "ms",
  "cs",
  "ro",
  "da",
  "hu",
  "ta",
  "no",
  "th",
  "ur",
  "hr",
  "bg",
  "lt",
  "la",
  "mi",
  "ml",
  "cy",
  "sk",
  "te",
  "fa",
  "lv",
  "bn",
  "sr",
  "az",
  "sl",
  "kn",
  "et",
  "mk",
  "br",
  "eu",
  "is",
  "hy",
  "ne",
  "mn",
  "bs",
  "kk",
  "sq",
  "sw",
  "gl",
  "mr",
  "pa",
  "si",
  "km",
  "sn",
  "yo",
  "so",
  "af",
  "oc",
  "ka",
  "be",
  "tg",
  "sd",
  "gu",
  "am",
  "yi",
  "lo",
  "uz",
  "fo",
  "ht",
  "ps",
  "tk",
  "nn",
  "mt",
  "sa",
  "lb",
  "my",
  "bo",
  "tl",
  "mg",
  "as",
  "tt",
  "ln",
  "ha",
  "ba",
  "jw",
  "su",
] as const;

export const DictationLanguageCode = z.enum(DICTATION_LANGUAGE_CODES);
export type DictationLanguageCode = z.infer<typeof DictationLanguageCode>;

/** A member's choice: a language, or `auto` (detect automatically, opt-in only). */
export const DictationLanguage = z.union([z.literal("auto"), DictationLanguageCode]);
export type DictationLanguage = z.infer<typeof DictationLanguage>;

// ---------------------------------------------------------------- limits (D-02, D-05)

export const DEFAULT_DICTATION_LANGUAGE: DictationLanguageCode = "es";
export const DEFAULT_DICTATION_DAILY_MINUTES = 60;
export const MAX_DICTATION_DAILY_MINUTES = 1440;
/** One recording: at most 10 MB of audio and 5 minutes. */
export const DICTATION_MAX_BYTES = 10 * 1024 * 1024;
export const DICTATION_MAX_MS = 300_000;
/** The `Content-Type`s `POST /me/dictation` accepts (codec parameters aside). */
export const DICTATION_AUDIO_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
] as const;
export type DictationAudioType = (typeof DICTATION_AUDIO_TYPES)[number];

/**
 * Review CR-01: the server never trusts the client's `durationMs` for a limit, the cap or the usage. The web recorder
 * records at this fixed bitrate (constant where the browser allows it), and the server bounds each upload by its bytes:
 * a compressed type's ceiling is the highest bitrate a recording of that type from the web recorder can have (the
 * 32 kbps plus container overhead and VBR peaks; AAC with room for a browser that ignores the requested rate). WAV has
 * no ceiling: its length is measured from its PCM header.
 */
export const DICTATION_RECORDER_BITS_PER_SECOND = 32_000;
export const DICTATION_AUDIO_CEILING_BPS: Readonly<Record<DictationAudioType, number | null>> = {
  "audio/webm": 48_000,
  "audio/ogg": 48_000,
  "audio/mp4": 128_000,
  "audio/mpeg": 128_000,
  "audio/wav": null,
};
/** Container headers and the last partial second on top of a type's 5 minutes. */
export const DICTATION_AUDIO_SLACK_BYTES = 64 * 1024;

/** The largest body of this type the API reads: 5 minutes at its ceiling plus headers, never over 10 MB. */
export function dictationMaxBytes(type: DictationAudioType): number {
  const bps = DICTATION_AUDIO_CEILING_BPS[type];
  if (bps === null) return DICTATION_MAX_BYTES;
  return Math.min(DICTATION_MAX_BYTES, (DICTATION_MAX_MS / 1000) * (bps / 8) + DICTATION_AUDIO_SLACK_BYTES);
}

/**
 * The shortest a clip of `bytes` of this type can last (at its ceiling), so a short declared length never lowers what
 * is counted; null for WAV (measured from its header instead).
 */
export function dictationBytesToMs(type: DictationAudioType, bytes: number): number | null {
  const bps = DICTATION_AUDIO_CEILING_BPS[type];
  if (bps === null) return null;
  return Math.ceil((Math.max(0, bytes) * 8 * 1000) / bps);
}

const DailyMinutesCap = z.number().int().min(1).max(MAX_DICTATION_DAILY_MINUTES);

// ---------------------------------------------------------------- admin settings (D-02)

/** One cloud engine's key, as the admin sees it: where it comes from and its last characters, never its value. */
export const DictationKeyState = z.strictObject({
  source: DictationKeySource,
  hint: z.string().nullable(),
  /** Settings › Models holds a usable key for this engine (OpenAI's provider, or an OpenAI-compatible one on Groq). */
  modelsKeyAvailable: z.boolean(),
});
export type DictationKeyState = z.infer<typeof DictationKeyState>;

/** `GET /dictation/settings` (admins): the organization's engine; `engine` null = dictation is off. Never a key value. */
export const DictationSettings = z.strictObject({
  engine: DictationEngine.nullable(),
  model: z.string().nullable(),
  defaultLanguage: DictationLanguageCode,
  dailyMinutesCap: DailyMinutesCap,
  keys: z.strictObject({ groq: DictationKeyState, openai: DictationKeyState }),
  selfHosted: z.strictObject({ available: z.boolean(), model: z.string() }),
});
export type DictationSettings = z.infer<typeof DictationSettings>;

/**
 * `PUT /dictation/settings`: any subset of the editable keys, at least one. `apiKey` and `keySource` apply to `engine`
 * when the same body sets it, else to the saved engine (the API enforces it). A key is either the admin's own
 * (`apiKey`, sealed in the secret store) or the one in Settings › Models (`keySource: "models"`), never both.
 */
export const UpdateDictationSettingsRequest = z
  .strictObject({
    engine: DictationEngine.nullable().optional(),
    model: z.string().trim().min(1).max(200).optional(),
    apiKey: z.string().trim().min(8).max(512).optional(),
    keySource: DictationKeySource.optional(),
    defaultLanguage: DictationLanguageCode.optional(),
    dailyMinutesCap: DailyMinutesCap.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "nothing to update" })
  .refine((v) => !(v.apiKey !== undefined && v.keySource === "models"), {
    message: "a key is either your own or the one in Settings › Models",
    path: ["apiKey"],
  });
export type UpdateDictationSettingsRequest = z.infer<typeof UpdateDictationSettingsRequest>;

// ---------------------------------------------------------------- the member's view (D-03, D-05)

/** `GET /me/dictation`: whether the caller can dictate now, in which language and how much of today is left. */
export const MyDictation = z.strictObject({
  /** The organization has an engine and the caller holds `dictation.use`. */
  available: z.boolean(),
  engine: DictationEngine.nullable(),
  /** The member's own choice; null = the organization default. */
  language: DictationLanguage.nullable(),
  /** What is sent to the engine. */
  effectiveLanguage: DictationLanguage,
  orgDefaultLanguage: DictationLanguageCode,
  dailyMinutesCap: z.number().int().nonnegative(),
  secondsUsedToday: z.number().int().nonnegative(),
  maxSeconds: z.number().int().positive(),
});
export type MyDictation = z.infer<typeof MyDictation>;

/** `PUT /me/dictation-preferences`: the member's language; null = back to the organization default. */
export const UpdateMyDictationPreferencesRequest = z.strictObject({ language: DictationLanguage.nullable() });
export type UpdateMyDictationPreferencesRequest = z.infer<typeof UpdateMyDictationPreferencesRequest>;

/** `POST /me/dictation` (raw audio body): the text to insert at the caret; never sent anywhere else. */
export const DictationResult = z.object({
  text: z.string(),
  language: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
});
export type DictationResult = z.infer<typeof DictationResult>;

/** The recorder's own measure of the clip, checked against `DICTATION_MAX_MS` before any engine call. */
export const DictationTranscribeQuery = z.object({ durationMs: z.coerce.number().int().positive() });
export type DictationTranscribeQuery = z.infer<typeof DictationTranscribeQuery>;

// ---------------------------------------------------------------- fixed error sentences (D-05)

export const DictationErrorCode = z.enum([
  "dictation_not_configured",
  "dictation_unsupported_audio",
  "dictation_too_large",
  "dictation_too_long",
  "dictation_cap",
  "dictation_rate_limited",
  "dictation_no_speech",
  "dictation_engine_down",
  "dictation_engine_refused",
  "dictation_key_required",
  "dictation_models_key_unavailable",
  "dictation_key_not_applicable",
  "dictation_model_invalid",
  "dictation_self_hosted_unavailable",
  "dictation_in_progress",
  "dictation_busy",
]);
export type DictationErrorCode = z.infer<typeof DictationErrorCode>;

export const DICTATION_ERRORS: Readonly<Record<DictationErrorCode, { status: number; message: string }>> = {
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
  /** Review WR-01: one dictation in flight per member. */
  dictation_in_progress: {
    status: 429,
    message: "Another dictation is still being transcribed. Wait for it to finish.",
  },
  /** Review WR-02: this API instance already runs `OCW_DICTATION_MAX_CONCURRENT` dictations. */
  dictation_busy: { status: 503, message: "Dictation is busy right now. Try again in a moment." },
};
