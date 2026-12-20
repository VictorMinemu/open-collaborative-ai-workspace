import { afterAll, beforeAll, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { dispatchQueueHead } from "./bot-queue";
import { sweepBotQueues } from "./bot-queue-sweep";

let s: BotChatStack;
beforeAll(async () => {
  s = await startBotChatStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});
it("recovers a lost turn, expires stale rows and does not race a second worker", async () => {
  const { id, event } = await s.open();
  const a = await s.post(id, "expired"),
    b = await s.post(id, "next");
  await s.su.query("update app.bot_chat_queue set created_at=now()-interval '25 hours' where message_id=$1", [
    a.id,
  ]);
  await s.su.query("update app.agent_turns set created_at=now()-interval '31 minutes' where event_id=$1", [
    event.eventId,
  ]);
  // The privileged finder supplies ids only. Even a wrong key must not dispatch someone else's queue.
  await dispatchQueueHead(s.core, { organizationId: s.orgB, conversationId: id, agentId: s.botId });
  await dispatchQueueHead(s.core, { organizationId: s.orgA, conversationId: id, agentId: s.scoutId });
  expect(await s.mentions(b.id)).toHaveLength(0);
  expect((await s.queue(id)).items.map((item) => item.state)).toEqual(["queued", "queued"]);
  await Promise.all([sweepBotQueues(s.core), sweepBotQueues(s.core)]);
  expect(await s.mentions(a.id)).toHaveLength(0);
  expect((await s.mention(b.id)).threadHistory.map((m) => m.text)).toEqual(["first question"]);
  expect((await s.queue(id)).items.find((i) => i.messageId === a.id)?.state).toBe("expired");
});
it("rechecks the bot and declines a waiting turn when it is disabled", async () => {
  const { id, dm } = await s.newBot("Sleepy");
  const first = await s.post(dm, "hello");
  const waiting = await s.post(dm, "late");
  await s.su.query("update app.agents set status='disabled' where id=$1", [id]);
  await s.done(await s.mention(first.id));
  expect(await s.mentions(waiting.id)).toHaveLength(0);
  expect(
    (await s.su.query("select state from app.bot_chat_queue where message_id=$1", [waiting.id])).rows[0]
      .state,
  ).toBe("removed");
});
it("restores a timed-out steer to the front without a duplicate", async () => {
  const { id, event } = await s.open();
  await s.post(id, "A");
  const b = await s.post(id, "B");
  await s.su.query(
    "update app.bot_chat_queue set state='steering',steer_requested_at=now()-interval '121 seconds', into_event_id=$2,steer_event_id=gen_random_uuid() where message_id=$1",
    [b.id, event.eventId],
  );
  await sweepBotQueues(s.core);
  expect((await s.queue(id)).items[0]).toMatchObject({ messageId: b.id, state: "queued", position: 1 });
  await s.done(event);
  await s.mention(b.id);
});
