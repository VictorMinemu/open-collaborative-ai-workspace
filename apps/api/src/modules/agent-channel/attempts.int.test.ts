import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok } from "../../testing-sandbox";

let s: BotChatStack;
beforeAll(async () => {
  s = await startBotChatStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});
const claim = (ordinal: number) => ({
  agentId: s.botId,
  capability: "attempt_v1",
  ordinal,
  requestKey: randomUUID(),
  modelRef: "mock/mock-1",
});
const sample = (c: ReturnType<typeof claim>, grant: Record<string, unknown>) => ({
  ordinal: c.ordinal,
  requestKey: c.requestKey,
  id: grant.id,
  grantId: grant.grantId,
  result: "completed",
  evidence: { coverage: "measured", inputTokens: 99, outputTokens: 31 },
});
const recorded = async (id: string) =>
  (
    await s.su.query(
      "select a.ordinal,a.state,u.kind,u.requester_user_id from app.usage_attempts a left join app.ai_usage_records u on a.ledger_id=u.id where a.execution_key=$1 order by a.ordinal",
      [id],
    )
  ).rows;
it("binds the cell, model, ordinal and server grant, rejects changed replays and excludes a fallback aggregate", async () => {
  const { event } = await s.open(),
    path = `/turns/${event.eventId}/usage-claims`;
  const c = claim(1),
    c2 = claim(2);
  expect((await s.otherCell(path, c)).status).toBe(404);
  expect((await s.cell(path, { ...c, agentId: s.scoutId })).status).toBe(404);
  expect((await s.cell(path, { ...c, modelRef: "openai/gpt-5" })).status).toBe(409);
  expect((await s.cell(path, c2)).status).toBe(409);
  const granted = await ok(s.cell(path, c));
  expect(await ok(s.cell(path, c))).toEqual(granted);
  expect((await s.cell(path, claim(1))).status).toBe(409);
  const a = sample(c, granted),
    b = sample(c2, await ok(s.cell(path, c2)));
  const deliver = (receipt: unknown) =>
    s.cell("/usage-receipts", { eventId: event.eventId, agentId: s.botId, receipt });
  expect((await deliver({ ...a, grantId: randomUUID() })).status).toBe(409);
  expect(
    (await s.otherCell("/usage-receipts", { eventId: event.eventId, agentId: s.botId, receipt: b })).status,
  ).toBe(404);
  await Promise.all([ok(deliver(b)), ok(deliver(b))]);
  await s.done(event, {
    usage: {
      capability: "aggregate",
      provider: "mock",
      modelId: "mock-1",
      inputTokens: 999,
      outputTokens: 44,
      cachedInputTokens: 0,
      reasoningTokens: 0,
    },
  });
  await ok(deliver(a));
  expect((await deliver({ ...a, evidence: { ...a.evidence, inputTokens: 200 } })).status).toBe(409);
  expect((await s.cell(path, claim(3))).status).toBe(409);
  expect(await recorded(event.eventId)).toEqual([
    { ordinal: 1, state: "settled", kind: "agent_turn", requester_user_id: s.samId },
    { ordinal: 2, state: "settled", kind: "invocation", requester_user_id: s.samId },
  ]);
});
it("allows reconciliation of a previously admitted attempt after Stop without running the turn again", async () => {
  const { event } = await s.open(),
    path = `/turns/${event.eventId}/usage-claims`;
  const c = claim(1),
    receipt = sample(c, await ok(s.cell(path, c)));
  await ok(s.sam.request("POST", `/api/v1/agent-turns/${event.eventId}/stop`, {}));
  expect((await s.cell(path, claim(2))).status).toBe(409);
  await s.done(event, { outcome: "stopped", usage: { capability: "attempt_v1", receipts: [receipt] } });
  expect(await recorded(event.eventId)).toMatchObject([{ ordinal: 1, state: "settled" }]);
});
