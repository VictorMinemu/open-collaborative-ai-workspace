import type { UsageGroup } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { UsageBreakdown } from "./usage-breakdown";

const total = {
  calls: "1",
  otherRecords: "0",
  inputTokens: "102",
  cachedInputTokens: "23",
  outputTokens: "7",
  reasoningTokens: "3",
  costMicrosUsd: null,
  estimatedMicrosUsd: null,
  audioMs: "0",
};
const row: UsageGroup = {
  activity: "private",
  backend: "org_key",
  model: "gpt-5",
  provider: "openai",
  priceRef: null,
  coverage: "measured",
  category: "unknown",
  total,
};
it("shows meaningful names for estimates, missing prices, missing calls, self-hosted duration and subscriptions", () => {
  const rows: UsageGroup[] = [
    row,
    { ...row, coverage: "partial", backend: "runtime", activity: "work_zone" },
    { ...row, coverage: "aggregate", category: "subscription", backend: "pool_claude", activity: "agents" },
    { ...row, coverage: "in_doubt", activity: "meetings" },
    {
      ...row,
      activity: "dictation",
      category: "self_hosted",
      backend: "self_hosted",
      total: { ...total, calls: "0", audioMs: "7001" },
    },
  ];
  const view = renderToStaticMarkup(<UsageBreakdown groups={rows} />);
  for (const text of [
    "Price unavailable",
    "Included in subscription",
    "Aggregate",
    "Work Zone",
    "Self-hosted",
    "7.001 s",
    "Unresolved",
    "Partial",
    "Cached",
    "Reasoning",
  ])
    expect(view).toContain(text);
  expect(view).not.toContain("$0.00");
  expect(view).toContain("<table");
});
it("retains exact micros and does not round down a small or very large amount", () => {
  const view = renderToStaticMarkup(
    <UsageBreakdown
      groups={[
        {
          ...row,
          category: "metered",
          priceRef: "fixture-price",
          total: { ...total, costMicrosUsd: "9007199254740993", estimatedMicrosUsd: "1" },
        },
      ]}
    />,
  );
  expect(view.replaceAll(",", "")).toContain("9007199254.740993");
  expect(view).toContain("0.000001");
  expect(view).toContain("fixture-price");
});
