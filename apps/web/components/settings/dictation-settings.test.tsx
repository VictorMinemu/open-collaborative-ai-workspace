import type { DictationSettings } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ENGINE_COST_LINE, SELF_HOSTED_MISSING_LINE } from "@/lib/dictation-settings";
import { DictationSettingsForm } from "./dictation-settings";
import { SETTINGS_SECTIONS } from "./settings-nav";

describe("Settings › Dictation in the nav", () => {
  it("is listed for provider.manage only, right after Account pool", () => {
    const entry = SETTINGS_SECTIONS.find((s) => s.id === "dictation");
    expect(entry).toMatchObject({
      label: "Dictation",
      href: "/settings/dictation",
      permission: "provider.manage",
    });
    const ids = SETTINGS_SECTIONS.map((s) => s.id);
    expect(ids.indexOf("dictation")).toBe(ids.indexOf("account-pool") + 1);
  });
});

/**
 * Settings › Dictation (07.13.1.1.5 D-01, D-02, ADR-0052): static markup in node. The state line, the fields in order,
 * the cost line, the key shown back only as its hint (T-01), the self-hosted line and a name on every control.
 */

const SELF_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2";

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

const groqOwn = settings({
  engine: "groq",
  model: "whisper-large-v3-turbo",
  keys: {
    groq: { source: "own", hint: "1234", modelsKeyAvailable: false },
    openai: { source: "own", hint: null, modelsKeyAvailable: false },
  },
});

const render = (s: DictationSettings) =>
  renderToStaticMarkup(
    <DictationSettingsForm settings={s} saving={false} onSave={async () => s} locale="en" />,
  );

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** The text of the first element carrying a testid (its own close tag; these elements never nest their own tag). */
const textOf = (html: string, id: string) => {
  const m = html.match(new RegExp(`<([a-z]+)[^>]*data-testid="${id}"[^>]*>([\\s\\S]*?)</\\1>`));
  return m ? text(m[2] ?? "") : null;
};

describe("DictationSettingsForm", () => {
  it("off: says how to turn it on and shows no key section", () => {
    const html = render(settings());
    expect(textOf(html, "dictation-status")).toBe("Off. Choose an engine to turn dictation on for everyone.");
    expect(html).not.toContain('data-testid="dictation-key-source-own"');
    expect(html).not.toContain('data-testid="dictation-api-key"');
    expect(html).not.toContain('data-testid="dictation-cost"');
    expect(html).toContain('data-testid="dictation-org-language"');
    expect(html).toContain('data-testid="dictation-daily-minutes"');
    expect(html).toMatch(
      /<button[^>]*data-testid="dictation-save"[^>]*disabled=""|disabled=""[^>]*data-testid="dictation-save"/,
    );
  });

  it("Groq with its own key: the state, the model, the cost and the key only as its hint", () => {
    const html = render(groqOwn);
    expect(textOf(html, "dictation-status")).toBe("On · Groq · Whisper Large v3 Turbo");
    expect(textOf(html, "dictation-model")).toBe("Whisper Large v3 Turbo");
    expect(textOf(html, "dictation-engine")).toBe("Groq");
    expect(textOf(html, "dictation-org-language")).toBe("Spanish");
    expect(textOf(html, "dictation-cost")).toBe(ENGINE_COST_LINE.groq);
    expect(textOf(html, "dictation-key-saved")).toBe("••••••••1234");
    expect(html).toContain('data-testid="dictation-replace-key"');
    expect(html).not.toContain('data-testid="dictation-api-key"');
    expect(html).toContain('data-testid="dictation-key-source-models"');
    expect(html).toContain('data-testid="dictation-key-source-own"');
    // Never a key value in any input.
    expect(html).not.toMatch(/<input[^>]*type="password"[^>]*value="[^"]+"/);
  });

  it("a cloud engine without a saved key asks for one in a password field that is never filled", () => {
    const html = render(settings({ engine: "openai", model: "gpt-4o-mini-transcribe" }));
    const input = html.match(/<input[^>]*data-testid="dictation-api-key"[^>]*>/)?.[0] ?? "";
    expect(input).toContain('type="password"');
    expect(input).toContain('autoComplete="off"');
    expect(input).toContain('value=""');
    expect(text(html)).toContain("OpenAI API key");
  });

  it("the Settings › Models row is disabled with the contract's sentence when that key is unusable", () => {
    const html = render(groqOwn);
    const row = html.match(/<button[^>]*data-testid="dictation-key-source-models"[^>]*>/)?.[0] ?? "";
    expect(row).toContain("disabled");
    expect(text(html)).toContain("Settings › Models has no usable key for this engine.");
  });

  it("without the whisper service, one line says where Self-hosted Whisper comes from", () => {
    expect(textOf(render(settings()), "dictation-self-hosted-missing")).toBe(SELF_HOSTED_MISSING_LINE);
    expect(render(settings({ selfHosted: { available: true, model: SELF_MODEL } }))).not.toContain(
      "dictation-self-hosted-missing",
    );
  });

  it("self-hosted shows the operator's model read-only and the free cost line", () => {
    const html = render(
      settings({
        engine: "self_hosted",
        model: SELF_MODEL,
        selfHosted: { available: true, model: SELF_MODEL },
      }),
    );
    expect(text(html)).toContain("Set by the server (OCW_WHISPER_MODEL).");
    expect(textOf(html, "dictation-cost")).toBe(ENGINE_COST_LINE.self_hosted);
    expect(html).not.toContain('data-testid="dictation-key-source-own"');
  });

  it("names every control", () => {
    const html = render(settings({ engine: "openai", model: "gpt-4o-mini-transcribe" }));
    for (const id of ["dictation-engine", "dictation-model", "dictation-org-language"]) {
      const tag = html.match(new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`))?.[0] ?? "";
      expect(tag, id).toMatch(/aria-labelledby="[^"]+"/);
    }
    for (const id of ["dictation-api-key", "dictation-daily-minutes"]) {
      const tag = html.match(new RegExp(`<input[^>]*data-testid="${id}"[^>]*>`))?.[0] ?? "";
      const inputId = tag.match(/ id="([^"]+)"/)?.[1];
      expect(inputId, id).toBeTruthy();
      expect(html).toContain(`for="${inputId}"`);
    }
    expect(html).toMatch(
      /role="radiogroup"[^>]*aria-label="API key"|aria-label="API key"[^>]*role="radiogroup"/,
    );
  });
});
