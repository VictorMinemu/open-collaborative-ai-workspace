import { expect, it } from "vitest";
import { TestClient } from "../../testing";
import { moveToNewOrganization } from "../../testing-dictation";
import { addMember } from "../../testing-hr";
import { messagingTest } from "./testing";

const get = messagingTest();
const read = (as: TestClient) => as.request("GET", "/api/v1/messaging/access");
const none = { manage: false, assign: false, read: false, reply: false };
it("returns only the four live capabilities, never implied inbox rights", async () => {
  const { stack, admin, member, grant } = get();
  expect((await read(new TestClient(stack.baseUrl))).status).toBe(401);
  expect((await read(admin.client)).body).toEqual({ ...none, manage: true, assign: true });
  expect((await read(member.client)).body).toEqual(none);
  await grant(member.userId, ["read", "reply"]);
  expect((await read(member.client)).body).toEqual({ ...none, read: true, reply: true });
  await grant(member.userId, ["read"], "deny");
  expect((await read(member.client)).body).toEqual(none);
});
it("rechecks the active tenant and refuses a suspended member", async () => {
  const { stack, admin, su, member, grant } = get();
  const moved = await addMember(stack, admin.client, "Moved Reader");
  await grant(moved.userId, ["read"]);
  await moveToNewOrganization(su, moved.userId, "standard");
  expect((await read(moved.client)).body).toEqual(none);
  await su.query("update app.org_members set deactivated_at=now() where user_id=$1", [member.userId]);
  expect([401, 403]).toContain((await read(member.client)).status);
});
