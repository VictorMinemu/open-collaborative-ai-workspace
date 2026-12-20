import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { command, inboxPath, incoming, messagingTest, seedLink, threadState } from "./testing";

const get = messagingTest();
it("serializes two claimants, checks the destination and accepts an exact command replay once", async () => {
  const s = get(),
    l = await seedLink(s);
  const users = [s.member, s.admin];
  for (const u of users) await s.grant(u.userId, ["read", "reply"]);
  await acceptDirectBatch(s.core, l, [incoming("Ticket"), incoming("PERSONA")]);
  const t = await threadState(s, l.linkId),
    url = inboxPath + "/" + t.id + "/transfer";
  expect(
    (await s.admin.client.request("POST", url, command(t.revision, "assign", { userId: randomUUID() })))
      .status,
  ).toBe(403);
  const commands = users.map(() => command(t.revision));
  const responses = await Promise.all(users.map((u, i) => u.client.request("POST", url, commands[i])));
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const i = responses.findIndex((r) => r.status === 200);
  expect((await users[i]?.client.request("POST", url, commands[i]))?.status).toBe(200);
  expect((await threadState(s, l.linkId)).assignee).toBe(users[i]?.userId);
  expect((await s.su.query("select * from app.messaging_commands")).rowCount).toBe(1);
});
