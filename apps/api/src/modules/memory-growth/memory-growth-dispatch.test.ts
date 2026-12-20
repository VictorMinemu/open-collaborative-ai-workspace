import { expect, it } from "vitest";
import { dailyAdmission } from "./claims";
import { measureGrowthReply } from "./recovery";
import { reviewAnswer } from "./review-request";

it("keeps the combined cap below the separate per-purpose limits", () => {
  expect(dailyAdmission(["private", "style", "shared", "completion"], "evaluation", 5)).toBe("deferred");
  expect(dailyAdmission(["private", "style", "completion"], "evaluation", 5)).toBeNull();
  expect(dailyAdmission(["private", "baseline", "candidate"], "evaluation", 5)).toBe("deferred");
  expect(dailyAdmission(["private", "style", "shared"], "completion", 3)).toBe("quota");
  expect(dailyAdmission(["style"], "style", 5)).toBe("deferred");
  expect(dailyAdmission([], "evaluation", 1)).toBe("quota");
});
it("keeps only numbers when preparing an interrupted reply for recovery", () => {
  expect(measureGrowthReply({ text: "abcd", promptText: "abcdefgh", usage: null })).toEqual({
    inputTokens: 2,
    outputTokens: 1,
    estimated: true,
  });
  const usage = { inputTokens: 32, outputTokens: 12, cachedInputTokens: 7, reasoningTokens: 3 };
  expect(measureGrowthReply({ text: "outside", promptText: "outside", usage })).toEqual({
    ...usage,
    estimated: false,
  });
});
it("rejects malformed, unsupported and wrong-source responses even for a consented purpose", () => {
  const input = {
    purpose: "memory_review" as const,
    stage: "style" as const,
    sources: [{ id: "s1", scopeId: null, text: "Next steps first." }],
  };
  const valid = { howToTalkToYou: "Keep a short tone.", sources: ["s1"] };
  expect(reviewAnswer(input, JSON.stringify(valid))).toEqual(valid);
  for (const text of [
    "{",
    "{}",
    JSON.stringify({ ...valid, sources: ["s2"] }),
    JSON.stringify({ ...valid, operations: [] }),
  ])
    expect(reviewAnswer(input, text)).toBeNull();
});
