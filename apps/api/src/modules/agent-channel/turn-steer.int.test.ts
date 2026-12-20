import { randomUUID } from "node:crypto";
import { AgentTurnSteerEvent, BOT_STEER_REFUSAL_TEXT } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok, type Res } from "../../testing-sandbox";
import { createCellPresence } from "./presence";

let s: BotChatStack;
beforeAll(async () => {
  s = await startBotChatStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});
async function connected() {
  const conn = await createCellPresence(s.core).connect(s.orgA);
  await conn.subscribed({ steer: 1 });
  return conn;
}
async function steer(id: string, messageId: string) {
  await ok(s.act(id, messageId, "steer"), 202);
  const { rows } = await s.su.query(
    "select payload from app.stream_events where stream_id=$1 and type='agent.turn_steer.v1' and payload->>'messageId'=$2",
    [`cell:${s.orgA}`, messageId],
  );
  expect(rows).toHaveLength(1);
  return AgentTurnSteerEvent.parse(rows[0].payload);
}
function report(ev: AgentTurnSteerEvent, outcome: "steered" | "declined") {
  return s.cell(`/turns/${ev.eventId}/steers/${ev.steerEventId}`, { outcome });
}
it("only fresh, subscribed, capable connections in this organization allow steering", async () => {
  const { id } = await s.open();
  const msg = await s.post(id, "extra");
  const legacy = await createCellPresence(s.core).connect(s.orgA);
  const other = await createCellPresence(s.core).connect(s.orgB);
  await other.subscribed({ steer: 1 });
  await legacy.subscribed(undefined);
  expect((await s.queue(id)).steerable).toBe(false);
  expect((await s.act(id, msg.id, "steer")).body).toEqual({
    code: "steer_unsupported",
    sentence: BOT_STEER_REFUSAL_TEXT.steer_unsupported,
  });
  await legacy.disconnect();
  const conn = await connected();
  expect((await s.queue(id)).steerable).toBe(true);
  await conn.touch();
  await conn.disconnect();
  await other.disconnect();
  expect((await s.queue(id)).steerable).toBe(false);
});
it("matches both ids, commits only a confirmed join, audits ids only and charges no second turn", async () => {
  const conn = await connected();
  const { id, event } = await s.open();
  const msg = await s.post(id, "one more constraint");
  const ev = await steer(id, msg.id);
  expect(ev).toMatchObject({
    eventId: event.eventId,
    agentId: s.botId,
    author: { id: s.samId },
    body: msg.body,
  });
  expect((await s.queue(id)).items[0]?.state).toBe("steering");
  const foreign = await s.otherCell(`/turns/${ev.eventId}/steers/${ev.steerEventId}`, { outcome: "steered" });
  expect(foreign).toEqual({ status: 204, body: null });
  expect((await s.queue(id)).items[0]?.state).toBe("steering");
  await report({ ...ev, eventId: randomUUID() }, "steered");
  await report({ ...ev, steerEventId: randomUUID() }, "steered");
  expect((await s.queue(id)).items[0]?.state).toBe("steering");
  await ok(report(ev, "steered"), 204);
  await ok(report(ev, "declined"), 204);
  expect((await s.queue(id)).items[0]).toMatchObject({ state: "steered", intoEventId: event.eventId });
  expect((await s.act(id, msg.id, "steer")).body?.code).toBe("not_queued");
  await s.done(event);
  expect(await s.mentions(msg.id)).toEqual([]);
  const later = await s.post(id, "another turn");
  expect((await s.mention(later.id)).threadHistory.map((m) => m.text)).toContain(msg.body);
  const rows = await s.su.query(
    "select metadata from app.audit_events where action='agent.turn.steer' and metadata->>'messageId'=$1",
    [msg.id],
  );
  const metadata = { messageId: msg.id, conversationId: id, intoEventId: event.eventId };
  expect(rows.rows).toHaveLength(2);
  const { rows: actors } = await s.su.query(
    "select actor_kind,actor_id,client_kind,session_id from app.audit_events where action='agent.turn.steer' and metadata->>'messageId'=$1 and metadata ? 'outcome'",
    [msg.id],
  );
  expect(actors).toEqual([
    {
      actor_kind: "agent",
      actor_id: s.botId,
      client_kind: "agent",
      session_id: expect.stringMatching(/^cell:/u),
    },
  ]);
  expect(rows.rows).toEqual(
    expect.arrayContaining([{ metadata }, { metadata: { ...metadata, outcome: "steered" } }]),
  );
  await conn.disconnect();
});
it.each(["decline", "stop", "late"] as const)("preserves a %s as the next normal turn", async (mode) => {
  const conn = await connected();
  const { id, event } = await s.open();
  await s.post(id, "A");
  const msg = await s.post(id, "B");
  const ev = await steer(id, msg.id);
  if (mode === "stop")
    await ok(s.sam.request("POST", `/api/v1/agent-turns/${event.eventId}/stop`, {}) as Promise<Res>);
  if (mode === "late") await s.done(event);
  if (mode !== "decline") {
    // A missing cell report must not block the queue until the two-minute lease expires.
    expect(await s.mentions(msg.id)).toHaveLength(1);
    expect((await s.queue(id)).items.find((item) => item.messageId === msg.id)?.state).toBe("dispatched");
  }
  await ok(report(ev, mode === "decline" ? "declined" : "steered"), 204);
  if (mode === "decline") {
    const { rows } = await s.su.query(
      "select metadata->>'outcome' as outcome from app.audit_events where action='agent.turn.steer' and metadata->>'messageId'=$1 and metadata ? 'outcome'",
      [msg.id],
    );
    expect(rows).toEqual([{ outcome: "declined" }]);
    await s.done(event);
  }
  await s.mention(msg.id);
  await conn.disconnect();
});
it("a missing report cannot hold the next message when the running turn fails", async () => {
  const conn = await connected();
  try {
    const { id, event } = await s.open();
    const earlier = await s.post(id, "earlier");
    const msg = await s.post(id, "run me next");
    const ev = await steer(id, msg.id);
    await s.done(event, { outcome: "failed" });
    const next = await s.mention(msg.id);
    expect(await s.mentions(earlier.id)).toEqual([]);
    await ok(report(ev, "steered"), 204);
    await s.done(next);
    await s.mention(earlier.id);
    expect(await s.mentions(msg.id)).toHaveLength(1);
  } finally {
    await conn.disconnect();
  }
});
it("limits accepted and outstanding steers to five, moves the sixth to the head and refuses context", async () => {
  const conn = await connected();
  const { id } = await s.open();
  const file = await s.post(id, "wait for context");
  await s.su.query("update app.bot_chat_queue set has_context=true where message_id=$1", [file.id]);
  expect((await s.act(id, file.id, "steer")).body?.code).toBe("has_context");
  for (let index = 0; index < 5; index++) {
    const m = await s.post(id, `extra ${index}`);
    await ok(report(await steer(id, m.id), "steered"), 204);
  }
  const sixth = await s.post(id, "sixth");
  expect((await s.act(id, sixth.id, "steer")).body?.code).toBe("steer_limit");
  expect((await s.queue(id)).items.find((i) => i.messageId === sixth.id)?.position).toBe(1);
  await conn.disconnect();
});
