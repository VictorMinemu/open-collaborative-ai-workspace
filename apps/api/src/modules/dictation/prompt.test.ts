import { describe, expect, it } from "vitest";
import { buildDictationPrompt, isNotSpeech } from "./prompt";

/**
 * 07.13.1.1.5 (D-03): a glossary of names, never chat content; sanitized and capped. Review WR-03: no sentence a person
 * could have said (Whisper echoes its prompt on silence), and an echo or a known silence phrase is no speech.
 */

describe("buildDictationPrompt", () => {
  it("Spanish and English: the names behind a label, never a sentence someone could say", () => {
    expect(buildDictationPrompt({ language: "es", terms: ["Autofy Labs", "OCW"] })).toBe(
      "Nombres: Autofy Labs, OCW.",
    );
    expect(buildDictationPrompt({ language: "en", terms: ["Autofy Labs", "OCW"] })).toBe(
      "Names: Autofy Labs, OCW.",
    );
  });

  it("another language or automatic: the names alone", () => {
    expect(buildDictationPrompt({ language: "fr", terms: ["Autofy Labs", "OCW"] })).toBe("Autofy Labs, OCW.");
    expect(buildDictationPrompt({ language: "auto", terms: ["Autofy Labs", "OCW"] })).toBe(
      "Autofy Labs, OCW.",
    );
    expect(buildDictationPrompt({ language: null, terms: ["OCW"] })).toBe("OCW.");
  });

  it("no names: no prompt, in every language", () => {
    expect(buildDictationPrompt({ language: "auto", terms: [] })).toBeNull();
    expect(buildDictationPrompt({ language: "de", terms: ["  ", "\n"] })).toBeNull();
    expect(buildDictationPrompt({ language: "es", terms: [] })).toBeNull();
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
    expect(capped.startsWith("Nombres: ")).toBe(true);
    expect(capped.endsWith(".")).toBe(true);
    // Names are dropped from the end, whole.
    expect(capped).toContain(`${"Proyecto".padEnd(50, "o")}0`);
    expect(capped).not.toContain(`${"Proyecto".padEnd(50, "o")}39`);
  });
});

describe("isNotSpeech: what Whisper writes when nobody spoke (review WR-03)", () => {
  const prompt = "Nombres: Autofy Labs, Proyecto Cañón, OCW.";

  it("blank text", () => {
    expect(isNotSpeech("", prompt)).toBe(true);
    expect(isNotSpeech("  …  ", prompt)).toBe(true);
  });

  it("the prompt echoed back, whole or in part, in any case or punctuation", () => {
    expect(isNotSpeech("Nombres: Autofy Labs, Proyecto Cañón, OCW.", prompt)).toBe(true);
    expect(isNotSpeech("nombres autofy labs", prompt)).toBe(true);
    expect(isNotSpeech("Proyecto Cañón, OCW.", prompt)).toBe(true);
    expect(isNotSpeech("Autofy Labs, Proyecto Cañón", "Autofy Labs, Proyecto Cañón, OCW.")).toBe(true);
  });

  it("one name said alone, or a sentence that uses the names, is speech", () => {
    expect(isNotSpeech("Autofy Labs.", prompt)).toBe(false);
    expect(isNotSpeech("OCW", prompt)).toBe(false);
    expect(isNotSpeech("Revisa el Proyecto Cañón y OCW mañana.", prompt)).toBe(false);
    expect(isNotSpeech("Hola, esto es un dictado de prueba.", prompt)).toBe(false);
    expect(isNotSpeech("Hola, esto es un dictado de prueba.", null)).toBe(false);
  });

  it("Whisper's well-known silence phrases, alone", () => {
    for (const phrase of [
      "Subtítulos realizados por la comunidad de Amara.org",
      "Subtítulos por la comunidad de Amara.org",
      "¡Gracias por ver el video!",
      "Gracias por ver.",
      "Thanks for watching!",
      "Thank you for watching.",
      "you",
    ]) {
      expect(isNotSpeech(phrase, null), phrase).toBe(true);
    }
    // Inside real speech they stay.
    expect(isNotSpeech("Gracias por ver el informe, lo reviso hoy.", null)).toBe(false);
    expect(isNotSpeech("Gracias.", null)).toBe(false);
    expect(isNotSpeech("Thank you.", null)).toBe(false);
  });
});
