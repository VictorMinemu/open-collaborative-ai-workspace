import { expect, it } from "vitest";
import { startPrivateWorld } from "../../testing-private-chat";

it("offers only live declarations matching the configured endpoint, never falls back or exposes its address", async () => {
  const w = await startPrivateWorld();
  try {
    const eligible = await w.options();
    expect(eligible).toMatchObject({
      available: true,
      processor: w.review.processor,
      retention: w.review.retention,
      model: "mock-1",
    });
    expect(JSON.stringify(eligible)).not.toContain(w.review.endpoint);
    const env = w.stack.built.core.env;
    for (const updates of [
      { endpoint: "http://127.0.0.1:6911/v1" },
      { modelId: "other" },
      { validUntil: new Date(Date.now() - 1).toISOString() },
    ]) {
      env.OCW_INCOGNITO_REVIEWS = [{ ...w.review, ...updates }];
      expect(await w.options()).toEqual({ available: false });
      expect((await w.control("open", { reviewId: eligible.reviewId })).status).toBe(409);
    }
    env.OCW_INCOGNITO_REVIEWS = [];
    expect(await w.options()).toEqual({ available: false });
    expect(w.fake.requests().length).toBe(0);
  } finally {
    await w.stop();
  }
}, 180_000);
