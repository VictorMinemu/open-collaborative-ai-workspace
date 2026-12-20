import { MeResponse } from "@ocw/contracts";
import type pg from "pg";
import type { TestClient, TestStack } from "./testing";
import { FakeDevice } from "./testing-device";
import { moveToNewOrganization } from "./testing-dictation";
import { invite, pairDevice } from "./testing-workzone";

/** Connect an enrolled test developer's device in a separate organization.
 * The cross-organization assertions run only after the normal handshake. */
export async function connectOtherOrganizationDevice(
  stack: TestStack,
  su: pg.Client,
  admin: TestClient,
): Promise<FakeDevice> {
  const { client, userId } = await invite(
    stack,
    admin,
    "owner-b@example.test",
    "Other developer",
    "developer",
  );
  const organizationId = await moveToNewOrganization(su, userId, "developer");
  const { token } = await pairDevice(stack, client, "Other Mac");
  const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
  if (me.organization.id !== organizationId || me.user.id !== userId) {
    throw new Error("Unexpected test device owner");
  }
  return FakeDevice.connect(stack.baseUrl, token);
}
