import { expect, it } from "vitest";
import { createTurnUsage, toAgentTurnUsage } from "./usage-hook.js";

const attempt = {
  provider: "fake",
  model: "model-1",
  usage: { input: 20, output: 15, cacheRead: 10, reasoningTokens: 8 },
};
it("counts cache reads in input, preserves the most productive model, drains once", () => {
  const usage = createTurnUsage();
  usage.record(undefined, attempt);
  usage.record("e", attempt);
  usage.record("e", { ...attempt, model: "fallback", usage: { input: 40, output: 4 } });
  expect(usage.take("e")).toEqual({
    provider: "fake",
    modelId: "model-1",
    inputTokens: 70,
    outputTokens: 19,
    cachedInputTokens: 10,
    reasoningTokens: 8,
  });
  expect(usage.take("e")).toBeUndefined();
});
it("ignores malformed output and clamps totals", () => {
  expect(toAgentTurnUsage({})).toBeUndefined();
  expect(toAgentTurnUsage({ ...attempt, provider: "unexpected" })).toBeUndefined();
  expect(toAgentTurnUsage({ ...attempt, model: "untrusted text" })).toBeUndefined();
  expect(toAgentTurnUsage({ ...attempt, model: "vendor/model-1.0:free" })).toBeDefined();
  expect(toAgentTurnUsage({ ...attempt, usage: { input: 3e9, output: -4 } })).toMatchObject({
    inputTokens: 2e9,
    outputTokens: 0,
  });
  const usage = createTurnUsage();
  usage.record("e", attempt);
  usage.record("e", { ...attempt, model: "second", usage: { ...attempt.usage, input: 2e9 } });
  expect(usage.take("e")).toMatchObject({ inputTokens: 2e9, modelId: "second" });
});
it("only reports aggregate coverage for non-blocking hooks, isolates a nested run and drains once", () => {
  const usage = createTurnUsage();
  const outer = { runId: "first", sessionId: "S", ...attempt, prompt: "never persisted" };
  const inner = { ...outer, runId: "second", usage: { input: 9, output: 3 } };
  usage.started("a", outer);
  usage.started("b", inner);
  usage.finished("a", inner);
  usage.finished("b", inner);
  usage.finished("a", outer);
  usage.finished("a", outer);
  const a = usage.take("a"),
    b = usage.take("b");
  expect(a).toMatchObject({ capability: "aggregate", inputTokens: 30, outputTokens: 15 });
  expect(b).toMatchObject({ capability: "aggregate", inputTokens: 9, outputTokens: 3 });
  expect(JSON.stringify([a, b])).not.toContain("never persisted");
  usage.started("c", outer);
  expect(usage.take("c")).toBeUndefined();
  usage.finished("c", outer);
  expect(usage.take("c")).toBeUndefined();
});
it("keeps independent observations apart even if a runtime reuses the run id", () => {
  const usage = createTurnUsage();
  const event = { runId: "r", sessionId: "S", ...attempt };
  for (let i = 0; i < 2; i++) {
    usage.started("a", event);
    usage.finished("a", event);
  }
  expect(usage.take("a")).toMatchObject({ capability: "aggregate", inputTokens: 60, outputTokens: 30 });
});
