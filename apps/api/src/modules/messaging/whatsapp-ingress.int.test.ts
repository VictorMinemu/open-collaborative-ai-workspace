import { expect, it } from "vitest";
import { upsert } from "../../../../messaging-whatsapp/src/testing";
import { eventually } from "./testing-telegram";
import { whatsappFixture } from "./testing-whatsapp";

const f = whatsappFixture();
it("persists an offline non-first BAJA before opening, rejects implicit ALTA and deduplicates replays", async () => {
  const a = await f.setup(),
    s = f.get();
  await a.open("10004", false);
  const ev = a.peer().lib.ev;
  const older = { ...upsert("Ticket", "BAJA"), type: "append" };
  ev.emit("messages.upsert", older);
  ev.emit("messages.upsert", older);
  ev.emit("messages.upsert", { ...upsert("ALTA"), requestId: "recovery" });
  ev.emit("connection.update", { receivedPendingNotifications: true });
  await eventually(async () => (await a.status())?.status === "connected");
  const state = async () =>
    (await s.su.query("select suppressed,fresh from app.messaging_threads where link_id=$1", [a.linkId]))
      .rows[0];
  expect(await state()).toEqual({ suppressed: true, fresh: false });
  expect(
    (await s.su.query("select id from app.messaging_receipts where link_id=$1", [a.linkId])).rowCount,
  ).toBe(3);
  const send = (text: string, seconds: number) => {
    const batch = upsert(text);
    for (const m of batch.messages) m.messageTimestamp += seconds;
    ev.emit("messages.upsert", batch);
  };
  send("ALTA", 2);
  await eventually(async () => (await state()).suppressed === false);
  expect((await state()).fresh).toBe(false);
  send("Ticket", 4);
  await eventually(async () => (await state()).fresh === true);
});
it("keeps a refusal binding across every frame from one large provider update", async () => {
  const a = await f.setup(),
    s = f.get();
  await a.open("10005");
  const ev = a.peer().lib.ev;
  const batch = upsert("BAJA", ...Array<string>(31).fill("Ticket"), "ALTA", "Ticket");
  const now = Math.floor(Date.now() / 1000) - 30;
  for (const [i, m] of batch.messages.entries()) m.messageTimestamp = now + (i < 32 ? 0 : i - 31);
  ev.emit("messages.upsert", batch);
  const state = async () =>
    (
      await s.su.query(
        `select suppressed, fresh, (select count(*)::int from app.messaging_receipts where link_id=$1) as received
     from app.messaging_threads where link_id=$1`,
        [a.linkId],
      )
    ).rows[0];
  await eventually(async () => (await state())?.received === 34);
  expect(await state()).toEqual({ suppressed: true, fresh: false, received: 34 });
  for (const [i, text] of ["ALTA", "Ticket"].entries()) {
    const later = upsert(text);
    for (const m of later.messages) m.messageTimestamp = now + 3 + i;
    ev.emit("messages.upsert", later);
    await eventually(async () => (await state()).received === 35 + i);
    expect(await state()).toMatchObject({ suppressed: false, fresh: i === 1 });
  }
});
it("applies an authenticated late alias to a waiting reply without requiring another inbound message", async () => {
  const a = await f.setup(),
    s = f.get();
  await a.open();
  const { lib, lease } = a.peer();
  const { queueHuman } = await import("./testing");
  const pending = await queueHuman(s, lease);
  let sends = 0;
  lib.peer.sendMessage = async () => {
    sends++;
    throw new Error();
  };
  const batch = upsert("BAJA");
  const stop = batch.messages[0];
  if (!stop) throw new Error();
  const lid = "90001@lid",
    pn = "111111@s.whatsapp.net";
  lib.ev.emit("messages.upsert", {
    type: "append",
    messages: [{ ...stop, key: { id: stop.key.id, fromMe: false, remoteJid: lid } }],
  });
  const counts = async () =>
    (
      await s.su.query(
        "select count(*)::int n,count(*) filter(where suppressed)::int suppressed,count(*) filter(where disputed)::int disputed,count(address_id)::int addresses from app.messaging_threads where link_id=$1",
        [a.linkId],
      )
    ).rows[0];
  await eventually(async () => (await counts()).suppressed === 1);
  lib.ev.emit("lid-mapping.update", { lid, pn });
  lib.ev.emit("lid-mapping.update", { lid, pn });
  await eventually(async () => (await counts()).suppressed === 2);
  expect(await counts()).toEqual({ n: 2, suppressed: 2, disputed: 2, addresses: 0 });
  await s.core.jobs.drain("messaging.deliver");
  expect(sends).toBe(0);
  expect(
    (await s.su.query("select state from app.messaging_outbox where id=$1", [pending.outboxId])).rows[0]
      .state,
  ).toBe("cancelled");
});
