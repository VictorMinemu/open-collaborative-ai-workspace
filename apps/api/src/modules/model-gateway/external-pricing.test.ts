import { expect, it } from "vitest";
import { loadEnv } from "../../config/env";
import { costOf, quoteExternalGeneration } from "./external-pricing";
import { resolvePulseBound } from "./pulse-bound";

const model = { backend: "mock" as const, provider: "mock" as const, modelId: "mock-1" };
const tariff = {
  revision: 1,
  model,
  providerRevision: "fixture-1",
  from: "2026-01-01T00:00:00Z",
  until: "2027-02-01T00:00:00Z",
  maxInput: 4000,
  maxOutput: 512,
  maxReasoning: 0,
  overhead: 2,
  inputPerMillion: 5000,
  outputPerMillion: 15000,
  reasoningPerMillion: 0,
  conversionNumerator: 3,
  conversionDenominator: 2,
  selfHosted: false,
};
const env = (rows: unknown[]) =>
  loadEnv({
    DATABASE_URL: "postgres://app:x@db.internal:6543/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@db.internal:6543/ocw",
    REDIS_URL: "redis://cache.internal:6380",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
    NODE_ENV: "test",
    OCW_MODEL_PROVIDER: "mock",
    OCW_MESSAGING_TARIFFS: JSON.stringify(rows),
  });
it("never borrows a Pulse quote for an external reply on the same model or vice versa", () => {
  const now = new Date("2026-03-01");
  const enabled = {
    ...env([]),
    OCW_AI_MOCK_BASE_URL: "http://fake-model:4291/v1",
    OCW_EGRESS_TEST_HOSTS: new Map([["fake-model", "127.0.0.1"]]),
  };
  const pulse = resolvePulseBound(enabled, model, now);
  expect(pulse?.maximum.output).toBe(1);
  expect(quoteExternalGeneration(enabled, model, now)).toBeNull();

  const priced = { ...enabled, OCW_MESSAGING_TARIFFS: env([tariff]).OCW_MESSAGING_TARIFFS };
  expect(quoteExternalGeneration(priced, model, now)).toMatchObject({
    tariff: { revision: 1, providerRevision: "fixture-1" },
    maximum: 45,
  });
  expect(quoteExternalGeneration(priced, model, new Date(tariff.until))).toBeNull();
  expect(resolvePulseBound(priced, model, now)?.priceRevision).toEqual(pulse?.priceRevision);
  expect(resolvePulseBound({ ...priced, OCW_EGRESS_TEST_HOSTS: new Map() }, model, now)).toBeNull();
});

it("prices overhead and maxima with exact rational conversion rounded up", () => {
  const quote = quoteExternalGeneration(env([tariff]), model, new Date("2026-03-01"));
  expect(quote?.maximum).toBe(45);
  expect(costOf(tariff, { input: 1, output: 1, reasoning: 0 })).toBe(4);
  expect(quoteExternalGeneration(env([tariff]), model, new Date("2027-04-01"))).toBeNull();
  expect(quoteExternalGeneration(env([]), model)).toBeNull();
});
it("rejects unknown prices, overlap, unsafe bounds, optimistic zeros and subscriptions", () => {
  for (const rows of [
    [tariff, tariff],
    [tariff, { ...tariff, revision: 2 }],
    [{ ...tariff, unknown: true }],
    [{ ...tariff, maxInput: 1e25 }],
    [{ ...tariff, maxOutput: -1 }],
    [{ ...tariff, model: { ...model, backend: "chatgpt_plan" } }],
    [{ ...tariff, overhead: 0, inputPerMillion: 0, outputPerMillion: 0 }],
  ]) {
    expect(() => env(rows)).toThrow();
  }
  const free = { ...tariff, selfHosted: true, overhead: 0, inputPerMillion: 0, outputPerMillion: 0 };
  expect(quoteExternalGeneration(env([free]), model, new Date("2026-03-01"))?.maximum).toBe(0);
});

it("does not offer a priced reasoning dimension that the public transport cannot verify", () => {
  const pricedReasoning = { ...tariff, maxReasoning: 128, reasoningPerMillion: 200 };
  expect(quoteExternalGeneration(env([pricedReasoning]), model, new Date("2026-03-01"))).toBeNull();
});
