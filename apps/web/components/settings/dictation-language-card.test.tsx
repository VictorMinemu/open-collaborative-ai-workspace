import { DICTATION_ERRORS, type MyDictation } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { dictationLanguageOptions } from "@/lib/dictation-settings";
import { AUTO_HINT, DictationLanguageForm, languageItems } from "./dictation-language-card";

/**
 * Settings › Dictation language (07.13.1.1.5 D-03, ADR-0052): the member's own language. Static markup in node: the
 * select and what it shows, the order of its options, the automatic hint, the not-configured line and today's minutes.
 */

const mine = (p: Partial<MyDictation> = {}): MyDictation => ({
  available: true,
  engine: "groq",
  language: null,
  effectiveLanguage: "es",
  orgDefaultLanguage: "es",
  dailyMinutesCap: 60,
  secondsUsedToday: 0,
  maxSeconds: 300,
  ...p,
});

const render = (my: MyDictation) =>
  renderToStaticMarkup(
    <DictationLanguageForm my={my} locale="en" saving={false} onChange={async () => my} />,
  );

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const textOf = (html: string, id: string) => {
  const m = html.match(new RegExp(`<([a-z]+)[^>]*data-testid="${id}"[^>]*>([\\s\\S]*?)</\\1>`));
  return m ? text(m[2] ?? "") : null;
};

describe("DictationLanguageForm", () => {
  it("shows the organization default by name, in a select labelled Language", () => {
    const html = render(mine());
    expect(textOf(html, "dictation-language")).toBe("Organization default (Spanish)");
    const trigger = html.match(/<button[^>]*data-testid="dictation-language"[^>]*>/)?.[0] ?? "";
    const labelId = trigger.match(/aria-labelledby="([^"]+)"/)?.[1];
    expect(labelId).toBeTruthy();
    expect(html).toMatch(new RegExp(`id="${labelId}"[^>]*>Language<`));
    expect(text(html)).not.toContain(AUTO_HINT);
  });

  it("offers the default, every language by name, then Detect automatically", () => {
    const items = languageItems(mine(), "en");
    expect(items[0]).toEqual({ value: "default", label: "Organization default (Spanish)" });
    expect(items.at(-1)).toEqual({ value: "auto", label: "Detect automatically" });
    expect(items.slice(1, -1)).toEqual(
      dictationLanguageOptions("en").map((l) => ({ value: l.code, label: l.name })),
    );
  });

  it("automatic shows its hint; a language shows its name", () => {
    expect(AUTO_HINT).toBe(
      "The engine guesses the language of each recording. Short ones can be guessed wrong.",
    );
    const auto = render(mine({ language: "auto", effectiveLanguage: "auto" }));
    expect(textOf(auto, "dictation-language")).toBe("Detect automatically");
    expect(text(auto)).toContain(AUTO_HINT);
    expect(textOf(render(mine({ language: "en", effectiveLanguage: "en" })), "dictation-language")).toBe(
      "English",
    );
  });

  it("says when the organization has no engine and still lets the member choose", () => {
    const html = render(mine({ available: false, engine: null }));
    expect(textOf(html, "dictation-language-not-configured")).toBe(
      DICTATION_ERRORS.dictation_not_configured.message,
    );
    expect(html.match(/<button[^>]*data-testid="dictation-language"[^>]*>/)?.[0]).not.toMatch(
      / disabled=""| aria-disabled="true"| data-disabled=""/,
    );
    expect(html).not.toContain("dictation-used-today");
    expect(render(mine())).not.toContain("dictation-language-not-configured");
  });

  it("shows today's minutes while dictation is available", () => {
    expect(textOf(render(mine({ secondsUsedToday: 61 })), "dictation-used-today")).toBe(
      "Used today: 2 of 60 minutes.",
    );
  });
});
