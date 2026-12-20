import { expect, it } from "vitest";
import { incoming, queueHuman } from "./testing";
import { eventually } from "./testing-telegram";
import { whatsappFixture } from "./testing-whatsapp";

const f = whatsappFixture();
it("blocks an already queued reply while the offline refusal is still waiting for decryption", async () => {
  const a = await f.setup(),
    s = f.get();
  await a.open("10007");
  const { lib, lease } = a.peer();
  const data = await queueHuman(s, lease);
  const state = async () =>
    (await s.su.query("select state from app.messaging_outbox where id=$1", [data.outboxId])).rows[0].state;
  const stop = incoming("BAJA");
  lib.ws.emit("CB:message", { attrs: { from: stop.peer, id: stop.id, offline: "1" } });
  await s.core.jobs.drain("messaging.deliver");
  expect(await state()).toBe("queued");
  expect(lib.calls.includes("send")).toBe(false);
  lib.ev.emit("messages.upsert", {
    type: "append",
    messages: [
      {
        key: { id: stop.id, remoteJid: stop.peer, fromMe: false },
        message: { extendedTextMessage: { text: stop.text, endCardTiles: [] } },
        messageTimestamp: Math.floor(stop.at / 1000),
      },
    ],
  });
  await eventually(async () => (await state()) === "cancelled");
  await s.core.jobs.drain("messaging.deliver");
  expect(lib.calls.includes("send")).toBe(false);
});

it("holds a lost acknowledgement, never retries and correlates only authenticated evidence", async () => {
  const a = await f.setup(),
    s = f.get();
  await a.open();
  const { lib, lease } = a.peer();
  let count = 0,
    id = "",
    jid = "";
  lib.peer.sendMessage = async (peer, _text, opts) => {
    count++;
    jid = peer;
    id = opts.messageId;
    throw new Error();
  };
  const data = await queueHuman(s, lease);
  const state = async () =>
    (await s.su.query("select state from app.messaging_outbox where id=$1", [data.outboxId])).rows[0].state;
  await s.core.jobs.drain("messaging.deliver");
  await s.core.jobs.drain("messaging.deliver");
  expect(count).toBe(1);
  expect(await state()).toBe("unknown");
  const receipt = (remoteJid: string) =>
    lib.ev.emit("messages.update", [{ key: { fromMe: true, remoteJid, id }, update: { status: 3 } }]);
  receipt("55555@s.whatsapp.net");
  receipt(jid);
  receipt(jid);
  await eventually(async () => (await state()) === "delivered");
  expect(count).toBe(1);
});
