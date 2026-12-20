import { expect, it } from "vitest";
import { aggregateTotals, usageCategory } from "./personal-usage";

const row = {
  calls: "1",
  otherRecords: "0",
  inputTokens: "14",
  outputTokens: "5",
  cachedInputTokens: "4",
  reasoningTokens: "3",
  costMicrosUsd: null,
  estimatedMicrosUsd: null,
  audioMs: "0",
};
it("uses lossless totals, never sums embedded token subcounts or promotes unknown costs to zero", () => {
  expect(aggregateTotals([row, row])).toEqual({
    ...row,
    calls: "2",
    inputTokens: "28",
    outputTokens: "10",
    cachedInputTokens: "8",
    reasoningTokens: "6",
  });
  expect(
    aggregateTotals([
      row,
      { ...row, costMicrosUsd: "9007199254740993" },
      { ...row, costMicrosUsd: "1", estimatedMicrosUsd: "2" },
    ]),
  ).toMatchObject({ costMicrosUsd: "9007199254740994", estimatedMicrosUsd: "2" });
});
it("preserves pricing provenance even if model pricing is changed later", () => {
  expect(usageCategory("org_key", null)).toBe("unknown");
  expect(usageCategory("org_key", "0")).toBe("metered");
  expect(usageCategory("mock", "0")).toBe("synthetic");
  expect(usageCategory("pool_chatgpt", null)).toBe("subscription");
  expect(usageCategory("self_hosted", null)).toBe("self_hosted");
});
