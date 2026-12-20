import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { incoming, messagingTest, publicScope, publish, seedLink } from "./testing";

const get = messagingTest();
it("keeps the first explicit match across a new default and concurrent inbound messages", async () => {
  const s = get(),
    lease = await seedLink(s);
  const first = await publish(s, lease.linkId);
  const second = await publish(s, lease.linkId, publicScope, undefined, 2);
  const url = `/api/v1/messaging/accounts/${lease.linkId}/routing`;
  const rule = {
    id: randomUUID(),
    kind: "default",
    match: "",
    profileId: first.id,
    priority: 1,
    userId: null,
  };
  expect((await s.admin.client.request("PATCH", url, { expectedRevision: 3, rules: [rule] })).status).toBe(
    200,
  );
  await Promise.all(["Ticket", "Tickets"].map((text) => acceptDirectBatch(s.core, lease, [incoming(text)])));
  expect(
    (
      await s.admin.client.request("PATCH", url, {
        expectedRevision: 4,
        rules: [{ ...rule, profileId: second.id }],
      })
    ).status,
  ).toBe(200);
  await acceptDirectBatch(s.core, lease, [incoming("Ticket")]);
  expect((await s.su.query("select profile_id,route from app.messaging_threads")).rows).toEqual([
    { profile_id: first.id, route: "default" },
  ]);
});
