import { expect, it } from "vitest";
import { lockLease } from "./leases";
import { commitTelegramUpdates, pollPolicy } from "./telegram-poll";
import { messagingTest, seedLink } from "./testing";

const get = messagingTest();
const peer = 4503599627370494;
export const message = (id: number, text = "Ticket") => ({
  message_id: id,
  from: { is_bot: false, id: peer },
  chat: { type: "private", id: peer },
  date: Math.floor(Date.now() / 1000),
  text,
});
it("commits ignored and private updates as one prefix, deduplicates and never acknowledges a stale writer", async () => {
  const s = get(),
    l = await seedLink(s, "telegram");
  const updates = [
    { update_id: 1, edited_message: message(1) },
    { update_id: 2, message: { ...message(2), chat: { id: peer, type: "group" } } },
    { update_id: 3, message: { ...message(3), from: { is_bot: true, id: peer } } },
    { update_id: 4, message: { ...message(4), from: { is_bot: false, id: 11 } } },
    { update_id: 5, message: message(5) },
    { update_id: 6, message: { ...message(6), photo: [{}] } },
    { update_id: 7, channel_post: message(7) },
  ];
  const cursor = () => s.core.db.withTenant(l, async (tx) => pollPolicy(await lockLease(tx, l)).offset);
  await commitTelegramUpdates(s.core, l, updates);
  await commitTelegramUpdates(s.core, l, updates);
  expect(await cursor()).toBe(8);
  expect((await s.su.query("select id from app.messaging_messages")).rowCount).toBe(1);
  expect((await s.su.query("select * from app.messaging_receipts")).rowCount).toBe(8);
  await expect(
    commitTelegramUpdates(s.core, { ...l, epoch: 2 }, [{ update_id: 8, message: message(8) }]),
  ).rejects.toThrow();
  expect(await cursor()).toBe(8);
  await expect(
    commitTelegramUpdates(s.core, l, [{ update_id: 8, message: message(8) }, { update_id: -1 }]),
  ).rejects.toThrow();
  expect(await cursor()).toBe(8);
});
