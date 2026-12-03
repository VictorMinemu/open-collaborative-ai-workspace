import {
  DICTATION_CLOUD_MODELS,
  DICTATION_ENGINE_META,
  DICTATION_ERRORS,
  DICTATION_LANGUAGE_CODES,
  type DictationEngine,
  type DictationKeySource,
  type DictationLanguageCode,
  type DictationModelOption,
  type DictationSettings,
  MAX_DICTATION_DAILY_MINUTES,
  type MyDictation,
  type UpdateDictationSettingsRequest,
} from "@ocw/contracts";

/**
 * 07.13.1.1.5 D-02, D-03, ADR-0052: the pure half of the dictation settings (Settings › Dictation for admins, Settings ›
 * Dictation language for every member). The API decides and validates everything again; these helpers only shape the
 * form and send the smallest change.
 */

type CloudEngine = "groq" | "openai";
const isCloud = (e: DictationEngine | null): e is CloudEngine => e === "groq" || e === "openai";

// ---------------------------------------------------------------- language names (D-03)

/** `jw` is Whisper's own code for Javanese; the browser names it through `jv`. */
const DISPLAY_CODE: Partial<Record<DictationLanguageCode, string>> = { jw: "jv" };

function displayNames(locale: string): Intl.DisplayNames {
  try {
    return new Intl.DisplayNames([locale, "en"], { type: "language", fallback: "none" });
  } catch {
    return new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
  }
}

const english = () => displayNames("en");

function nameWith(names: Intl.DisplayNames, code: DictationLanguageCode, locale: string): string {
  const tag = DISPLAY_CODE[code] ?? code;
  const raw = names.of(tag) ?? english().of(tag) ?? code;
  const name = raw === tag ? (english().of(tag) ?? code) : raw;
  let upper: string;
  try {
    upper = name.charAt(0).toLocaleUpperCase(locale);
  } catch {
    upper = name.charAt(0).toUpperCase();
  }
  return upper + name.slice(1);
}

/** One language's name in the browser's language, first letter upper-cased ("Español"), English as the fallback. */
export function dictationLanguageName(code: DictationLanguageCode, locale: string): string {
  return nameWith(displayNames(locale), code, locale);
}

/** Every Whisper language by name in the browser's language, sorted by name (computed on the client only). */
export function dictationLanguageOptions(locale: string): { code: DictationLanguageCode; name: string }[] {
  const names = displayNames(locale);
  const sortLocale = names.resolvedOptions().locale;
  return DICTATION_LANGUAGE_CODES.map((code) => ({ code, name: nameWith(names, code, locale) })).sort(
    (a, b) => a.name.localeCompare(b.name, sortLocale),
  );
}

// ---------------------------------------------------------------- engines, models and cost (D-01, D-02)

export type EngineValue = DictationEngine | "off";

export interface EngineChoice {
  value: EngineValue;
  label: string;
  /** The saved self-hosted engine whose service does not answer right now. */
  unavailable: boolean;
}

/**
 * Off, Groq, OpenAI, and Self-hosted Whisper only while its service answers; when it is the saved engine and does not
 * answer it stays listed (the current choice), marked unavailable.
 */
export function engineChoices(settings: DictationSettings): EngineChoice[] {
  const engines: DictationEngine[] = ["groq", "openai"];
  if (settings.selfHosted.available || settings.engine === "self_hosted") engines.push("self_hosted");
  return [
    { value: "off", label: "Off", unavailable: false },
    ...engines.map((e) => ({
      value: e,
      label: DICTATION_ENGINE_META[e].label,
      unavailable: e === "self_hosted" && !settings.selfHosted.available,
    })),
  ];
}

/** A cloud engine's models (default first), or the operator's one self-hosted model, read-only. */
export function modelChoices(
  engine: DictationEngine | null,
  settings: DictationSettings,
): { readOnly: boolean; options: DictationModelOption[] } {
  if (engine === null) return { readOnly: true, options: [] };
  if (engine === "self_hosted") {
    const id = settings.selfHosted.model;
    return { readOnly: true, options: [{ id, label: id, hint: "", isDefault: true }] };
  }
  const models = DICTATION_CLOUD_MODELS[engine];
  return { readOnly: false, options: [...models].sort((a, b) => Number(b.isDefault) - Number(a.isDefault)) };
}

/** The model a newly chosen engine starts on: its default (or the operator's self-hosted one); none when off. */
export const engineDefaultModel = (
  engine: DictationEngine | null,
  settings: DictationSettings,
): string | null => modelChoices(engine, settings).options[0]?.id ?? null;

/** "On · Groq · Whisper Large v3 Turbo", or how to turn it on. */
export function dictationStatusLine(settings: DictationSettings): string {
  if (!settings.engine) return "Off. Choose an engine to turn dictation on for everyone.";
  const model =
    modelChoices(settings.engine, settings).options.find((m) => m.id === settings.model)?.label ??
    settings.model ??
    "";
  return ["On", DICTATION_ENGINE_META[settings.engine].label, model].filter(Boolean).join(" · ");
}

export const ENGINE_COST_LINE: Readonly<Record<DictationEngine, string>> = {
  groq: "Paid: billed to your organization per minute of audio, at least 10 seconds a request.",
  openai: "Paid: billed to your organization per minute of audio.",
  self_hosted: "Free: audio stays on your server.",
};

export const SELF_HOSTED_MISSING_LINE =
  "Self-hosted Whisper appears here once the whisper service is running. See docs/INSTALL.md › Dictation.";

// ---------------------------------------------------------------- the draft and its patch (D-02, T-03)

/** The form's state: the cap kept as typed text; the typed key lives only here and in the save's variables. */
export interface DictationDraft {
  engine: DictationEngine | null;
  model: string | null;
  keySource: Record<CloudEngine, DictationKeySource>;
  apiKey: string;
  defaultLanguage: DictationLanguageCode;
  dailyMinutesCap: string;
}

/**
 * The draft of saved settings. The saved engine keeps its saved key source; another cloud engine starts on the Settings
 * › Models key when that key is usable and none of its own is saved, else on a key of its own.
 */
export function draftFrom(settings: DictationSettings): DictationDraft {
  const sourceOf = (e: CloudEngine): DictationKeySource => {
    const key = settings.keys[e];
    if (settings.engine === e) return key.source;
    if (key.source === "models") return "models";
    return key.modelsKeyAvailable && !key.hint ? "models" : "own";
  };
  return {
    engine: settings.engine,
    model: settings.engine ? (settings.model ?? engineDefaultModel(settings.engine, settings)) : null,
    keySource: { groq: sourceOf("groq"), openai: sourceOf("openai") },
    apiKey: "",
    defaultLanguage: settings.defaultLanguage,
    dailyMinutesCap: String(settings.dailyMinutesCap),
  };
}

/** The cap as a whole number from 1 to 1440, or null. */
export function parseDailyMinutes(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= MAX_DICTATION_DAILY_MINUTES ? n : null;
}

/**
 * Only what changed, or null: the model with every engine change, `keySource` only when the target engine's source
 * changed, `apiKey` only when typed for a key of its own (never together with `keySource: "models"`).
 */
export function dictationSettingsPatch(
  saved: DictationSettings,
  draft: DictationDraft,
): UpdateDictationSettingsRequest | null {
  const patch: UpdateDictationSettingsRequest = {};
  const engine = draft.engine;
  if (engine !== saved.engine) {
    patch.engine = engine;
    if (engine !== null) {
      const model = draft.model ?? engineDefaultModel(engine, saved);
      if (model) patch.model = model;
    }
  } else if (engine !== null && draft.model !== null && draft.model !== saved.model) {
    patch.model = draft.model;
  }
  if (isCloud(engine)) {
    const source = draft.keySource[engine];
    if (source !== saved.keys[engine].source) patch.keySource = source;
    const typed = draft.apiKey.trim();
    if (source === "own" && typed) patch.apiKey = typed;
  }
  if (draft.defaultLanguage !== saved.defaultLanguage) patch.defaultLanguage = draft.defaultLanguage;
  const cap = parseDailyMinutes(draft.dailyMinutesCap);
  if (cap !== null && cap !== saved.dailyMinutesCap) patch.dailyMinutesCap = cap;
  return Object.keys(patch).length > 0 ? patch : null;
}

export type DictationDraftErrors = Partial<Record<"dailyMinutesCap" | "apiKey" | "keySource", string>>;

/** What stops a Save, worded per field (the API answers the same sentences on its own). */
export function draftErrors(draft: DictationDraft, settings: DictationSettings): DictationDraftErrors {
  const errors: DictationDraftErrors = {};
  if (parseDailyMinutes(draft.dailyMinutesCap) === null)
    errors.dailyMinutesCap = `Enter a whole number from 1 to ${MAX_DICTATION_DAILY_MINUTES}.`;
  const engine = draft.engine;
  if (isCloud(engine)) {
    const key = settings.keys[engine];
    if (draft.keySource[engine] === "models") {
      if (!key.modelsKeyAvailable)
        errors.keySource = DICTATION_ERRORS.dictation_models_key_unavailable.message;
    } else {
      const typed = draft.apiKey.trim();
      const savedOwn = key.source === "own" && key.hint !== null;
      if (typed && typed.length < 8) errors.apiKey = "Keys are at least 8 characters.";
      else if (!typed && !savedOwn) errors.apiKey = DICTATION_ERRORS.dictation_key_required.message;
    }
  }
  return errors;
}

/** "Used today: 2 of 60 minutes." (seconds rounded up to whole minutes). */
export function usedTodayLine(my: Pick<MyDictation, "secondsUsedToday" | "dailyMinutesCap">): string {
  return `Used today: ${Math.ceil(my.secondsUsedToday / 60)} of ${my.dailyMinutesCap} minutes.`;
}
