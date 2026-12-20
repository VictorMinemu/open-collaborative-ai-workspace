import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { addMember } from "../../testing-hr";
import { messagingTest } from "./testing";

const get = messagingTest();
it("locks edits and separates management, operating, queue and transcript grants", async () => {
  const { stack, admin, member } = get();
  const manager = await addMember(stack, admin.client, "Test Operator", "admin");
  const path = "/api/v1/messaging/accounts";
  const result = await admin.client.request("POST", path, {
    provider: "telegram",
    mode: "public",
    label: "Help",
  });
  const id = (result.body as { id: string }).id;
  const url = path + "/" + id;
  const edit = { expectedRevision: 1, retentionDays: 10, acknowledgeExpiry: true };
  expect((await manager.client.request("PATCH", url, edit)).status).toBe(403);
  expect((await member.client.request("GET", url)).status).toBe(403);
  for (const patch of [{ retentionDays: 0 }, { retentionDays: 31 }, { acknowledgeExpiry: false }]) {
    expect((await admin.client.request("PATCH", url, { ...edit, ...patch })).status).toBe(400);
  }
  expect(
    (
      await admin.client.request("PATCH", url, {
        expectedRevision: 1,
        acl: [{ userId: randomUUID(), inbox: true, operator: true, dispatcher: false }],
      })
    ).status,
  ).toBe(400);
  const outcomes = await Promise.all(
    [10, 12].map((retentionDays) => admin.client.request("PATCH", url, { ...edit, retentionDays })),
  );
  expect(outcomes.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(
    (
      await admin.client.request("PATCH", url, {
        expectedRevision: 2,
        acl: [{ userId: manager.userId, operator: true, dispatcher: true, inbox: false }],
      })
    ).status,
  ).toBe(200);
  expect((await admin.client.request("PATCH", url, { ...edit, expectedRevision: 3 })).status).toBe(403);
});
