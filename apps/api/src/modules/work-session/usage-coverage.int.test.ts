import { afterAll, beforeAll, expect, it } from "vitest";
import { startUsageWorkspace } from "../../testing-usage";

let w: Awaited<ReturnType<typeof startUsageWorkspace>>;
beforeAll(async () => {
  w = await startUsageWorkspace(false);
}, 180_000);
afterAll(async () => {
  await w?.stop();
});
it("preserves legacy aggregates once, without accepting a price from the controller", async () => {
  const s = await w.open(),
    p = await s.prompt();
  expect(p.grant).toBeUndefined();
  const { rows } = await w.su.query(
    "select execution_grant->>'model' as model from app.work_prompts where id=$1",
    [p.id],
  );
  expect(rows[0].model).not.toBe("sonnet");
  await s.changeNextModel(p.id);
  for (let i = 0; i < 2; i++)
    w.device.event(s.id, {
      type: "prompt.completed",
      promptId: p.id,
      usage: { inputTokens: 38, cacheReadInputTokens: 10, outputTokens: 11 },
      costUsd: 5000,
    });
  await expect.poll(s.rows, { timeout: 5000 }).toHaveLength(1);
  expect(await s.rows()).toMatchObject([
    {
      coverage: "aggregate",
      kind: "work_zone",
      input_tokens: 48,
      model_id: rows[0].model,
      cost_micros_usd: null,
    },
  ]);
});
it("an empty completion is a coverage gap, never a free measured call", async () => {
  const s = await w.open(),
    p = await s.prompt();
  w.device.event(s.id, {
    type: "prompt.completed",
    promptId: p.id,
    usage: { inputTokens: 0, outputTokens: 0 },
  });
  await expect
    .poll(s.rows, { timeout: 5000 })
    .toMatchObject([{ coverage: "unavailable", cost_micros_usd: null }]);
});
