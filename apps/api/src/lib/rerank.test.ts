import { afterEach, beforeEach, expect, it } from "vitest";
import { startTestInference } from "../testing-search-tei";
import { createRerankClient, rerankTexts } from "./rerank";

let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeEach(async () => {
  tei = await startTestInference();
});
afterEach(() => tei.close());
const client = () => createRerankClient({ OCW_RERANKER_URL: tei.url });

it("rerankTexts posts { query, texts } and returns the indices in score order", async () => {
  const texts = ["a", "b", "c"];
  expect(await rerankTexts(client(), "x", texts)).toEqual([2, 1, 0]);
  expect(tei.requests).toEqual([{ path: "/tei/rerank", body: { query: "x", texts } }]);
});
it("a null client keeps the input order", async () => {
  expect(await rerankTexts(createRerankClient({ OCW_RERANKER_URL: null }), "x", ["a", "b"])).toEqual([0, 1]);
  expect(tei.requests).toHaveLength(0);
});
it("keeps every result when an inference request rejects", async () => {
  const unavailable = {
    rank: async () => {
      throw new Error("unavailable");
    },
  };
  expect(await rerankTexts(unavailable, "x", ["a", "b"])).toEqual([0, 1]);
});
it("falls back on bad scores, non-permutations, redirects and service failures", async () => {
  for (const bad of [
    [],
    [
      { index: 1, score: 2 },
      { index: 1, score: 1 },
    ],
    [
      { index: 2, score: 1 },
      { index: 0, score: 0 },
    ],
    [
      { index: 1, score: 1 },
      { index: 0, score: null },
    ],
  ]) {
    tei.state.response = bad;
    expect(await rerankTexts(client(), "x", ["a", "b"])).toEqual([0, 1]);
  }
  tei.state.response = undefined;
  for (const status of [302, 503]) {
    tei.state.status = status;
    expect(await rerankTexts(client(), "x", ["a", "b"])).toEqual([0, 1]);
  }
  expect(tei.requests.some((r) => r.path === "/redirect")).toBe(false);
});
