import { expect, it } from "vitest";
import { bestMatches } from "./best-matches";

it("hides an empty or single-kind text ranking and keeps at most the fused top three", () => {
  const a = { kind: "message" as const };
  const b = { kind: "file" as const };
  expect(bestMatches([])).toBeUndefined();
  expect(bestMatches([a, a])).toBeUndefined();
  expect(bestMatches([a, a, a, b])).toBeUndefined();
  expect(bestMatches([a, b, a, b])).toEqual([a, b, a]);
});
it("shows a single-kind ranking when a top hit was found only by meaning", () => {
  const hit = { kind: "memory" as const, meaningOnly: true };
  expect(bestMatches([hit])).toEqual([hit]);
});
