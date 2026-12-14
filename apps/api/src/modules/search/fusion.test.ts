import { expect, it } from "vitest";
import { applyOrder, fuseRrf, rerankHits } from "./fusion";

const hit = (id: string) => ({ kind: "message" as const, id, snippet: id, title: "", sourceVersion: 1 });
it("RRF k=60 ranks the same item at 1 and 3 above a singleton at 2", () => {
  const fused = fuseRrf([hit("a"), hit("b")], [hit("c"), hit("d"), hit("a")]);
  expect(fused.map((row) => row.id)).toEqual(["a", "c", "b", "d"]);
});
it("counts a source once per ranking, keeps kinds distinct and prefers a word snippet on a duplicate", () => {
  const a = hit("a");
  const card = { ...a, kind: "card" as const };
  expect(fuseRrf([a, card], [{ ...a, snippet: "other" }, a])).toEqual([a, card]);
});
it("reranks only the first 30 and otherwise keeps deterministic RRF order", async () => {
  const hits = Array.from({ length: 50 }, (_, i) => hit(String(i)));
  expect(await rerankHits(null, "query", hits)).toEqual(hits);
  const reordered = await rerankHits(
    {
      async rank(query, texts) {
        expect(query).toBe("query");
        expect(texts).toHaveLength(30);
        return texts.map((_, index) => ({ index, score: index }));
      },
    },
    "query",
    hits,
  );
  expect(reordered).toEqual([...hits.slice(0, 30).reverse(), ...hits.slice(30)]);
});

it("discards the whole rerank order when a result is revoked or edited during the request", () => {
  const original = [hit("a"), hit("b"), hit("c")];
  const ranked = [...original].reverse();
  const order = { original, ranked };
  expect(applyOrder(original, order)).toEqual(ranked);
  expect(applyOrder(original.slice(1), order)).toEqual(original.slice(1));
  const newer = original.map((h) => (h.id === "c" ? { ...h, sourceVersion: 2 } : h));
  expect(applyOrder(newer, order)).toEqual(newer);
});
