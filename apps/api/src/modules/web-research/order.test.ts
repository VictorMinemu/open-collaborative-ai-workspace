import type { WebProviderId } from "@ocw/contracts";
import { expect, it } from "vitest";
import { defaultOrder, learnedOrder, type ProviderTotals } from "./order";

const stats = (provider: WebProviderId, patch: Partial<ProviderTotals> = {}): ProviderTotals => ({
  provider,
  engine: "",
  calls: 10,
  answered: 8,
  blocked: 0,
  empty: 2,
  errors: 0,
  timeouts: 0,
  readHits: 0,
  citedHits: 0,
  ...patch,
});
it("keeps all six question kinds in their intended layer order", () => {
  const order = defaultOrder("duckduckgo");
  expect(order.quick_fact.map((s) => s.providers)).toEqual([["wikipedia"], ["duckduckgo"], ["searxng"]]);
  expect(order.general.map((s) => s.providers)).toEqual([["duckduckgo"], ["searxng"], ["wikipedia"]]);
  expect(order.news.map((s) => s.providers)).toEqual([["searxng"], ["duckduckgo"]]);
  expect(order.code[0]).toEqual({
    parallel: true,
    providers: ["github", "stackexchange", "npm", "hackernews"],
  });
  expect(order.research[0]?.providers).toEqual(["openalex", "arxiv", "crossref", "pubmed"]);
  expect(order.legal_es[0]?.providers).toEqual(["boe"]);
});
it("moves a failing provider only at ten calls and strictly above half while preserving layer boundaries", () => {
  const order = learnedOrder("searxng", [
    stats("searxng", { blocked: 4, errors: 2 }),
    stats("github", { blocked: 5 }),
    stats("arxiv", { calls: 9, blocked: 8 }),
  ]);
  expect(order.general.map((s) => s.providers)).toEqual([["duckduckgo"], ["searxng"], ["wikipedia"]]);
  expect(order.code[0]?.providers[0]).toBe("github");
  expect(order.research[0]?.providers[1]).toBe("arxiv");
});
it("uses read and citation rates and the latest Spanish evaluation without moving a source between layers", () => {
  const order = learnedOrder(
    "duckduckgo",
    [stats("crossref", { readHits: 3, citedHits: 2 }), stats("openalex", { blocked: 6 })],
    { pubmed: { questions: 10, good: 9 } },
  );
  expect(order.research[0]?.providers).toEqual(["crossref", "pubmed", "arxiv", "openalex"]);
  expect(order.research[1]?.providers).toEqual(["duckduckgo"]);
});
