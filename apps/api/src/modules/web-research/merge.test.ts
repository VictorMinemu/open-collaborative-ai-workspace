import { expect, it } from "vitest";
import { mergeResults } from "./merge";

const hit = (url: string, publishedAt?: string) => ({
  url,
  provider: "wikipedia" as const,
  title: "A",
  snippet: "B",
  publishedAt,
});
it("deduplicates across providers and skips copycat hosts, invalid URLs and non-matching paths", () => {
  const rows = mergeResults(
    [
      "https://www.a.test/doc?utm_source=b",
      "http://a.test/doc/",
      "https://a.test/2",
      "file:///x",
      "https://fr.wikizero.com/y",
      "https://lightrun.com/answers/x",
      "https://lightrun.com/real",
    ].map((url) => hit(url)),
  );
  expect(rows.map((v) => v.host)).toEqual(["a.test", "a.test", "lightrun.com"]);
});
it("allows three results per host and ten in total", () => {
  const list = Array.from({ length: 80 }, (_, i) => hit(`https://s${i % 6}.test/item/${i}`));
  const rows = mergeResults(list);
  expect(rows).toHaveLength(10);
  expect(mergeResults(list.filter((_, i) => i % 6 === 0))).toHaveLength(3);
});
it("filters by domain boundary and inclusive date", () => {
  const result = mergeResults(
    [
      hit("https://badgood.test"),
      hit("https://good.test", "2022-01-20T00:00:00.000Z"),
      hit("https://docs.good.test", "2023-01-20T01:00:00.000Z"),
    ],
    { site: "good.test", since: "2023-01-20" },
  );
  expect(result.map((h) => h.host)).toEqual(["docs.good.test"]);
});
