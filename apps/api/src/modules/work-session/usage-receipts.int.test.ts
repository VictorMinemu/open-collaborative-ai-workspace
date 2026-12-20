import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startUsageWorkspace } from "../../testing-usage";

let w: Awaited<ReturnType<typeof startUsageWorkspace>>;
beforeAll(async () => {
  w = await startUsageWorkspace(false, true);
}, 180_000);
afterAll(async () => {
  await w?.stop();
});
it("accepts the negotiated precision on the correct device and re-acknowledges exact replays without charging again", async () => {
  const s = await w.open(),
    p = await s.prompt();
  expect(p.grant).toBeDefined();
  const id = p.grant!.id;
  const receipt = {
    version: 1,
    id,
    sessionId: s.id,
    promptId: p.id,
    grantId: p.grant!.id,
    runtime: "claude-code",
    model: p.grant!.model,
    result: "completed",
    ordinal: 1,
    evidence: { coverage: "aggregate", inputTokens: 71, outputTokens: 20 },
  };
  const deliver = async (fields: Record<string, unknown>) => {
    const body = { ...receipt, ...fields };
    w.device.send({ type: "usage.receipt", receipt: body });
    const a = await w.device.next((f) => f.type === "usage.ack" && f.id === body.id);
    return a.accepted;
  };
  for (const x of [
    { grantId: randomUUID() },
    { sessionId: randomUUID() },
    { ordinal: 2 },
    { runtime: "codex" },
    { evidence: { ...receipt.evidence, coverage: "measured" } },
    { model: "other-model" },
  ])
    expect(await deliver(x)).toBe(false);
  expect(await s.rows()).toHaveLength(0);
  await s.changeNextModel(p.id);
  expect(p.grant!.model).not.toBe("sonnet");
  expect(await deliver({ model: "sonnet" })).toBe(false);
  expect(await s.rows()).toHaveLength(0);
  expect(await deliver({})).toBe(true);
  expect(await deliver({})).toBe(true);
  expect(await deliver({ evidence: { ...receipt.evidence, inputTokens: 98 } })).toBe(false);
  w.device.event(s.id, {
    type: "prompt.completed",
    promptId: p.id,
    usage: { inputTokens: 100, outputTokens: 40 },
  });
  await expect
    .poll(
      async () =>
        (await w.su.query("select status from app.work_prompts where id=$1", [p.id])).rows[0].status,
    )
    .toBe("completed");
  const changes = await w.su.query(
    "select payload,actor_user_id from app.stream_events where stream_id=$1 and type='work_session.usage_changed'",
    [`ws:${s.id}`],
  );
  expect(changes.rows).toEqual([{ payload: { sessionId: s.id }, actor_user_id: null }]);
  expect(await s.rows()).toMatchObject([
    {
      state: "settled",
      coverage: "aggregate",
      requester_user_id: w.userId,
      model_id: p.grant!.model,
      input_tokens: 71,
      cost_micros_usd: null,
    },
  ]);
});
