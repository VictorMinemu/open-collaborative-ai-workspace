import { expect, it } from "vitest";
import { messagingTest } from "./testing";

const get = messagingTest();
const path = "/api/v1/messaging/accounts";
it("creates disabled accounts with a blank retention decision and no provider activity", async () => {
  const { admin, member } = get();
  const create = { provider: "whatsapp", mode: "shared", label: "Service" };
  for (const patch of [
    { provider: "cloud" },
    { url: "https://invalid.example" },
    { id: "x" },
    { retentionDays: 7 },
    { enabled: true },
  ])
    expect((await admin.client.request("POST", path, { ...create, ...patch })).status).toBe(400);
  expect((await member.client.request("POST", path, create)).status).toBe(403);
  for (const provider of ["whatsapp", "telegram"]) {
    const result = await admin.client.request("POST", path, { ...create, provider });
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      provider,
      retentionDays: null,
      enabled: false,
      status: "setup",
      masked: null,
      revision: 1,
    });
    expect(Object.keys(result.body ?? {})).not.toContain("fingerprint");
  }
  expect((await admin.client.request("GET", path)).body).toMatchObject({
    accounts: [{ label: "Service" }, { label: "Service" }],
  });
  expect((await member.client.request("GET", path)).status).toBe(403);
});

it("refuses credentials or routable addresses as a label at creation and edit", async () => {
  const { admin } = get();
  const create = { provider: "telegram", mode: "shared", label: "Information desk" };
  const linked = await admin.client.request("POST", path, create);
  expect(linked.status).toBe(201);
  const before = (await admin.client.request("GET", path)).body;
  expect(before).toMatchObject({
    accounts: expect.arrayContaining([
      expect.objectContaining({ id: linked.body?.id, label: create.label, revision: 1 }),
    ]),
  });
  for (const label of [
    "731000001:" + "Q".repeat(34),
    "Help 111111@s.whatsapp.net",
    "Desk\nspoof",
    "Desk +1 202 555 0199",
  ]) {
    expect((await admin.client.request("POST", path, { ...create, label })).status).toBe(400);
    expect(
      (await admin.client.request("PATCH", path + "/" + linked.body?.id, { label, expectedRevision: 1 }))
        .status,
    ).toBe(400);
  }
  expect((await admin.client.request("GET", path)).body).toEqual(before);
});
