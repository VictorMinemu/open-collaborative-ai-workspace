import { expect, it } from "vitest";
import { eventually } from "./testing-telegram";
import { whatsappFixture } from "./testing-whatsapp";

const f = whatsappFixture();
it("presents a rotating, single-use QR only to the initiating session and resumes only the same identity", async () => {
  const s = f.get(),
    a = await f.setup();
  const before = a.peer();
  before.lib.ev.emit("connection.update", { qr: "inert" });
  expect((await s.member.client.request("POST", a.url + "/qr", a.query)).status).toBe(403);
  let frame = 0;
  await eventually(async () => {
    const replies = await Promise.all([a.request("qr", a.query), a.request("qr", a.query)]);
    frame = replies.filter((r) => r.body?.frame).length;
    return frame > 0;
  });
  expect(frame).toBe(1);
  before.lib.ev.emit("connection.update", { qr: "inert-rotation" });
  await eventually(async () => !!(await a.request("qr", { ...a.query, after: 1 })).body?.frame);
  await a.open();
  expect((await a.status())?.masked).toBe("•••• 000");
  expect((await a.request("qr", a.query)).body).toBeNull();
  expect((await a.request("disconnect", { expectedRevision: 2, revoke: false })).status).toBe(200);
  expect((await a.request("reconnect", { expectedRevision: 3 })).status).toBe(200);
  await a.ready();
  await a.open();
  expect(a.peer().lease.epoch).toBeGreaterThan(before.lease.epoch);
  await a.request("disconnect", { expectedRevision: 4, revoke: false });
  await a.request("reconnect", { expectedRevision: 5 });
  await a.ready();
  await a.open("10002");
  expect(await a.status()).toMatchObject({
    enabled: false,
    status: "attention",
    reason: "different_account",
  });
});
it("revokes locally even when the remote unlink cannot be confirmed", async () => {
  const a = await f.setup(),
    s = f.get();
  await a.open("10003");
  a.peer().lib.peer.logout = async () => {
    throw new Error();
  };
  const res = await a.request("disconnect", { expectedRevision: 2, revoke: true });
  expect(res.body).toMatchObject({
    remote: "unconfirmed",
    account: { status: "disconnected", enabled: false },
  });
  expect(
    (await s.su.query("select secret_id from app.messaging_credentials where link_id=$1", [a.linkId]))
      .rowCount,
  ).toBe(0);
});
it("cancels only an outstanding challenge, never a replacement session or a confirmed connection", async () => {
  const a = await f.setup();
  expect((await a.request("pair/cancel", { ...a.query, epoch: 100 })).status).toBe(409);
  expect((await a.request("pair/cancel", a.query)).status).toBe(200);
  expect(await a.status()).toMatchObject({ status: "disconnected", enabled: false });
  const b = await f.setup();
  await b.open("19769");
  expect((await b.request("pair/cancel", b.query)).status).toBe(409);
  expect(await b.status()).toMatchObject({ status: "connected", enabled: true });
});
