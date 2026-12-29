import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import type { Res } from "../../testing-sandbox";
import { sweepLostTurns, TURN_SILENT_MS } from "./turn-lost";

/** ADR-0156: a turn whose cell went silent ends in a clear state, and one press asks the same message again, once. */
let s: BotChatStack;
beforeAll(async () => {
  s = await startBotChatStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});

type Mention = Awaited<ReturnType<BotChatStack["mention"]>>;
const typing = (event: Mention, on = true) =>
  s.cell("/typing", {
    agentId: event.agent.id,
    conversationId: event.conversation.id,
    threadRootMessageId: event.thread.rootMessageId,
    eventId: event.eventId,
    typing: on,
  });
const age = (event: Mention, minutes: number) =>
  s.su.query("update app.agent_turns set created_at=now()-make_interval(mins=>$2) where event_id=$1", [
    event.eventId,
    minutes,
  ]);
/** A minute sweep `ms` from now, in an API that has been listening for an hour. */
const sweep = (ms = 0) => {
  const now = Date.now() + ms;
  return sweepLostTurns(s.core, { since: now - 3_600_000, now });
};
const retry = (eventId: string, who = s.sam) =>
  who.request("POST", `/api/v1/agent-turns/${eventId}/retry`, {}) as Promise<Res>;
const working = async (id: string) =>
  (
    await s.su.query(
      "select count(*)::int n from app.agent_turns where conversation_id=$1 and done_at is null and stopped_at is null and lost_at is null",
      [id],
    )
  ).rows[0].n as number;

it("a turn that stops giving signs of life is lost, the chat stops working on it and one retry asks it again", async () => {
  const { id, event } = await s.open("Plan my week");
  await typing(event);
  await age(event, 5);
  // Heard of a moment ago: still running, however long it takes.
  expect(await sweep()).toBe(0);
  // An API that has just come back has not listened long enough to judge a silence.
  expect(
    await sweepLostTurns(s.core, { since: Date.now() - 1_000, now: Date.now() + TURN_SILENT_MS / 2 }),
  ).toBe(0);
  expect((await s.queue(id)).running).toBe(true);

  expect(await sweep(TURN_SILENT_MS + 1_000)).toBe(1);
  expect(await s.queue(id)).toMatchObject({
    running: false,
    runningEventId: null,
    lostTurn: { eventId: event.eventId, messageId: event.message.id },
  });
  expect(await working(id)).toBe(0);

  // Asking again ends the lost turn exactly as Stop does, so nothing it left open can act later.
  const revoked = vi.spyOn(s.core, "stopPrivateSignIns");
  const both = await Promise.all([retry(event.eventId), retry(event.eventId)]);
  expect(revoked.mock.calls.map(([, eventId]) => eventId)).toEqual([event.eventId]);
  revoked.mockRestore();
  expect(both.map((r) => r.status)).toEqual([200, 200]);
  const asked = await s.mentions(event.message.id);
  expect(asked).toHaveLength(2);
  const again = asked.find((e) => e.eventId !== event.eventId)!;
  expect(again.message.text).toBe(event.message.text);
  const view = await s.queue(id);
  expect(view).toMatchObject({ running: true, runningEventId: again.eventId });
  expect(view.lostTurn).toBeUndefined();
  // The lost run can no longer answer the same message a second time.
  const late = await s.cell("/messages", {
    agentId: event.agent.id,
    conversationId: id,
    threadRootMessageId: event.thread.rootMessageId,
    text: "Late",
    eventId: event.eventId,
    inReplyToMessageId: event.message.id,
    idempotencyKey: `late-${randomUUID()}`,
  });
  expect(late.status).toBeGreaterThanOrEqual(400);
  await s.reply(again, "Here it is");
  await s.done(again);
  expect((await s.queue(id)).running).toBe(false);
  const audit = await s.su.query(
    "select count(*)::int n from app.audit_events where action='agent.turn.retry' and resource_id=$1",
    [event.eventId],
  );
  expect(audit.rows[0].n).toBe(1);
});

it("a cell that comes back takes its turn back, and a late done settles it", async () => {
  const { id, event } = await s.open("Take your time");
  await typing(event);
  await age(event, 5);
  await sweep(TURN_SILENT_MS + 1_000);
  expect((await s.queue(id)).lostTurn?.eventId).toBe(event.eventId);
  await typing(event);
  const back = await s.queue(id);
  expect(back).toMatchObject({ running: true, runningEventId: event.eventId });
  expect(back.lostTurn).toBeUndefined();
  await sweep(TURN_SILENT_MS + 1_000);
  await s.done(event);
  const over = await s.queue(id);
  expect(over.running).toBe(false);
  expect(over.lostTurn).toBeUndefined();
  // Nothing to ask again: the press changes nothing.
  expect((await retry(event.eventId)).status).toBe(200);
  expect(await s.mentions(event.message.id)).toHaveLength(1);
});

it("a turn no cell picked up waits for it, and is lost only when it stopped counting as running", async () => {
  const { id, event } = await s.open("Anyone there?");
  await age(event, 10);
  expect(await sweep(TURN_SILENT_MS)).toBe(0);
  expect((await s.queue(id)).running).toBe(true);
  await age(event, 31);
  expect(await sweep()).toBe(1);
  expect((await s.queue(id)).lostTurn?.eventId).toBe(event.eventId);
  // An old turn whose done was never recorded but that did answer is over, not lost.
  const answered = await s.open("Quick one");
  await s.reply(answered.event, "Done");
  await s.su.query("update app.agent_turns set created_at=now()-interval '31 minutes' where event_id=$1", [
    answered.event.eventId,
  ]);
  expect(await sweep()).toBe(0);
  expect((await s.queue(answered.id)).lostTurn).toBeUndefined();
});

it("a lost turn lets the waiting messages go on, and moving on ends the offer", async () => {
  const { id, event } = await s.open("First");
  const second = await s.post(id, "Second");
  await typing(event);
  await age(event, 5);
  await sweep(TURN_SILENT_MS + 1_000);
  const next = await s.mention(second.id);
  // The first is still owed, but never at the same time as the second.
  expect((await s.queue(id)).lostTurn?.eventId).toBe(event.eventId);
  expect((await retry(event.eventId)).status).toBe(409);
  await s.done(next);
  await s.post(id, "Forget the first one");
  expect((await s.queue(id)).lostTurn).toBeUndefined();
});

it("only the person of the chat can ask again, in their organization", async () => {
  const { event } = await s.open("Private");
  await typing(event);
  await age(event, 5);
  await sweep(TURN_SILENT_MS + 1_000);
  expect((await retry(event.eventId, s.victor)).status).toBe(404);
  expect((await retry(randomUUID())).status).toBe(404);
  expect(await s.mentions(event.message.id)).toHaveLength(1);
});
