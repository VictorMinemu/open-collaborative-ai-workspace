import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { incoming, messagingTest, seedLink } from "./testing";

const get = messagingTest();
it("serializes duplicate receipts, detects conflicting payloads and binds verified PN/LID aliases", async () => {
  const s = get(),
    lease = await seedLink(s);
  const item = incoming("Ticket");
  const accept = (item: ReturnType<typeof incoming>) => acceptDirectBatch(s.core, lease, [item]);
  await Promise.all([accept(item), accept(item)]);
  expect((await s.su.query("select id from app.messaging_messages")).rowCount).toBe(1);
  await expect(
    acceptDirectBatch(s.core, { ...lease, organizationId: randomUUID() }, [item]),
  ).rejects.toThrow();
  await accept({ ...item, text: "changed" });
  await accept(incoming("BAJA", Date.now(), { peer: "101010@lid", alias: item.peer }));
  await accept(incoming("Ticket"));
  expect((await s.su.query("select suppressed,disputed from app.messaging_threads")).rows).toEqual([
    { suppressed: true, disputed: true },
  ]);
  expect((await s.su.query("select id from app.messaging_generations")).rowCount).toBe(0);
  const publicRows = await s.su.query("select * from app.messaging_aliases");
  expect(publicRows.rowCount).toBe(2);
  expect(JSON.stringify(publicRows.rows).includes(item.peer)).toBe(false);
});
