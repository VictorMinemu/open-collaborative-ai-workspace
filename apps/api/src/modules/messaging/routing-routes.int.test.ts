import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { messagingTest, publish, seedLink } from "./testing";

const get = messagingTest();
it("previews without side effects and rejects overlaps, foreign references and stale policy edits", async () => {
  const s = get(),
    lease = await seedLink(s);
  const { id } = await publish(s, lease.linkId);
  const url = `/api/v1/messaging/accounts/${lease.linkId}/routing`;
  const rule = {
    id: randomUUID(),
    kind: "keyword",
    match: "ticket",
    profileId: id,
    priority: 2,
    userId: null,
  };
  const body = { expectedRevision: 2, rules: [rule] };
  expect(
    (await s.admin.client.request("POST", url + "/preview", { ...body, text: "Ｔicket", threadId: null }))
      .body,
  ).toEqual({ profileId: id, kind: "keyword" });
  expect((await s.su.query("select * from app.messaging_routes")).rowCount).toBe(0);
  for (const patch of [
    { match: " Ticket " },
    { profileId: randomUUID(), match: "other" },
    { kind: "pin", match: randomUUID() },
    { kind: "menu", match: "9000" },
  ]) {
    expect(
      (
        await s.admin.client.request("PATCH", url, {
          ...body,
          rules: [rule, { ...rule, ...patch, id: randomUUID() }],
        })
      ).status,
    ).toBe(400);
  }
  expect((await s.admin.client.request("PATCH", url, body)).status).toBe(200);
  expect((await s.admin.client.request("PATCH", url, body)).status).toBe(409);
  expect((await s.member.client.request("GET", url)).status).toBe(403);
  expect((await s.admin.client.request("GET", url)).body).toMatchObject({ revision: 3, rules: [rule] });
});
it("offers only active destinations with an owner mapping for that exact approved public profile", async () => {
  const s = get(),
    lease = await seedLink(s);
  const { seedBot, publicScope } = await import("./testing");
  const bot = await seedBot(s, s.member.userId);
  const p = await publish(s, lease.linkId, publicScope, bot);
  const url = `/api/v1/messaging/accounts/${lease.linkId}/routing`;
  const read = async () => (await s.admin.client.request("GET", url)).body;
  expect(await read()).toMatchObject({ eligible: [], owners: [] });
  expect(
    (
      await s.member.client.request("POST", "/api/v1/messaging/consents/" + p.id, {
        expectedRevision: 2,
        decision: "approved",
      })
    ).status,
  ).toBe(200);
  expect(await read()).toMatchObject({
    eligible: [p.id],
    owners: [{ id: s.member.userId, profileId: p.id }],
  });
});
