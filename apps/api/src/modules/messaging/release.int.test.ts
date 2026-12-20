import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { command, inboxPath, incoming, messagingTest, publish, seedLink, threadState } from "./testing";

const get = messagingTest();
it("requires explicit release, leaves old inputs inert and refuses any BAJA override", async () => {
  const s = get(),
    l = await seedLink(s);
  const profile = await publish(s, l.linkId);
  await s.grant(s.member.userId, ["read", "reply"]);
  await acceptDirectBatch(s.core, l, [incoming("Ticket")]);
  const t = await threadState(s, l.linkId),
    url = inboxPath + "/" + t.id + "/transfer";
  const run = async (action: string, extra?: Record<string, string>) =>
    s.admin.client.request("POST", url, command((await threadState(s, l.linkId)).revision, action, extra));
  expect((await run("assign", { userId: s.member.userId })).status).toBe(200);
  await acceptDirectBatch(s.core, l, [incoming("Ticket")]);
  expect((await run("release", { profileId: profile.id })).status).toBe(200);
  expect(await threadState(s, l.linkId)).toMatchObject({
    person: false,
    assignee: null,
    waiting: false,
    fresh: false,
    profile_id: profile.id,
  });
  expect((await s.su.query("select * from app.messaging_generations")).rowCount).toBe(0);
  await acceptDirectBatch(s.core, l, [incoming("BAJA")]);
  expect((await run("release", { profileId: profile.id })).status).toBe(409);
});

it("keeps an unresolved outcome closed to an explicit dispatcher release", async () => {
  const s = get(),
    lease = await seedLink(s);
  const profile = await publish(s, lease.linkId);
  const { queueHuman } = await import("./testing");
  const { deliverOutbox } = await import("./dispatch");
  const delivery = await queueHuman(s, lease);
  await deliverOutbox(s.core, delivery, {
    prepare: async () => ({ submit: async () => ({ kind: "unknown" }) }),
  });
  const t = await threadState(s, lease.linkId);
  const detail = await s.admin.client.request("GET", inboxPath + "?linkId=" + lease.linkId);
  expect(detail.status).toBe(200);
  expect(detail.body).toMatchObject({
    items: [{ id: t.id, canRelease: false, canReadThread: false, canAcknowledge: false }],
  });
  const release = () =>
    s.admin.client.request(
      "POST",
      inboxPath + "/" + t.id + "/transfer",
      command(t.revision, "release", { profileId: profile.id }),
    );
  expect((await release()).status).toBe(409);
  expect(
    (
      await s.admin.client.request("POST", inboxPath + "/" + t.id + "/acknowledge", {
        expectedRevision: t.revision,
        deliveryId: delivery.outboxId,
      })
    ).status,
  ).toBe(403);
  expect((await release()).status).toBe(409);
  expect(
    (
      await s.member.client.request("POST", inboxPath + "/" + t.id + "/acknowledge", {
        expectedRevision: t.revision,
        deliveryId: delivery.outboxId,
      })
    ).status,
  ).toBe(200);
  expect((await release()).status).toBe(200);
});
