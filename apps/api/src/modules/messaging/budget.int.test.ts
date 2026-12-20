import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { automated, incoming, messagingTest, publicScope } from "./testing";

const get = messagingTest();
it("reserves the last affordable unit under competing inputs and releases only non-attempts on stop", async () => {
  const s = get(),
    { lease, profile } = await automated(s, {
      ...publicScope,
      contactLimit: 1,
      accountLimit: 1,
      contactMicroEur: 76,
      accountMicroEur: 76,
    });
  const items = ["111111", "222222"].map((peer) =>
    incoming("Ticket", Date.now(), { peer: peer + "@s.whatsapp.net" }),
  );
  await Promise.all([...items, ...items].map((i) => acceptDirectBatch(s.core, lease, [i])));
  const stats = async () =>
    (
      await s.su.query(
        "select held,admitted,spent from app.messaging_days where link_id=$1 and thread_id is null",
        [lease.linkId],
      )
    ).rows;
  expect(await stats()).toEqual([{ held: "76", admitted: 1, spent: "0" }]);
  expect((await s.su.query("select * from app.messaging_generations")).rowCount).toBe(1);
  const turns = async () =>
    (await s.su.query("select turns from app.agent_usage_daily where agent_id=$1", [profile.agentId])).rows;
  expect(await turns()).toEqual([{ turns: 1 }]);
  await acceptDirectBatch(
    s.core,
    lease,
    items.map((i) => incoming("BAJA", Date.now(), { ...i, text: "BAJA", id: i.id + "b", source: "offline" })),
  );
  expect(await stats()).toEqual([{ held: "0", admitted: 0, spent: "0" }]);
  expect(await turns()).toEqual([{ turns: 0 }]);
});
it("intersects the bot's ordinary UTC counter and refuses off-purpose input before reserving", async () => {
  const s = get(),
    { lease, profile } = await automated(s);
  await s.su.query(
    "insert into app.agent_usage_daily(organization_id,agent_id,day,turns) values($1,$2,(now() at time zone 'UTC')::date,10000000)",
    [s.org, profile.agentId],
  );
  await acceptDirectBatch(s.core, lease, [
    incoming("Ticket"),
    incoming("Where is the nearest coffee shop?", Date.now(), { peer: "222222@s.whatsapp.net" }),
  ]);
  expect(
    (await s.su.query("select id from app.messaging_generations where link_id=$1", [lease.linkId])).rowCount,
  ).toBe(0);
  expect(
    (
      await s.su.query("select reason from app.messaging_threads where link_id=$1 order by reason", [
        lease.linkId,
      ])
    ).rows,
  ).toEqual([{ reason: "budget" }, { reason: "purpose" }]);
});
