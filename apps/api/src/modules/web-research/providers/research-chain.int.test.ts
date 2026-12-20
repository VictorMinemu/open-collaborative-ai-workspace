import { expect, it } from "vitest";
import { takeProviderToken } from "../limits";
import { chainFixture } from "./chain-fixture";

const f = chainFixture();
it("merges the four research feeds with stable, scoped source ids", async () => {
  const { results, providers } = await f.search("paper sobre redes de transporte");
  expect(providers.map((p) => p.provider)).toEqual(["openalex", "arxiv", "crossref", "pubmed"]);
  expect(providers.every((p) => p.outcome === "answered")).toBe(true);
  expect(new Set(results.map((r) => r.provider))).toEqual(
    new Set(["openalex", "arxiv", "crossref", "pubmed"]),
  );
  expect(results.map((r) => r.sourceId)).toEqual(results.map((_, i) => `S${i + 1}`));
});
it("uses Spanish law directly for BOE ley de costas", async () => {
  const { results, providers } = await f.search("BOE ley de costas");
  expect(providers).toMatchObject([{ provider: "boe", outcome: "answered" }]);
  expect(results[0]).toMatchObject({ provider: "boe", sourceId: "S1" });
});
it("reserves the final fifth of OpenAlex calls for misses on the other feeds", async () => {
  for (let i = 0; i < 81; i++) await takeProviderToken(f.redis, "openalex", { dailyBudget: 100 });
  const count = f.paths("openalex").length;
  const result = await f.search("research about river basins", f.other);
  expect(result.results.length).toBeGreaterThan(0);
  expect(result.providers.some((p) => p.provider === "openalex")).toBe(false);
  expect(f.paths("openalex")).toHaveLength(count);
});
it("reports every direct failure before falling back to a working engine", async () => {
  for (const id of ["openalex", "arxiv", "crossref", "pubmed"])
    await f.redis.set(`web:quota:{${id}}:pause`, "1", { EX: 60 });
  const { results, providers } = await f.search("clinical trial outcome");
  expect(
    new Set(
      providers.filter((p) => p.outcome === "over_limit" || p.outcome === "resting").map((p) => p.provider),
    ),
  ).toEqual(new Set(["arxiv", "crossref", "pubmed", "openalex"]));
  expect(results[0]?.provider).toBe("duckduckgo");
});
