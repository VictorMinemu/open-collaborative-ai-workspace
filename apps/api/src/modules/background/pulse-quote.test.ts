import { MODEL_PRICES } from "@ocw/contracts";
import { expect, it } from "vitest";
import { resolvePulseBound } from "../model-gateway";
import { pricedMicros, quotePulse } from "./pulse-quote";

const now = new Date("2026-08-01T12:00:00Z");
const model = { provider: "mock", modelId: "mock-1" } as const;
const fixture = {
  NODE_ENV: "test",
  OCW_MODEL_PROVIDER: "mock",
  OCW_AI_MOCK_BASE_URL: "http://fake-model:18999/v1",
  OCW_EGRESS_TEST_HOSTS: new Map([["fake-model", "127.0.0.1"]]),
} as const;
it("bounds all chargeable dimensions separately in integer millionths and refuses unsafe counters", () => {
  const usage = { uncached: 1, cached: 1, output: 2, reasoning: 3 };
  const rate = MODEL_PRICES["openai/gpt-5-mini"];
  if (!rate) throw new Error("Missing fixture price");
  expect(pricedMicros(rate, usage)).toBe(12);
  expect(pricedMicros(rate, { ...usage, reasoning: -1 })).toBeNull();
  expect(pricedMicros(rate, { ...usage, output: Number.MAX_SAFE_INTEGER })).toBeNull();
  expect(pricedMicros(rate, { ...usage, cached: 0.5 })).toBeNull();
  expect(pricedMicros({ ...rate, outputPerMTokUsd: Infinity }, usage)).toBeNull();
});
it("refuses expired, zero, changed and uncertain scopes even with a priced model", () => {
  expect(quotePulse(null, 10000, now)).toEqual({ ok: false, reason: "unknown_cost" });
  const bound = resolvePulseBound(fixture, model, now);
  if (!bound) throw new Error("Unbounded test generation");
  const offer = quotePulse(bound, 10000, now);
  if (!offer.ok) throw new Error("Missing test quote");
  expect(offer.maximumMicros).toBeGreaterThan(0);
  expect(quotePulse(bound, 0, now)).toEqual({ ok: false, reason: "limit" });
  expect(quotePulse(bound, offer.maximumMicros - 1, now)).toEqual({ ok: false, reason: "limit" });
  expect(quotePulse(bound, 10000, now, "old")).toEqual({ ok: false, reason: "unknown_cost" });
  expect(quotePulse(bound, 10000, new Date(now.getTime() + 60001))).toEqual({
    ok: false,
    reason: "unknown_cost",
  });
  expect(quotePulse({ ...bound, retries: 1 }, 10000, now)).toEqual({ ok: false, reason: "unknown_cost" });
  expect(quotePulse({ ...bound, auxiliaryCalls: 1 }, 10000, now)).toEqual({
    ok: false,
    reason: "unknown_cost",
  });
});
