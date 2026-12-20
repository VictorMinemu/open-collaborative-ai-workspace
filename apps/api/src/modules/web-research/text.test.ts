import { expect, it } from "vitest";
import { foldText, normalizeQuery, normQuote, tokenize } from "./text";

it("folds accents, composed forms and case", () =>
  expect(foldText("İNFORMACIÓN y NIÑO")).toBe("informacion y nino"));
it("drops Spanish and English stop words without losing codes or Unicode", () => {
  expect(tokenize("¿Cuál es la ley de costas in the US and 日本? 2024")).toEqual([
    "ley",
    "costas",
    "us",
    "日本",
    "2024",
  ]);
});
it("normalizes queries without conflating quoted operators or sites", () => {
  expect(normalizeQuery("   Ley  de Costas ")).toBe(normalizeQuery("ley de costas"));
  expect(normalizeQuery("C++")).not.toBe(normalizeQuery("C#"));
});
it("normalizes curly quotes, dashes and whitespace but preserves the actual statement", () => {
  expect(normQuote("  “A\t—\nB’s” ")).toBe('"A - B\'s"');
  expect(normQuote("Sí")).not.toBe(normQuote("Si"));
});
