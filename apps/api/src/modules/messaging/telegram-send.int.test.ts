import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { command, inboxPath, threadState } from "./testing";
import { eventually, telegramFixture } from "./testing-telegram";

const fixture = telegramFixture();
it("submits one bounded reply through pg-boss to the stored lossless chat ID and never formats previews", async () => {
  const s = fixture.get(),
    { url, connect, linkId } = await fixture.account();
  await s.grant(s.member.userId, ["read", "reply"]);
  expect((await connect(2)).status).toBe(200);
  await eventually(async () => (await s.admin.client.request("GET", url)).body?.status === "connected");
  fixture.push("Ticket");
  await eventually(async () => fixture.offsets.includes(6));
  const t = await threadState(s, linkId),
    path = inboxPath + "/" + t.id;
  const claim = await s.member.client.request("POST", path + "/transfer", command(t.revision));
  expect(claim.status).toBe(200);
  const text = "https://example.invalid/".padEnd(4096, "a");
  const staged = await s.member.client.request("POST", path + "/replies", {
    commandId: randomUUID(),
    expectedRevision: t.revision + 1,
    text,
  });
  expect(staged.status).toBe(200);
  await s.core.jobs.drain("messaging.deliver");
  expect(fixture.sends).toHaveLength(1);
  expect(Object.keys(fixture.sends[0] ?? {}).sort()).toEqual([
    "allow_paid_broadcast",
    "chat_id",
    "link_preview_options",
    "text",
  ]);
  expect(fixture.sends[0]?.chat_id === "4503599627370494").toBe(true);
  expect(fixture.sends[0]?.allow_paid_broadcast).toBe(false);
  expect(fixture.sends[0]?.link_preview_options).toEqual({ is_disabled: true });
  expect(fixture.sends[0]?.text === text).toBe(true);
  expect((await s.su.query("select state from app.messaging_outbox")).rows).toEqual([{ state: "submitted" }]);
});
