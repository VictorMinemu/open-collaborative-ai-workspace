import { expect, it } from "vitest";
import { messagingTest, publicScope, seedBot, seedLink } from "./testing";

const get = messagingTest();
it("exposes only the owner's exact current public scope and makes edits require new consent", async () => {
  const s = get(),
    account = await seedLink(s, "telegram", "public");
  const agentId = await seedBot(s, s.member.userId);
  const path = "/api/v1/messaging/accounts/" + account.linkId + "/profiles";
  const save = (revision: number, purpose: string) =>
    s.admin.client.request("POST", path, {
      agentId,
      expectedRevision: revision,
      scope: { ...publicScope, purpose },
    });
  const p = await save(1, "Ticket support");
  expect(p.status).toBe(201);
  const url = "/api/v1/messaging/consents";
  const list = await s.member.client.request("GET", url);
  expect(list.status).toBe(200);
  expect(JSON.stringify(list.body).includes("PRIVATE_CANARY")).toBe(false);
  expect((await s.admin.client.request("GET", url)).body).toEqual([]);
  const decision = { expectedRevision: p.body?.revision, decision: "approved" };
  expect((await s.admin.client.request("POST", url + "/" + p.body?.id, decision)).status).toBe(404);
  const q = await save(2, "Ticket information");
  expect(q.body?.consent).toBe("pending");
  expect((await s.member.client.request("POST", url + "/" + p.body?.id, decision)).status).toBe(404);
  const current = url + "/" + q.body?.id;
  expect(
    (await s.member.client.request("POST", current, { ...decision, expectedRevision: q.body?.revision }))
      .status,
  ).toBe(200);
  const root = "/api/v1/messaging/accounts";
  expect(
    (
      await s.admin.client.request("PATCH", root + "/" + account.linkId + "/automatic", {
        expectedRevision: 4,
        automatic: true,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await s.member.client.request("POST", current, {
        decision: "withdrawn",
        expectedRevision: q.body?.revision,
      })
    ).body?.consent,
  ).toBe("withdrawn");
  expect((await s.admin.client.request("GET", root)).body).toMatchObject({
    accounts: [{ id: account.linkId, automatic: false }],
  });
});
