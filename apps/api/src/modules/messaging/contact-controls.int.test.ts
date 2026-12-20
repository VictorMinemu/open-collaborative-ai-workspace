import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { incoming, messagingTest, seedLink } from "./testing";

const get = messagingTest();
it("processes every offline refusal before work, requires later explicit opt-in AND new input, and preserves PERSONA", async () => {
  const s = get(),
    lease = await seedLink(s);
  const send = (...items: ReturnType<typeof incoming>[]) => acceptDirectBatch(s.core, lease, items);
  const state = async () =>
    (
      await s.su.query(
        "select suppressed,person,fresh,waiting,revision from app.messaging_threads where link_id=$1",
        [lease.linkId],
      )
    ).rows[0];
  const t = Date.now() - 60000;
  const stop = incoming("  ＢＡＪＡ ", t, { source: "offline" });
  await send(incoming("Ticket", t - 1), incoming("ALTA", t - 3), stop);
  expect(await state()).toMatchObject({ suppressed: true, fresh: false });
  const before = await state();
  await send(stop);
  expect(await state()).toEqual(before);
  for (const text of ["ALTA", "Hi", "ALTA please"]) {
    await send(incoming(text, t, { id: randomUUID() }));
    expect((await state()).suppressed).toBe(true);
  }
  await send(incoming("Persona", t + 1), incoming("alta", t + 2, { source: "recovered" }));
  expect(await state()).toMatchObject({ suppressed: true, person: true, waiting: true });
  await send(incoming("ALTA", t + 3));
  expect(await state()).toMatchObject({ suppressed: false, fresh: false, person: true });
  await send(incoming("Ticket", t - 1));
  expect((await state()).fresh).toBe(false);
  await send(incoming("Ticket", t + 4));
  expect(await state()).toMatchObject({ fresh: true, person: true, waiting: true });
  expect((await s.su.query("select id from app.messaging_generations")).rowCount).toBe(0);
  expect((await s.su.query("select id from app.messaging_outbox")).rowCount).toBe(0);
});
it("keeps a delayed refusal ahead of opt-ins older than the last verified contact action", async () => {
  const s = get();
  const lease = await seedLink(s);
  const t = Date.now() - 60000;
  const send = (text: string, at: number, source: "live" | "offline" = "live") =>
    acceptDirectBatch(s.core, lease, [incoming(text, at, { source })]);
  const state = async () =>
    (await s.su.query("select suppressed, fresh from app.messaging_threads where link_id=$1", [lease.linkId]))
      .rows[0];
  await send("BAJA", t);
  await send("ALTA", t + 10);
  await send("Ticket", t + 20);
  await send("BAJA", t + 2, "offline");
  for (const stale of [t + 5, t + 10, t + 17, t + 20]) {
    await send("ALTA", stale);
    expect(await state()).toEqual({ suppressed: true, fresh: false });
  }
  await send("ALTA", t + 21);
  expect(await state()).toEqual({ suppressed: false, fresh: false });
  await send("Ticket", t + 22);
  expect(await state()).toEqual({ suppressed: false, fresh: true });
});
it("prevents a stale writer from rolling back verified control times", async () => {
  const s = get();
  const lease = await seedLink(s);
  const t = Date.now() - 60000;
  for (const item of [
    incoming("BAJA", t),
    incoming("ALTA", t + 10),
    incoming("Ticket", t + 20),
    incoming("BAJA", t + 1, { source: "offline" }),
  ])
    await acceptDirectBatch(s.core, lease, [item]);
  for (const patch of [
    "suppressed=false, resume_after=stopped_at+interval '1 millisecond'",
    "suppressed=false, resume_after=last_inbound_at",
    "resume_after=null",
    "stopped_at=stopped_at-interval '1 day'",
    "last_inbound_at=null",
  ]) {
    await expect(
      s.su.query(`update app.messaging_threads set ${patch} where link_id=$1`, [lease.linkId]),
    ).rejects.toThrow(/invalid conversation transition/);
  }
});
it("retains refusal without retaining any content when no retention policy is active", async () => {
  const s = get();
  const lease = await seedLink(s);
  await s.su.query(
    "update app.messaging_links set enabled=false,retention_by=null,retention_at=null,retention_days=null,retention_revision=null where id=$1",
    [lease.linkId],
  );
  await acceptDirectBatch(s.core, lease, [incoming("Ticket"), incoming("BAJA")]);
  expect(
    (await s.su.query("select id from app.messaging_messages where link_id=$1", [lease.linkId])).rowCount,
  ).toBe(0);
  expect(
    (await s.su.query("select suppressed from app.messaging_threads where link_id=$1", [lease.linkId])).rows,
  ).toEqual([{ suppressed: true }]);
});
