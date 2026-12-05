import {
  DICTATION_ERRORS,
  DICTATION_LANGUAGE_CODES,
  type DictationSettings,
  UpdateDictationSettingsRequest,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  type DictationDraft,
  dictationLanguageName,
  dictationLanguageOptions,
  dictationSettingsPatch,
  draftErrors,
  draftFrom,
  ENGINE_COST_LINE,
  engineChoices,
  modelChoices,
  usedTodayLine,
} from "./dictation-settings";

/** 07.13.1.1.5 D-02, D-03 (ADR-0052): the pure half of Settings › Dictation and Settings › Dictation language. */

const SELF_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2";
const KEY = "typed-key-not-real";

const settings = (p: Partial<DictationSettings> = {}): DictationSettings => ({
  engine: null,
  model: null,
  defaultLanguage: "es",
  dailyMinutesCap: 60,
  keys: {
    groq: { source: "own", hint: null, modelsKeyAvailable: false },
    openai: { source: "own", hint: null, modelsKeyAvailable: false },
  },
  selfHosted: { available: false, model: SELF_MODEL },
  ...p,
});

const groqOwn = () =>
  settings({
    engine: "groq",
    model: "whisper-large-v3-turbo",
    keys: {
      groq: { source: "own", hint: "1234", modelsKeyAvailable: true },
      openai: { source: "own", hint: null, modelsKeyAvailable: false },
    },
  });

const openaiModels = () =>
  settings({
    engine: "openai",
    model: "gpt-4o-mini-transcribe",
    keys: {
      groq: { source: "own", hint: null, modelsKeyAvailable: false },
      openai: { source: "models", hint: null, modelsKeyAvailable: true },
    },
  });

const edit = (s: DictationSettings, p: Partial<DictationDraft>): DictationDraft => ({
  ...draftFrom(s),
  ...p,
});

describe("dictationLanguageOptions / dictationLanguageName", () => {
  it("names all 98 Whisper languages in the browser's language, sorted by name", () => {
    const en = dictationLanguageOptions("en");
    expect(en).toHaveLength(98);
    expect(new Set(en.map((o) => o.code))).toEqual(new Set(DICTATION_LANGUAGE_CODES));
    expect(en).toContainEqual({ code: "es", name: "Spanish" });
    expect(en).toContainEqual({ code: "en", name: "English" });
    expect(en.find((o) => o.code === "jw")?.name).toBe("Javanese");
    const names = en.map((o) => o.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en")));
    for (const o of en) expect(o.name).not.toBe(o.code);
  });

  it("upper-cases the first letter in other languages, and falls back to English on a broken locale", () => {
    expect(dictationLanguageOptions("es").find((o) => o.code === "es")?.name).toBe("Español");
    expect(dictationLanguageName("es", "en")).toBe("Spanish");
    expect(dictationLanguageName("de", "not a locale!")).toBe("German");
  });
});

describe("engineChoices", () => {
  const ids = (s: DictationSettings) => engineChoices(s).map((c) => c.value);

  it("offers Self-hosted Whisper only while it answers, or while it is the saved engine (then marked)", () => {
    expect(ids(settings({ selfHosted: { available: true, model: SELF_MODEL } }))).toEqual([
      "off",
      "groq",
      "openai",
      "self_hosted",
    ]);
    expect(engineChoices(settings()).map((c) => c.label)).toEqual(["Off", "Groq", "OpenAI"]);
    expect(ids(groqOwn())).toEqual(["off", "groq", "openai"]);
    const down = engineChoices(settings({ engine: "self_hosted", model: SELF_MODEL }));
    expect(down.map((c) => c.value)).toEqual(["off", "groq", "openai", "self_hosted"]);
    expect(down.find((c) => c.value === "self_hosted")?.unavailable).toBe(true);
    expect(down.find((c) => c.value === "groq")?.unavailable).toBe(false);
  });
});

describe("modelChoices and the cost lines", () => {
  it("lists the cloud models with their hints, the default first; self-hosted is the operator's one, read-only", () => {
    const groq = modelChoices("groq", settings());
    expect(groq.readOnly).toBe(false);
    expect(groq.options.map((m) => [m.label, m.hint, m.isDefault])).toEqual([
      ["Whisper Large v3 Turbo", "Fastest, lowest cost", true],
      ["Whisper Large v3", "Most accurate", false],
    ]);
    const self = modelChoices("self_hosted", settings());
    expect(self.readOnly).toBe(true);
    expect(self.options.map((m) => m.id)).toEqual([SELF_MODEL]);
    expect(modelChoices(null, settings()).options).toEqual([]);
  });

  it("words what each engine costs, exactly", () => {
    expect(ENGINE_COST_LINE).toEqual({
      groq: "Paid: billed to your organization per minute of audio, at least 10 seconds a request.",
      openai: "Paid: billed to your organization per minute of audio.",
      self_hosted: "Free: audio stays on your server.",
    });
  });
});

describe("draftFrom and dictationSettingsPatch: only what changed (T-03)", () => {
  const parses = (p: ReturnType<typeof dictationSettingsPatch>) => {
    expect(p).not.toBeNull();
    expect(UpdateDictationSettingsRequest.safeParse(p).success).toBe(true);
    return p;
  };

  it("an untouched draft sends nothing", () => {
    for (const s of [settings(), groqOwn(), openaiModels()])
      expect(dictationSettingsPatch(s, draftFrom(s))).toBeNull();
  });

  it("off → Groq with a key of its own sends the engine, its default model and the key", () => {
    const s = settings();
    const p = dictationSettingsPatch(
      s,
      edit(s, { engine: "groq", model: "whisper-large-v3-turbo", apiKey: KEY }),
    );
    expect(parses(p)).toEqual({ engine: "groq", model: "whisper-large-v3-turbo", apiKey: KEY });
  });

  it("only the cap changed → only the cap", () => {
    const s = groqOwn();
    expect(parses(dictationSettingsPatch(s, edit(s, { dailyMinutesCap: "30" })))).toEqual({
      dailyMinutesCap: 30,
    });
  });

  it("own → Settings › Models sends the source and never the typed key with it", () => {
    const s = groqOwn();
    const p = dictationSettingsPatch(
      s,
      edit(s, { keySource: { groq: "models", openai: "own" }, apiKey: KEY }),
    );
    expect(parses(p)).toEqual({ keySource: "models" });
  });

  it("Settings › Models → own with a typed key sends both", () => {
    const s = openaiModels();
    const p = dictationSettingsPatch(s, edit(s, { keySource: { groq: "own", openai: "own" }, apiKey: KEY }));
    expect(parses(p)).toEqual({ keySource: "own", apiKey: KEY });
  });

  it("turning it off sends only the engine", () => {
    const s = groqOwn();
    expect(parses(dictationSettingsPatch(s, edit(s, { engine: null, model: null })))).toEqual({
      engine: null,
    });
  });

  it("a newly chosen engine starts on the Settings › Models key when one is usable and none of its own is saved", () => {
    const s = settings({
      keys: {
        groq: { source: "own", hint: null, modelsKeyAvailable: true },
        openai: { source: "own", hint: "9876", modelsKeyAvailable: true },
      },
    });
    expect(draftFrom(s).keySource).toEqual({ groq: "models", openai: "own" });
    const p = dictationSettingsPatch(s, edit(s, { engine: "groq", model: "whisper-large-v3-turbo" }));
    expect(parses(p)).toEqual({ engine: "groq", model: "whisper-large-v3-turbo", keySource: "models" });
  });

  it("the language and another model are sent alone", () => {
    const s = groqOwn();
    expect(
      parses(dictationSettingsPatch(s, edit(s, { defaultLanguage: "en", model: "whisper-large-v3" }))),
    ).toEqual({
      model: "whisper-large-v3",
      defaultLanguage: "en",
    });
  });
});

describe("draftErrors", () => {
  it("the minutes are a whole number from 1 to 1440", () => {
    const s = groqOwn();
    for (const cap of ["0", "1441", "2.5", "", "abc"])
      expect(draftErrors(edit(s, { dailyMinutesCap: cap }), s).dailyMinutesCap).toBe(
        "Enter a whole number from 1 to 1440.",
      );
    expect(draftErrors(edit(s, { dailyMinutesCap: "1440" }), s)).toEqual({});
  });

  it("a cloud engine needs a key: its own (saved or typed, 8 characters or more) or a usable Models one", () => {
    const off = settings();
    const groq = (p: Partial<DictationDraft>) =>
      edit(off, { engine: "groq", model: "whisper-large-v3-turbo", ...p });
    expect(draftErrors(groq({}), off).apiKey).toBe("Add an API key for this engine.");
    expect(draftErrors(groq({ apiKey: "short" }), off).apiKey).toBe("Keys are at least 8 characters.");
    expect(draftErrors(groq({ apiKey: KEY }), off)).toEqual({});
    expect(draftErrors(groq({ keySource: { groq: "models", openai: "own" } }), off).keySource).toBe(
      DICTATION_ERRORS.dictation_models_key_unavailable.message,
    );
    expect(draftErrors(draftFrom(groqOwn()), groqOwn())).toEqual({});
  });
});

describe("usedTodayLine", () => {
  it("rounds today's seconds up to whole minutes", () => {
    expect(usedTodayLine({ secondsUsedToday: 0, dailyMinutesCap: 60 })).toBe("Used today: 0 of 60 minutes.");
    expect(usedTodayLine({ secondsUsedToday: 61, dailyMinutesCap: 60 })).toBe("Used today: 2 of 60 minutes.");
  });
});
