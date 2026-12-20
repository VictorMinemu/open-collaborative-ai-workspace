import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { command, inboxPath, incoming, messagingTest, seedLink, threadState } from "./testing";

const get = messagingTest();
it("writes content-free assignment notices, rechecks opens, deduplicates and respects mutes", async () => {
  const s = get(),
    l = await seedLink(s);
  for (const u of [s.member, s.admin]) await s.grant(u.userId, ["read", "reply"]);
  const item = incoming("PERSONA");
  await acceptDirectBatch(s.core, l, [item, item]);
  const t = await threadState(s, l.linkId),
    url = inboxPath + "/" + t.id + "/transfer";
  const list = "/api/v1/me/notices";
  expect((await s.admin.client.request("GET", list)).body).toMatchObject({
    items: [{ link: { kind: "messaging_queue" }, kind: "messaging.assigned", body: null }],
  });
  const first = command(t.revision);
  for (let i = 0; i < 2; i++) expect((await s.member.client.request("POST", url, first)).status).toBe(200);
  const mine = await s.member.client.request("GET", list);
  expect(mine.body).toMatchObject({
    items: [{ link: { kind: "messaging_thread", threadId: t.id }, kind: "messaging.assigned", body: null }],
  });
  const entries = mine.body?.items as { id: string }[];
  expect(entries).toHaveLength(1);
  const notice = list + "/" + entries[0]?.id;
  expect((await s.member.client.request("GET", notice)).body?.link).toEqual({
    kind: "messaging_thread",
    threadId: t.id,
  });
  await s.admin.client.request("POST", url, command(t.revision + 1, "transfer", { userId: s.admin.userId }));
  expect((await s.member.client.request("GET", notice)).body?.link).toBeNull();
  expect(
    (await s.member.client.request("POST", "/api/v1/me/notice-mutes", { kind: "messaging.assigned" })).status,
  ).toBe(204);
  await s.admin.client.request("POST", url, command(t.revision + 2, "transfer", { userId: s.member.userId }));
  expect((await s.member.client.request("GET", list)).body?.items).toHaveLength(1);
});
