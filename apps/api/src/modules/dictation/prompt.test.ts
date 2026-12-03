import { describe, expect, it } from "vitest";
import { buildDictationPrompt } from "./prompt";

/** 07.13.1.1.5 (D-03): one punctuated sentence and a glossary of names, never chat content; sanitized and capped. */

const ES = "Hola, ¿qué tal? Esto es un dictado en español, con tildes, eñes y signos de puntuación.";
const EN = "Hello, how are you? This is a dictation in English, with punctuation.";

describe("buildDictationPrompt", () => {
  it("Spanish: the sentence, then the names", () => {
    const p = buildDictationPrompt({ language: "es", terms: ["Autofy Labs", "OCW"] });
    expect(p?.startsWith(ES)).toBe(true);
    expect(p?.endsWith("Nombres: Autofy Labs, OCW.")).toBe(true);
  });

  it("English: the sentence, then the names", () => {
    const p = buildDictationPrompt({ language: "en", terms: ["Autofy Labs", "OCW"] });
    expect(p?.startsWith(EN)).toBe(true);
    expect(p?.endsWith("Names: Autofy Labs, OCW.")).toBe(true);
  });

  it("another language or automatic: the names alone", () => {
    expect(buildDictationPrompt({ language: "fr", terms: ["Autofy Labs", "OCW"] })).toBe("Autofy Labs, OCW.");
    expect(buildDictationPrompt({ language: "auto", terms: ["Autofy Labs", "OCW"] })).toBe(
      "Autofy Labs, OCW.",
    );
    expect(buildDictationPrompt({ language: null, terms: ["OCW"] })).toBe("OCW.");
  });

  it("no names and no sentence: no prompt", () => {
    expect(buildDictationPrompt({ language: "auto", terms: [] })).toBeNull();
    expect(buildDictationPrompt({ language: "de", terms: ["  ", "\n"] })).toBeNull();
    expect(buildDictationPrompt({ language: "es", terms: [] })).toBe(ES);
  });

  it("names are deduplicated case-insensitively, stripped of control characters and line breaks", () => {
    const p = buildDictationPrompt({
      language: "auto",
      terms: ["Autofy Labs", "autofy labs", "Back\nend\u0007 Team", "  OCW\t "],
    });
    expect(p).toBe("Autofy Labs, Back end Team, OCW.");
  });

  it("each name at most 60 characters, at most 40 names, the whole prompt at most 600", () => {
    const long = "x".repeat(100);
    expect(buildDictationPrompt({ language: "auto", terms: [long] })).toBe(`${"x".repeat(60)}.`);
    const many = Array.from({ length: 60 }, (_, i) => `T${i}`);
    const forty = buildDictationPrompt({ language: "auto", terms: many }) ?? "";
    expect(forty.split(", ")).toHaveLength(40);
    const wide = Array.from({ length: 40 }, (_, i) => `${"Proyecto".padEnd(50, "o")}${i}`);
    const capped = buildDictationPrompt({ language: "es", terms: wide }) ?? "";
    expect(capped.length).toBeLessThanOrEqual(600);
    expect(capped.startsWith(ES)).toBe(true);
    expect(capped.endsWith(".")).toBe(true);
    // Names are dropped from the end, whole.
    expect(capped).toContain(`${"Proyecto".padEnd(50, "o")}0`);
    expect(capped).not.toContain(`${"Proyecto".padEnd(50, "o")}39`);
  });
});
