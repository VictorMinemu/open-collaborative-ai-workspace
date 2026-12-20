import { expect, it } from "vitest";
import { messagingTest, publicScope, seedBot } from "./testing";

const get = messagingTest();
it("limits a public link to one enabled purpose and rejects private fields and omitted limits", async () => {
  const s = get();
  const path = "/api/v1/messaging/accounts";
  const create = await s.admin.client.request("POST", path, {
    provider: "telegram",
    mode: "public",
    label: "Tickets",
  });
  const url = `${path}/${create.body?.id}/profiles`;
  const agentId = await seedBot(s);
  const body = { expectedRevision: 1, agentId, scope: publicScope };
  for (const patch of [{ purpose: " " }, { memory: true }, { contactLimit: 0 }, { zone: "invalid" }])
    expect(
      (await s.admin.client.request("POST", url, { ...body, scope: { ...publicScope, ...patch } })).status,
    ).toBe(400);
  expect((await s.admin.client.request("POST", url, body)).body).toMatchObject({
    consent: "approved",
    agentId,
  });
  expect(
    (await s.admin.client.request("POST", url, { ...body, agentId: await seedBot(s), expectedRevision: 2 }))
      .status,
  ).toBe(409);
  await s.su.query("update app.agents set status='disabled' where id=$1", [agentId]);
  expect((await s.admin.client.request("POST", url, { ...body, expectedRevision: 2 })).status).toBe(403);
});
it("the allowance reports server eligibility for a complete live approval and stops on a missing bot", async () => {
  const s = get(),
    { seedLink, publish } = await import("./testing"),
    l = await seedLink(s);
  const url = `/api/v1/messaging/accounts/${l.linkId}/allowance`;
  const load = async () => (await s.admin.client.request("GET", url)).body;
  expect(await load()).toMatchObject({ available: false, canEnable: false });
  const { agentId } = await publish(s, l.linkId);
  expect(await load()).toMatchObject({
    available: true,
    canEnable: true,
    tariffRevision: 1,
    providerRevision: "fixture-1",
  });
  await s.su.query("update app.agents set status='disabled' where id=$1", [agentId]);
  expect(await load()).toMatchObject({ available: false, canEnable: false });
});
