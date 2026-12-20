import { expect, it } from "vitest";
import { selectPassages } from "./select";

function pages(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    sourceId: `S${i + 1}`,
    host: `s${i}.test`,
    title: `Title ${i}`,
    text: Array.from(
      { length: 16 },
      (_, index) =>
        `## Heading ${index}\n\n${i === 5 && index === 15 ? "rare phrase" : "ordinary phrase"} ${i}.`,
    ).join("\n\n"),
  }));
}
it("selects 8 to 12 at two per domain over scoped pages and returns the omitted count", async () => {
  const selected = await selectPassages(pages(6), { question: "rare" });
  expect(selected.items).toHaveLength(12);
  expect(selected.items[0]?.sourceId).toBe("S6");
  expect(Math.max(...pages(6).map((p) => selected.items.filter((f) => f.host === p.host).length))).toBe(2);
  expect(selected.morePassages).toBe(84);
  expect((await selectPassages(pages(4), { question: "word" })).items).toHaveLength(8);
  expect((await selectPassages(pages(3), { question: "word" })).items).toHaveLength(6);
});
it("keeps one explicit URL in page order without a question and uses the last query for other reads", async () => {
  const read = await selectPassages(pages(1), { singleUrl: true, lastQuery: "Heading 13" });
  expect(read.items).toHaveLength(12);
  expect(read.items[0]?.section).toBe("Heading 0");
  expect((await selectPassages(pages(6), { lastQuery: "rare" })).items[0]?.sourceId).toBe("S6");
});
it("reranks at most 30 candidates before enforcing the same caps", async () => {
  const output = await selectPassages(pages(6), {
    question: "rare",
    rerank: async (q, items) => {
      expect(q).toBe("rare");
      expect(items).toHaveLength(30);
      return items.map((_, i) => i).reverse();
    },
  });
  expect(output.items[0]?.sourceId).not.toBe("S6");
  expect(output.items.filter((p) => p.sourceId === "S1")).toHaveLength(2);
});
