import { randomUUID } from "node:crypto";
import { estimateCostMicros } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok, type Res } from "../../testing-sandbox";

let s: BotChatStack;
const usage = {
  provider: "openai",
  modelId: "gpt-5",
  inputTokens: 500,
  outputTokens: 120,
  cachedInputTokens: 150,
  reasoningTokens: 25,
};
const recorded = async (id: string) =>
  (await s.su.query("select * from app.ai_usage_records where subject_id=$1 and kind='agent_turn'", [id]))
    .rows;
beforeAll(async () => {
  s = await startBotChatStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});
it("charges the API-selected model exactly once even when the cell reports a different model", async () => {
  const { id, event } = await s.open();
  await s.su.query(
    "update app.agent_turns set model_ref='openai/gpt-5',model_choice='fixed' where event_id=$1",
    [event.eventId],
  );
  const foreign = await s.otherCell(`/turns/${event.eventId}/done`, {
    agentId: s.botId,
    outcome: "replied",
    usage,
  });
  expect(foreign.status).toBe(404);
  const wrongAgent = await s.cell(`/turns/${event.eventId}/done`, {
    agentId: s.scoutId,
    outcome: "replied",
    usage,
  });
  expect(wrongAgent.status).toBe(404);
  expect(await recorded(event.eventId)).toEqual([]);
  const altered = { ...usage, provider: "mock", modelId: "mock-1" };
  await Promise.all([s.done(event, { usage: altered }), s.done(event, { usage: altered })]);
  const cost = estimateCostMicros("org_key", "openai", "gpt-5", usage);
  expect(await recorded(event.eventId)).toMatchObject([
    {
      organization_id: s.orgA,
      conversation_id: id,
      requester_user_id: s.samId,
      provider: "openai",
      model_id: "gpt-5",
      input_tokens: 500,
      output_tokens: 120,
      cached_input_tokens: 150,
      reasoning_tokens: 25,
      estimated: false,
      backend: "org_key",
      cost_micros_usd: String(cost.costMicrosUsd),
      price_ref: cost.priceRef,
    },
  ]);
});
it("a stopped subscription turn records counts without a price", async () => {
  const { event } = await s.open();
  await s.su.query("update app.agent_turns set model_ref='openai-codex/gpt-5' where event_id=$1", [
    event.eventId,
  ]);
  await ok(s.sam.request("POST", `/api/v1/agent-turns/${event.eventId}/stop`, {}) as Promise<Res>);
  await s.done(event, { outcome: "stopped", usage });
  expect(await recorded(event.eventId)).toMatchObject([
    { provider: "openai-codex", backend: "pool_chatgpt", cost_micros_usd: null, price_ref: null },
  ]);
});
it("a turn without a model choice uses the bot default and ignores cell pricing hints", async () => {
  const { event } = await s.open();
  await s.done(event, { usage });
  expect(await recorded(event.eventId)).toMatchObject([
    { provider: "mock", model_id: "mock-1", backend: "mock", cost_micros_usd: "0" },
  ]);
});
it("a turn keeps its starting default across an agent edit, and legacy turns use the bot model", async () => {
  const { event } = await s.open();
  await s.su.query("update app.agents set model_provider='openai', model_id='gpt-5' where id=$1", [s.botId]);
  try {
    await s.done(event, { usage });
    expect(await recorded(event.eventId)).toMatchObject([
      { provider: "mock", model_id: "mock-1", cost_micros_usd: "0" },
    ]);
    const old = await s.open();
    await s.su.query("update app.agent_turns set model_ref=null where event_id=$1", [old.event.eventId]);
    await s.done(old.event, { usage: { ...usage, provider: "mock", modelId: "mock-1" } });
    expect(await recorded(old.event.eventId)).toMatchObject([
      { provider: "openai", model_id: "gpt-5", backend: "org_key" },
    ]);
  } finally {
    await s.su.query("update app.agents set model_provider='mock', model_id='mock-1' where id=$1", [s.botId]);
  }
});
it("completes without adding an all-zero attempt to the price sample", async () => {
  const { event } = await s.open();
  await s.done(event, {
    usage: { ...usage, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 },
  });
  expect(await recorded(event.eventId)).toEqual([]);
  const completed = await s.su.query("select done_at from app.agent_turns where event_id=$1", [
    event.eventId,
  ]);
  expect(completed.rows[0].done_at).not.toBeNull();
});
it("rejects unknown turns and excessive counters, ignores a duplicate report with new usage", async () => {
  const { event } = await s.open();
  const fake = randomUUID();
  expect((await s.cell(`/turns/${fake}/done`, { agentId: s.botId, outcome: "replied", usage })).status).toBe(
    404,
  );
  expect(
    (
      await s.cell(`/turns/${event.eventId}/done`, {
        agentId: s.botId,
        outcome: "replied",
        usage: { ...usage, inputTokens: 2 ** 31 },
      })
    ).status,
  ).toBe(400);
  await s.done(event);
  await s.done(event, { usage });
  expect(await recorded(fake)).toEqual([]);
  expect(await recorded(event.eventId)).toEqual([]);
});
