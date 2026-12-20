import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { command, inboxPath, incoming, messagingTest, seedLink, threadState } from "./testing";

const get = messagingTest();
it("returns only masked state to a dispatcher and transcript only to its active assignee", async () => {
  const s = get(),
    l = await seedLink(s),
    { client: manager } = s.admin,
    { client: reader } = s.member;
  const item = incoming("Private fixture");
  await acceptDirectBatch(s.core, l, [item]);
  const t = await threadState(s, l.linkId),
    url = inboxPath + "/" + t.id;
  const list = await manager.request("GET", inboxPath);
  expect(list.body).toMatchObject({ items: [{ id: t.id, canReadThread: false, canAssign: true }] });
  for (const forbidden of [item.peer, item.text])
    expect(JSON.stringify(list.body).includes(forbidden)).toBe(false);
  expect((await manager.request("GET", url)).status).toBe(404);
  expect((await reader.request("GET", inboxPath)).status).toBe(403);
  await s.grant(s.member.userId, ["read", "reply"]);
  expect((await reader.request("GET", url)).status).toBe(404);
  expect((await reader.request("POST", url + "/transfer", command(t.revision))).status).toBe(200);
  const detail = await reader.request("GET", url);
  expect(detail.body).toMatchObject({
    thread: { canReadThread: true, canReply: true },
    messages: [{ text: item.text, direction: "in" }],
  });
  expect((await manager.request("GET", url)).status).toBe(404);
  await s.grant(s.member.userId, ["read"], "deny");
  expect((await reader.request("GET", url)).status).toBe(404);
});
