import { afterAll, beforeAll, expect, it } from "vitest";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { ok } from "../../testing-connectors";

let f: ConnectFixture;
beforeAll(async () => {
  f = await startConnectFixture();
}, 240000);
afterAll(async () => {
  await f?.stop();
});
it.each(["Fake Items", "Holded API"])("records a live request without a card for %s", async (service) => {
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
  const res = await f.connect(ev, { service });
  expect(res.body).toEqual({
    ok: true,
    outcome: "has_api",
    sentence: expect.stringContaining("ocw_api_draft"),
    requestId: expect.any(String),
  });
  const row = (
    await f.s.su.query("select *,expires_at>now() as live from app.connect_requests where id=$1", [
      res.body?.requestId,
    ])
  ).rows[0];
  expect(row).toMatchObject({
    asker_user_id: f.anaId,
    conversation_id: f.novaDm,
    outcome: "has_api",
    card_message_id: null,
    audience: { kind: "owner" },
    live: true,
  });
});
it("honours the company switch for a member", async () => {
  await ok(f.s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: false }));
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
  expect((await f.connect(ev, { service: "Other Items" })).body).toMatchObject({
    outcome: "registry_off_ask_admin",
  });
  expect(
    (await f.s.su.query("select id from app.connect_requests where turn_event_id=$1", [ev.eventId])).rows,
  ).toHaveLength(0);
});
