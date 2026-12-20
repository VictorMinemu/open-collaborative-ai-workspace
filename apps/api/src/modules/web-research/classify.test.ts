import { expect, it } from "vitest";
import { classifyQuestion } from "./classify";

it.each([
  ["¿Quién fue Clara Campoamor?", "quick_fact", "es"],
  ["who is Grace Hopper", "quick_fact", "en"],
  ["npm ERESOLVE error", "code", "en"],
  ["BOE ley de costas", "legal_es", "es"],
  ["paper doi transformer", "research", "en"],
  ["últimas noticias", "news", "es"],
  ["how to plan a trip", "general", "en"],
  ["¿dónde está la Puerta del Sol?", "quick_fact", "es"],
  ["API error 1001", "code", "en"],
] as const)("classifies %s", (q, kind, lang) => expect(classifyQuestion(q)).toMatchObject({ kind, lang }));
it("honors the requested kind and language, detects named place questions", () => {
  expect(classifyQuestion("Noticias de hoy", "research", "en-GB")).toMatchObject({
    kind: "research",
    lang: "en",
  });
  expect(classifyQuestion("¿Dónde está la Puerta del Sol?").placeHint).toBe(true);
  expect(classifyQuestion("¿Dónde está document.getElementById?", "code").placeHint).toBe(false);
});
