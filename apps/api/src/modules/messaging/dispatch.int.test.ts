import { expect, it } from "vitest";
import { deliverOutbox, type Transport } from "./dispatch";
import { acceptDirectBatch } from "./ingress";
import { incoming, messagingTest, queueHuman, seedLink } from "./testing";

const get = messagingTest();
it("races workers, drains controls before permitting I/O, and keeps jobs content-free", async () => {
  const s = get(),
    l = await seedLink(s),
    data = await queueHuman(s, l);
  let count = 0;
  const transport: Transport = {
    prepare: async () => ({
      submit: async () => {
        count++;
        return { kind: "submitted", providerId: "fixture-id" };
      },
    }),
  };
  const jobs = await s.su.query("select data from pgboss.job where name='messaging.deliver'");
  expect(jobs.rows).toEqual([{ data }]);
  await Promise.all([deliverOutbox(s.core, data, transport), deliverOutbox(s.core, data, transport)]);
  expect(count).toBe(1);
  const other = await seedLink(s),
    second = await queueHuman(s, other);
  await deliverOutbox(s.core, second, {
    prepare: async () => {
      await acceptDirectBatch(s.core, other, [incoming("BAJA", Date.now(), { source: "offline" })]);
      return {
        submit: async () => {
          count++;
          return { kind: "unknown" };
        },
      };
    },
  });
  expect(count).toBe(1);
  expect(
    (await s.su.query("select state from app.messaging_outbox where id=$1", [second.outboxId])).rows[0].state,
  ).toBe("cancelled");
});
it("does not submit after an access denial at the last boundary", async () => {
  const s = get(),
    l = await seedLink(s),
    data = await queueHuman(s, l);
  let sent = false;
  await deliverOutbox(s.core, data, {
    prepare: async () => {
      await s.grant(s.member.userId, ["reply"], "deny");
      return {
        submit: async () => {
          sent = true;
          return { kind: "unknown" };
        },
      };
    },
  });
  expect(sent).toBe(false);
});
