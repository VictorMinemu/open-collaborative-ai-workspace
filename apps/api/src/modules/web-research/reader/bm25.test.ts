import { expect, it } from "vitest";
import { bm25Rank } from "./bm25";

it("ranks the rare term first, folding accents and stop words", () => {
  const rows = [
    "the coast",
    "Informacion de la costa y navegación",
    "costa de Galicia",
    "la costa y el mar",
    "la costa de Lugo",
  ];
  const scores = bm25Rank(rows, "información de la costa");
  expect(scores[0]).toBe(1);
  expect(scores.at(-1)).toBe(0);
  expect(bm25Rank(rows, "the and de la")).toEqual([0, 1, 2, 3, 4]);
});
