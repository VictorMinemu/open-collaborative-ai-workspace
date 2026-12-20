import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { maintainAccount } from "./retention";
import { command, inboxPath, incoming, messagingTest, seedLink, threadState } from "./testing";

const get = messagingTest();
it("denies expired text before sweeping, preserves refusal and receipts, and never restores old bodies", async () => {
  const s = get(),
    l = await seedLink(s),
    { client } = s.member;
  await s.grant(s.member.userId, ["read", "reply"]);
  const item = incoming("Old fixture");
  await acceptDirectBatch(s.core, l, [item]);
  const t = await threadState(s, l.linkId),
    path = inboxPath + "/" + t.id;
  await client.request("POST", path + "/transfer", command(t.revision));
  await acceptDirectBatch(s.core, l, [incoming("BAJA")]);
  await s.su.query("update app.messaging_messages set created_at=now()-interval '2 days'");
  const url = "/api/v1/messaging/accounts/" + l.linkId;
  for (const [expectedRevision, retentionDays] of [
    [1, 1],
    [2, 30],
  ]) {
    expect(
      (
        await s.admin.client.request("PATCH", url, {
          expectedRevision,
          retentionDays,
          acknowledgeExpiry: true,
        })
      ).status,
    ).toBe(200);
    expect((await client.request("GET", path)).body?.messages).toEqual([]);
  }
  for (let i = 0; i < 2; i++) await maintainAccount(s.core, l);
  expect((await s.su.query("select body from app.messaging_messages")).rows).toEqual([{ body: null }]);
  expect((await s.su.query("select suppressed from app.messaging_threads")).rows).toEqual([
    { suppressed: true },
  ]);
  expect((await s.su.query("select id from app.messaging_receipts")).rowCount).toBe(2);
});
