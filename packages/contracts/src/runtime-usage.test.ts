import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { RuntimeUsageCapability, RuntimeUsageReceipt } from "./runtime-usage";

it("requires a grant identity, supported coverage and bounded numeric provider counts", () => {
  const r = {
    version: 1,
    id: randomUUID(),
    sessionId: randomUUID(),
    promptId: randomUUID(),
    grantId: randomUUID(),
    ordinal: 1,
    runtime: "codex",
    model: "model-1",
    result: "completed",
    evidence: { coverage: "partial", inputTokens: 100, outputTokens: 50 },
  };
  expect(RuntimeUsageReceipt.parse(r)).toEqual(r);
  for (const x of [
    { version: 0 },
    { id: "x" },
    { ordinal: 0 },
    { payer: randomUUID() },
    { model: "/home/a" },
    { prompt: "leak" },
    { evidence: { coverage: "aggregate", inputTokens: 0.5, outputTokens: 0 } },
    { evidence: { ...r.evidence, price: 4 } },
    { evidence: { ...r.evidence, inputTokens: Infinity } },
    { evidence: { ...r.evidence, outputTokens: -1 } },
  ])
    expect(RuntimeUsageReceipt.safeParse({ ...r, ...x }).success).toBe(false);
  expect(
    RuntimeUsageCapability.parse({ version: 1, codex: "partial", "claude-code": "aggregate" }).codex,
  ).toBe("partial");
  expect(RuntimeUsageCapability.safeParse({ version: 2, codex: "exact" }).success).toBe(false);
});
