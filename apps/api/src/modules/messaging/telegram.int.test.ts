import { expect, it } from "vitest";
import { eventually, telegramFixture } from "./testing-telegram";

const fixture = telegramFixture();
it("does not remove a webhook, changes credentials only for the same bot, and erases secrets on disconnect", async () => {
  const s = fixture.get(),
    { url, connect } = await fixture.account();
  fixture.webhook(true);
  const hook = await connect(2);
  expect(hook.body).toMatchObject({ status: "attention", reason: "webhook", enabled: false });
  expect((await s.su.query("select * from app.messaging_credentials")).rowCount).toBe(0);
  fixture.webhook(false);
  const first = await connect(3);
  expect(first.body).toMatchObject({ status: "syncing", masked: "•••• 789" });
  await eventually(async () => (await s.admin.client.request("GET", url)).body?.status === "connected");
  expect(
    (
      await s.member.client.request("POST", url + "/telegram", {
        expectedRevision: 4,
        token: fixture.token(),
      })
    ).status,
  ).toBe(403);
  fixture.identity(77777777);
  expect((await connect(4)).status).toBe(409);
  fixture.identity(123456789);
  expect((await connect(4)).status).toBe(200);
  expect((await s.su.query("select * from app.messaging_credentials")).rowCount).toBe(1);
  expect(
    (await s.admin.client.request("POST", url + "/disconnect", { expectedRevision: 5, revoke: true })).body,
  ).toMatchObject({ remote: "unconfirmed", account: { enabled: false, status: "disconnected" } });
  expect((await s.su.query("select * from app.messaging_credentials")).rowCount).toBe(0);
});
