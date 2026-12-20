import { expect, it } from "vitest";
import { PersonalUsageQuery, UsageTotal } from "./personal-usage";

it("checks an inclusive start and exclusive end in UTC, never accepts caller-selected principals or opaque ids", () => {
  const valid = {
    from: "2026-02-01",
    until: "2026-03-01",
    activity: "private",
    provider: "openai",
    backend: "org_key",
    model: "model-1",
  };
  expect(PersonalUsageQuery.parse(valid)).toEqual(valid);
  for (const q of [
    { from: "2026-02-29" },
    { until: valid.from },
    { until: "2026-05-03" },
    { from: "2026-02-01T00:00:00Z" },
    { userId: "a" },
    { payer: "x" },
    { model: "/Users/private" },
    { activity: "password" },
    { sessionId: "x" },
  ])
    expect(PersonalUsageQuery.safeParse({ ...valid, ...q }).success).toBe(false);
});
it("numbers survive JSON well beyond Number.MAX_SAFE_INTEGER", () => {
  const total = {
    calls: "19007199254740993",
    otherRecords: "0",
    inputTokens: "4",
    outputTokens: "2",
    cachedInputTokens: "2",
    reasoningTokens: "1",
    costMicrosUsd: null,
    estimatedMicrosUsd: "2",
    audioMs: "0",
  };
  expect(UsageTotal.parse(total)).toEqual(total);
  for (const x of [
    { calls: 1 },
    { audioMs: "-1" },
    { inputTokens: "1.0" },
    { costMicrosUsd: "1e4" },
    { prompt: "leak" },
  ])
    expect(UsageTotal.safeParse({ ...total, ...x }).success).toBe(false);
});
