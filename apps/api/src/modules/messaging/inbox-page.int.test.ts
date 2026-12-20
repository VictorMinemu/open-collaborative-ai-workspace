import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { command, inboxPath, incoming, messagingTest, seedLink, threadState } from "./testing";

const get = messagingTest();
it("binds cursors to the viewer, filter and assignment revision across timestamp ties", async () => {
  const s = get(),
    l = await seedLink(s);
  await s.grant(s.member.userId, ["read", "reply"]);
  await s.grant(s.admin.userId, ["read", "reply"]);
  await acceptDirectBatch(s.core, l, [incoming("One"), incoming("Two"), incoming("Three")]);
  const t = await threadState(s, l.linkId),
    path = inboxPath + "/" + t.id;
  await s.member.client.request("POST", path + "/transfer", command(t.revision));
  await s.su.query("update app.messaging_messages set created_at=now() where thread_id=$1", [t.id]);
  const page = await s.member.client.request("GET", path + "?limit=2");
  const cursor = String(page.body?.nextCursor);
  expect(page.body?.messages).toHaveLength(2);
  const second = await s.member.client.request("GET", path + "?limit=2&cursor=" + cursor);
  expect(second.body?.messages).toHaveLength(1);
  expect((await s.member.client.request("GET", path + "?cursor=" + cursor + "a")).status).toBe(400);
  const next = await threadState(s, l.linkId);
  await s.admin.client.request(
    "POST",
    path + "/transfer",
    command(next.revision, "transfer", { userId: s.admin.userId }),
  );
  expect((await s.member.client.request("GET", path + "?cursor=" + cursor)).status).toBe(404);
  expect((await s.admin.client.request("GET", path + "?cursor=" + cursor)).status).toBe(400);
});
