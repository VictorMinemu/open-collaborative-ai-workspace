import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { acceptDirectBatch } from "./ingress";
import type { Connections } from "./link-lifecycle";
import { PairingFrames } from "./qr";
import { maintainAccount } from "./retention";
import { incoming, messagingTest, queueHuman, seedLink, threadState } from "./testing";

const get = messagingTest();
it("drops queued drafts and the sealed address on BAJA and refuses old operator commands", async () => {
  const s = get(),
    l = await seedLink(s),
    out = await queueHuman(s, l);
  const before = await threadState(s, l.linkId);
  await acceptDirectBatch(s.core, l, [incoming("BAJA", Date.now(), { source: "offline" })]);
  const [held] = (
    await s.su.query(
      "select o.state,m.body is null as erased,t.address_id is null as dropped,t.suppressed from app.messaging_outbox o join app.messaging_messages m on o.message_id=m.id join app.messaging_threads t on t.id=o.thread_id where o.id=$1",
      [out.outboxId],
    )
  ).rows;
  expect(held).toEqual({ state: "cancelled", erased: true, dropped: true, suppressed: true });
  const r = await s.member.client.request("POST", "/api/v1/messaging/threads/" + before.id + "/replies", {
    expectedRevision: before.revision,
    commandId: randomUUID(),
    text: "Fixture",
  });
  expect(r.status).toBe(409);
});
it("reacquires an expired, verified worker once, with a fresh epoch and the drain closed", async () => {
  const s = get(),
    l = await seedLink(s),
    start = vi.fn(async () => {});
  const c: Connections = {
    frames: new PairingFrames(),
    whatsapp: { start },
    telegram: vi.fn(),
    stop: async () => true,
  };
  await s.su.query(
    "update app.messaging_links set key_revision=2,lease_until=now()-interval '1 minute' where id=$1",
    [l.linkId],
  );
  await Promise.all([maintainAccount(s.core, l, c), maintainAccount(s.core, l, c)]);
  expect(start).toHaveBeenCalledTimes(1);
  const [row] = (
    await s.su.query("select epoch,status,drained,enabled from app.messaging_links where id=$1", [l.linkId])
  ).rows;
  expect(row).toMatchObject({ status: "syncing", drained: false, enabled: false });
  expect(row.epoch).toBeGreaterThan(l.epoch);
  await s.su.query("update app.messaging_acl set operator=false where link_id=$1 and operator", [l.linkId]);
  await s.su.query("update app.messaging_links set lease_until=now()-interval '1 minute' where id=$1", [
    l.linkId,
  ]);
  await maintainAccount(s.core, l, c);
  expect(start).toHaveBeenCalledTimes(1);
});
it("manual recovery after a possible polling gap needs a fresh drain and never restores automation", async () => {
  const s = get(),
    l = await seedLink(s, "telegram");
  const { commitTelegramUpdates } = await import("./telegram-poll");
  await s.su.query(
    "update app.messaging_links set automatic=true,last_poll=now()-interval '30 hours' where id=$1",
    [l.linkId],
  );
  await commitTelegramUpdates(s.core, l, []);
  const url = "/api/v1/messaging/accounts/" + l.linkId;
  expect((await s.admin.client.request("GET", url)).body).toMatchObject({
    automatic: false,
    status: "attention",
    reason: "history_gap",
    enabled: false,
  });
  expect(
    (await s.su.query("select writer is null as fenced from app.messaging_links where id=$1", [l.linkId]))
      .rows[0].fenced,
  ).toBe(true);
});
