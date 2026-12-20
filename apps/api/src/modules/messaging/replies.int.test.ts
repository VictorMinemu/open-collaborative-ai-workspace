import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { command, inboxPath, incoming, messagingTest, seedLink, threadState } from "./testing";

const get = messagingTest();
it("binds human reply to an inbound assignment and never repeats a reviewed unknown delivery", async () => {
  const s = get(),
    l = await seedLink(s),
    { client } = s.member;
  await s.grant(s.member.userId, ["read", "reply"]);
  await acceptDirectBatch(s.core, l, [incoming("Ticket")]);
  const t = await threadState(s, l.linkId),
    path = inboxPath + "/" + t.id;
  const body = { expectedRevision: t.revision + 1, commandId: randomUUID(), text: "Reply" };
  const send = (patch: Record<string, unknown> = {}) =>
    client.request("POST", path + "/replies", { ...body, ...patch });
  expect((await send()).status).toBe(403);
  await client.request("POST", path + "/transfer", command(t.revision));
  expect((await send({ peer: "invalid" })).status).toBe(400);
  const first = await send();
  expect(first.body).toMatchObject({ state: "queued", id: expect.any(String) });
  expect((await send()).body).toEqual(first.body);
  expect((await send({ text: "Changed" })).status).toBe(409);
  expect((await s.su.query("select id from app.messaging_outbox")).rowCount).toBe(1);
  await s.su.query(
    "update app.messaging_outbox set state='unknown',attempt_id=uuidv7(),attempted_at=now(),attempts=1",
  );
  const pending = await client.request("GET", path);
  expect(pending.body).toMatchObject({
    thread: { canReply: false, canAcknowledge: true },
    messages: expect.arrayContaining([expect.objectContaining({ delivery: "unknown", acknowledged: false })]),
  });
  expect((await send({ commandId: randomUUID() })).status).toBe(409);
  const ack = { expectedRevision: t.revision + 1, deliveryId: first.body?.id };
  for (let i = 0; i < 2; i++)
    expect((await client.request("POST", path + "/acknowledge", ack)).status).toBe(200);
  expect((await client.request("GET", path)).body).toMatchObject({ thread: { canReply: true } });
  expect((await s.su.query("select state,attempts from app.messaging_outbox")).rows).toEqual([
    { state: "unknown", attempts: 1 },
  ]);
  await acceptDirectBatch(s.core, l, [incoming("BAJA")]);
  expect(
    (await send({ commandId: randomUUID(), expectedRevision: (await threadState(s, l.linkId)).revision }))
      .status,
  ).toBe(409);
});
it("keeps unknown outcomes reviewable after the payload expires without revealing a draft", async () => {
  const s = get(),
    l = await seedLink(s);
  const { queueHuman } = await import("./testing");
  const { deliverOutbox } = await import("./dispatch");
  const data = await queueHuman(s, l);
  await deliverOutbox(s.core, data, { prepare: async () => ({ submit: async () => ({ kind: "unknown" }) }) });
  const t = await threadState(s, l.linkId),
    path = inboxPath + "/" + t.id;
  const visible = await s.member.client.request("GET", path);
  expect(visible.status).toBe(200);
  expect(visible.body?.retentionRevision).toBe(1);
  expect(visible.body?.messages).toEqual(
    expect.arrayContaining([expect.objectContaining({ expiresAt: expect.any(String) })]),
  );
  await s.su.query("update app.messaging_messages set body=null where direction='human' and thread_id=$1", [
    t.id,
  ]);
  const expired = await s.member.client.request("GET", path);
  expect(JSON.stringify(expired.body).includes("Fixture reply")).toBe(false);
  expect(expired.body?.unknownDeliveryId).toBe(data.outboxId);
  expect((await s.admin.client.request("GET", path)).status).toBe(404);
  expect(
    (
      await s.member.client.request("POST", path + "/acknowledge", {
        expectedRevision: t.revision,
        deliveryId: data.outboxId,
      })
    ).status,
  ).toBe(200);
  expect((await s.member.client.request("GET", path)).body?.unknownDeliveryId).toBeNull();
});
it("cannot queue a reply once the last live input has expired, including before cleanup and after history replay", async () => {
  const s = get(),
    l = await seedLink(s),
    { client } = s.member;
  await s.grant(s.member.userId, ["read", "reply"]);
  await acceptDirectBatch(s.core, l, [incoming("Ticket")]);
  const t = await threadState(s, l.linkId),
    path = inboxPath + "/" + t.id;
  expect((await client.request("POST", path + "/transfer", command(t.revision))).status).toBe(200);
  const send = async () =>
    client.request("POST", path + "/replies", {
      expectedRevision: (await threadState(s, l.linkId)).revision,
      commandId: randomUUID(),
      text: "Fixture reply",
    });
  expect((await client.request("GET", path)).body?.thread).toMatchObject({ canReply: true });
  await s.su.query(
    "update app.messaging_messages set created_at=now()-interval '2 days',expires_at=now()-interval '1 day' where thread_id=$1",
    [t.id],
  );
  for (const replay of [false, true]) {
    if (replay) await acceptDirectBatch(s.core, l, [{ ...incoming("Ticket"), source: "offline" }]);
    expect((await client.request("GET", path)).body?.thread).toMatchObject({ canReply: false });
    expect((await send()).status).toBe(409);
  }
  expect(
    (await s.su.query("select count(*)::int n from app.messaging_outbox where thread_id=$1", [t.id])).rows[0]
      .n,
  ).toBe(0);
  await acceptDirectBatch(s.core, l, [{ ...incoming("Ticket"), at: Date.now() + 1000 }]);
  expect((await send()).status).toBe(200);
});
