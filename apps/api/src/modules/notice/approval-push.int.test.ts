import { createECDH, randomBytes, randomUUID } from "node:crypto";
import type { ApprovalPushPayload } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  callFor,
  decideAs,
  type Fixture,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";
import { runApprovalPush } from "./approval-alerts";
import type { PushTransport } from "./approval-push";

let f: Fixture;
const path = "/api/v1/me/approval-push";
const delivery: ApprovalPushPayload[] = [];
const sub = {
  endpoint: `https://web.push.apple.com/${randomUUID()}`,
  keys: {
    auth: randomBytes(16).toString("base64url"),
    p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
  },
};
const transport: PushTransport = async (device, event) => {
  expect(device).toEqual(sub);
  delivery.push(event);
  return "sent";
};
beforeAll(async () => {
  f = await startToolApprovalFixture();
  await setRule(f, { mode: "always" });
}, 180000);
afterAll(() => stopToolApprovalFixture(f));

it("rechecks the decision on retries, ignores forged ids, retires expired devices and never sends after sign-out", async () => {
  const { core, approvals } = f.stack.built;
  await ok(f.sam.request("PUT", path, sub));
  const id = requiredId(await callFor(f, await seedTurn(f), { text: "Private" }));
  const noticeId = (
    await f.su.query("select id from app.notices where dedupe_key=$1 and user_id=$2", [
      `approval:${id}`,
      f.samId,
    ])
  ).rows[0].id as string;
  const job = { organizationId: f.orgA, userId: f.samId, noticeId };
  const send = (overrides: Partial<typeof job> = {}, sender: PushTransport = transport) =>
    runApprovalPush(core, approvals, { ...job, ...overrides }, sender);
  await send({ organizationId: f.orgB });
  await send({ userId: f.victorId });
  await send({ noticeId: randomUUID() });
  expect(delivery).toEqual([]);
  await ok(f.sam.request("PUT", "/api/v1/notification-prefs", { webEnabled: false }));
  await send();
  await ok(
    f.sam.request("PUT", "/api/v1/notification-prefs", {
      webEnabled: true,
      dndUntil: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  );
  await send();
  expect(delivery).toEqual([]);
  await ok(f.sam.request("PUT", "/api/v1/notification-prefs", { dndUntil: null }));
  await send();
  expect(delivery).toEqual([{ noticeId, waiting: true }]);
  await ok(decideAs(f, f.sam, id, "denied"));
  await send();
  expect(delivery).toEqual([
    { noticeId, waiting: true },
    { noticeId, waiting: false },
  ]);
  await send({}, async () => "gone");
  expect((await ok(f.sam.request("GET", path))).enabled).toBe(false);
  await ok(f.sam.request("PUT", path, sub));
  await f.su.query("delete from auth.session where user_id=$1", [f.samId]);
  await send();
  expect(delivery).toHaveLength(2);
  expect(
    (await f.su.query("select id from app.approval_push_subscriptions where user_id=$1", [f.samId])).rowCount,
  ).toBe(0);
});
