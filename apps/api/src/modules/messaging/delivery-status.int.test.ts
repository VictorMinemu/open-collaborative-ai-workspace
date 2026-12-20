import { expect, it } from "vitest";
import { recordDelivery } from "./delivery-status";
import { deliverOutbox, type Transport } from "./dispatch";
import { messagingTest, queueHuman, seedLink } from "./testing";

const get = messagingTest();
it("holds uncertain submissions and accepts late delivery evidence only for the original link and message", async () => {
  const s = get(),
    l = await seedLink(s),
    other = await seedLink(s),
    data = await queueHuman(s, l);
  let calls = 0,
    id = "";
  const peer: Transport = {
    prepare: async () => ({
      submit: async (permit) => {
        calls++;
        id = permit.providerId;
        throw new Error("Lost ACK");
      },
    }),
  };
  for (let i = 0; i < 2; i++) await deliverOutbox(s.core, data, peer);
  expect(calls).toBe(1);
  const state = async () =>
    (await s.su.query("select state from app.messaging_outbox where id=$1", [data.outboxId])).rows[0].state;
  expect(await state()).toBe("unknown");
  await recordDelivery(s.core, other, "111111@s.whatsapp.net", id);
  await recordDelivery(s.core, l, "222222@s.whatsapp.net", id);
  expect(await state()).toBe("unknown");
  for (let i = 0; i < 2; i++) await recordDelivery(s.core, l, "111111@s.whatsapp.net", id);
  expect(await state()).toBe("delivered");
  expect(calls).toBe(1);
});
it("records the delay of an explicit refusal and rechecks authorization before any retry", async () => {
  const s = get(),
    l = await seedLink(s, "telegram"),
    data = await queueHuman(s, l, {
      peer: "123455",
      text: "Ticket",
      at: Date.now(),
      source: "live",
      id: "32",
    });
  let count = 0;
  const peer: Transport = {
    prepare: async () => ({
      submit: async () => {
        count++;
        return { kind: "throttled", retryAfter: 11 };
      },
    }),
  };
  await deliverOutbox(s.core, data, peer);
  await deliverOutbox(s.core, data, peer);
  expect(count).toBe(1);
  expect(
    (
      await s.su.query(
        "select state,attempts,retry_at>now() as delayed from app.messaging_outbox where id=$1",
        [data.outboxId],
      )
    ).rows,
  ).toEqual([{ state: "queued", attempts: 1, delayed: true }]);
});
