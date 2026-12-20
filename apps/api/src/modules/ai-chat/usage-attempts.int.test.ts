import { randomUUID } from "node:crypto";
import type { Tx } from "@ocw/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import {
  cancelAttempt,
  dispatchAttempt,
  doubtAttempt,
  prepareAttempt,
  settleAttempt,
} from "./usage-attempts";

let s: SandboxStack;
beforeAll(async () => {
  s = await startSandboxStack();
});
afterAll(async () => {
  await s?.stop();
});
const as = <T>(fn: (tx: Tx) => Promise<T>, userId = s.samId, organizationId = s.orgA) =>
  s.stack.built.core.db.withTenant({ organizationId, userId }, fn);
const model = { backend: "org_key", provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;
const start = () => ({
  producer: "digest" as const,
  executionKey: randomUUID(),
  ordinal: 1,
  grantId: randomUUID(),
  model,
  at: new Date("2026-05-31T23:59:59Z"),
});
const evidence = {
  coverage: "measured" as const,
  inputTokens: 120,
  outputTokens: 12,
  cachedInputTokens: 20,
  reasoningTokens: 3,
};
it("serializes grants and duplicate settlements, binds payer and price to the admission day, and protects the compatibility key", async () => {
  const input = start();
  const results = await Promise.all([
    as((tx) => prepareAttempt(tx, input)),
    as((tx) => prepareAttempt(tx, input)),
  ]);
  const chosen = results.find((r) => r.created)!;
  expect(results.filter((r) => r.created)).toHaveLength(1);
  expect(new Set(results.map((r) => r.id)).size).toBe(1);
  await expect(
    as((tx) => prepareAttempt(tx, { ...input, model: { ...model, modelId: "x" } })),
  ).rejects.toThrow();
  await expect(as((tx) => prepareAttempt(tx, input), s.victorId)).rejects.toThrow();
  const calls = await Promise.all([
    as((tx) => dispatchAttempt(tx, chosen)),
    as((tx) => dispatchAttempt(tx, chosen)),
  ]);
  expect(calls.filter(Boolean)).toHaveLength(1);
  await expect(
    as((tx) => settleAttempt(tx, { ...chosen, grantId: randomUUID() }, evidence)),
  ).rejects.toThrow();
  await expect(as((tx) => settleAttempt(tx, chosen, evidence), s.victorId)).rejects.toThrow();
  await expect(as((tx) => settleAttempt(tx, chosen, evidence), s.eveId, s.orgB)).rejects.toThrow();
  const rows = await Promise.all([
    as((tx) => settleAttempt(tx, chosen, evidence)),
    as((tx) => settleAttempt(tx, chosen, evidence)),
  ]);
  expect(rows[0]?.id).toBe(rows[1]?.id);
  expect(rows[0]).toMatchObject({
    kind: "digest",
    requesterUserId: s.samId,
    subjectId: input.executionKey,
    costMicrosUsd: 324,
    estimated: false,
  });
  expect(rows[0]?.priceRef).toContain("anthropic/claude-sonnet-5-5");
  await expect(as((tx) => settleAttempt(tx, chosen, { ...evidence, outputTokens: 500 }))).rejects.toThrow();
  const follow = await as((tx) => prepareAttempt(tx, { ...input, ordinal: 2 }));
  await as((tx) => dispatchAttempt(tx, follow));
  const later = await as((tx) => settleAttempt(tx, follow, { ...evidence, coverage: "partial" }));
  expect(later).toMatchObject({ kind: "invocation", subjectId: follow.id, costMicrosUsd: 324 });
  const daily = await s.su.query(
    "select input_tokens,output_tokens,cost_micros_usd,generations from app.ai_usage_daily where user_id=$1 and day='2026-05-31'",
    [s.samId],
  );
  expect(daily.rows.map((r) => Object.values(r).map(Number))).toEqual([[240, 24, 648, 0]]);
});
it("distinguishes preflight cancellation, uncertain generation, later numeric reconciliation and unknown cost", async () => {
  const input = start();
  const before = await as((tx) => prepareAttempt(tx, input));
  expect(await as((tx) => cancelAttempt(tx, before))).toBe(true);
  expect(await as((tx) => dispatchAttempt(tx, before))).toBe(false);
  await expect(as((tx) => settleAttempt(tx, before, evidence))).rejects.toThrow();
  const retry = await as((tx) =>
    prepareAttempt(tx, { ...input, ordinal: 2, model: { ...model, modelId: "unpriced" } }),
  );
  await as((tx) => dispatchAttempt(tx, retry));
  expect(await as((tx) => cancelAttempt(tx, retry))).toBe(false);
  await as((tx) => doubtAttempt(tx, retry));
  expect(await as((tx) => dispatchAttempt(tx, retry))).toBe(false);
  const settled = await as((tx) => settleAttempt(tx, retry, evidence));
  expect(settled).toMatchObject({
    kind: "digest",
    subjectId: input.executionKey,
    costMicrosUsd: null,
    priceRef: null,
  });
});
it("refuses strings and unbounded or invented measurements, uses no generation or conversation for a private attempt", async () => {
  const input = { ...start(), producer: "private" as const, requestKey: randomUUID() };
  const claim = await as((tx) => prepareAttempt(tx, input));
  await as((tx) => dispatchAttempt(tx, claim));
  for (const extra of [
    { prompt: "no" },
    { modelId: "changed" },
    { inputTokens: -1 },
    { cachedInputTokens: 121 },
    { inputTokens: Number.MAX_SAFE_INTEGER },
  ]) {
    await expect(as((tx) => settleAttempt(tx, claim, { ...evidence, ...extra }))).rejects.toThrow();
  }
  const row = await as((tx) => settleAttempt(tx, claim, { coverage: "unavailable" }));
  expect(row).toMatchObject({
    kind: "invocation",
    subjectId: claim.id,
    conversationId: null,
    generationId: null,
    messageId: null,
    priceRef: null,
    costMicrosUsd: null,
  });
});
