import { messagingDisclosure } from "@ocw/contracts";
import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { automated, boundedModel, incoming, withOperation } from "./testing";

const fixture = boundedModel();
it("reserves the first disclosure once, without marking it delivered, and cancels on BAJA", async () => {
  const s = fixture.get(),
    { lease } = await automated(s);
  await acceptDirectBatch(s.core, lease, [incoming("Ticket")]);
  await withOperation(s, lease.linkId, async (generate) => {
    await Promise.all([generate(), generate()]);
  });
  const { rows } = await s.su.query(
    "select m.body,t.disclosed,t.disclosure_id,o.id,o.state from app.messaging_outbox o join app.messaging_threads t on t.id=o.thread_id join app.messaging_messages m on m.id=o.message_id",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].body.startsWith(messagingDisclosure("Ticket information"))).toBe(true);
  expect(rows[0].disclosure_id).toBe(rows[0].id);
  expect(rows[0].disclosed).toBe(false);
  await acceptDirectBatch(s.core, lease, [incoming("BAJA")]);
  expect((await s.su.query("select state from app.messaging_outbox")).rows).toEqual([{ state: "cancelled" }]);
});
