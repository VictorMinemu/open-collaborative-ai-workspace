import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { startFakeModel } from "../../testing-ai";
import { resolvePulseBound } from "./pulse-bound";

it("offers no paid, unrecognized, production or unpinned substitute and exercises one capped local call", async () => {
  const fake = await startFakeModel();
  try {
    const base = fake.baseUrl.replace("127.0.0.1", "fake-model");
    const env = {
      NODE_ENV: "test",
      OCW_MODEL_PROVIDER: "mock",
      OCW_AI_MOCK_BASE_URL: `${base}/v1`,
      OCW_EGRESS_TEST_HOSTS: new Map([["fake-model", "127.0.0.1"]]),
    } as const;
    const model = { provider: "mock", modelId: "mock-1" } as const;
    const now = new Date();
    expect(resolvePulseBound(env, { provider: "openai", modelId: "gpt-5-mini" }, now)).toBeNull();
    expect(resolvePulseBound(env, { ...model, modelId: "missing" }, now)).toBeNull();
    expect(resolvePulseBound({ ...env, NODE_ENV: "production" }, model, now)).toBeNull();
    expect(resolvePulseBound({ ...env, OCW_EGRESS_TEST_HOSTS: new Map() }, model, now)).toBeNull();
    const offer = resolvePulseBound(env, model, now);
    if (!offer) throw new Error("Missing test bound");
    const id = randomUUID();
    const stats = async () =>
      (await (await fetch(`${fake.baseUrl}/__fake/background`)).json()) as { generations: number };
    await expect(offer.invoke(id, "X".repeat(1025), now)).rejects.toThrow();
    expect((await stats()).generations).toEqual(0);
    expect(await offer.receipt(id)).toBeNull();
    const usage = await offer.invoke(id, "check", now);
    expect(await offer.receipt(id)).toEqual(usage);
    expect(usage).toEqual({ uncached: 5, cached: 0, output: 1, reasoning: 0 });
    await expect(offer.invoke(id, "check", now)).rejects.toThrow();
    expect((await stats()).generations).toEqual(1);
  } finally {
    await fake.stop();
  }
});
