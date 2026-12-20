import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { settleGeneration } from "./settlement";
import { automated, incoming, messagingTest, reservation } from "./testing";

const get = messagingTest();
it("keeps the maximum on a lost response, then reconciles observed usage under the original tariff once", async () => {
  const s = get(),
    { lease } = await automated(s);
  await acceptDirectBatch(s.core, lease, [incoming("Ticket")]);
  const g = await reservation(s, lease.linkId);
  await s.su.query("update app.messaging_generations set attempted_at=now(),state='attempted' where id=$1", [
    g.id,
  ]);
  await acceptDirectBatch(s.core, lease, [incoming("PERSONA")]);
  const ledger = async () =>
    (
      await s.su.query("select held,spent from app.messaging_days where link_id=$1 and thread_id is null", [
        lease.linkId,
      ])
    ).rows;
  expect(await ledger()).toEqual([{ held: g.maximum, spent: "0" }]);
  await settleGeneration(s.core, lease, g.id, null);
  expect(await ledger()).toEqual([{ held: g.maximum, spent: "0" }]);
  const usage = { input: 50, output: 20, reasoning: 0 };
  await Promise.all([1, 2].map(() => settleGeneration(s.core, lease, g.id, usage)));
  expect(await ledger()).toEqual([{ held: "0", spent: "4" }]);
  expect((await s.su.query("select * from app.messaging_usage")).rowCount).toBe(1);
  expect((await reservation(s, lease.linkId)).stopped_at).not.toBeNull();
});
