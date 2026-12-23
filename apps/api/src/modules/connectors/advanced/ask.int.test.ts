import { expect, it } from "vitest";
import { FAKE_COMPOSIO_KEY, saveComposioKey, startAdvancedStack } from "../../../testing-advanced";
import { startConnectFixture } from "../../../testing-connect";
import { ok } from "../../../testing-connectors";
import { createAdvancedJobs } from "./jobs";

it("asks once for Gmail, keeps the waiting card private and lets the author cancel", async () => {
  const s = await startAdvancedStack();
  const f = await startConnectFixture({}, s);
  try {
    const event = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Gmail" });
    const ask = await f.connect(event, { service: "Gmail", for: { kind: "me" }, language: "es" });
    expect(ask.body).toMatchObject({ ok: true, card: "waiting_admin", service: "Gmail" });
    const [card] = await f.cardsIn(f.novaDm, "connect");
    const view = async () => (await ok(f.ana.request("GET", `/api/v1/cards/${card?.message_id}`))).connect;
    const member = await view();
    expect(member).toMatchObject({ widget: "waiting_admin", state: "idle", admins: { more: 0 } });
    const cancel = `/api/v1/connectors/advanced/waiters/${member.waiterId}/cancel`;
    const body = { requestId: member.requestId };
    expect((await f.ben.request("POST", cancel, body)).status).toBe(404);
    expect((await f.ana.request("POST", cancel, {})).status).toBe(400);
    expect((await f.ana.request("POST", cancel, body)).status).toBe(204);
    expect(await view()).toMatchObject({ widget: "waiting_admin", state: "cancelled" });
  } finally {
    await f.stop();
  }
}, 60000);

it("hides persisted sign-in when the operator disables the provider and allows withdrawal", async () => {
  const s = await startAdvancedStack();
  const f = await startConnectFixture({}, s);
  const core = s.stack.built.core;
  const { composioBaseUrl } = core.env;
  try {
    for (const service of ["Gmail", "Slack"]) {
      const event = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: `conecta ${service}` });
      expect((await f.connect(event, { service, for: { kind: "me" } })).body).toMatchObject({
        card: "waiting_admin",
      });
    }
    const [first, second] = await f.cardsIn(f.novaDm, "connect");
    if (!first || !second) throw new Error("Expected two pending cards");
    const view = async (id: string) => (await ok(f.readCard(f.ana, id))).connect;
    const member = await view(first.message_id);
    const waiting = await view(second.message_id);
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    await createAdvancedJobs(core).wake({
      organizationId: s.orgA,
      userId: f.anaId,
      waiterId: member.waiterId,
    });
    expect(await view(first.message_id)).toMatchObject({ widget: "sign_in" });
    expect(await view(second.message_id)).toMatchObject({ widget: "sign_in" });
    Object.assign(core.env, { composioBaseUrl: null });
    expect((await view(first.message_id))?.widget).not.toBe("sign_in");
    expect(await view(second.message_id)).toMatchObject({ widget: "waiting_admin", state: "idle" });
    await ok(
      f.ana.request("POST", `/api/v1/connectors/advanced/waiters/${waiting.waiterId}/cancel`, {
        requestId: waiting.requestId,
      }),
      204,
    );
  } finally {
    Object.assign(core.env, { composioBaseUrl });
    await f.stop();
  }
}, 60000);

it("leaves the prior answer untouched when advanced connections are disabled for this installation", async () => {
  const f = await startConnectFixture({ OCW_COMPOSIO_BASE_URL: "off" });
  try {
    const event = await f.turnOf(f.ana, f.novaDm, f.novaId);
    expect((await f.connect(event, { service: "Gmail", for: { kind: "me" } })).body).toEqual({
      ok: true,
      outcome: "advanced_not_yet",
      service: "Gmail",
    });
    expect((await f.s.su.query("select id from app.advanced_connection_requests")).rowCount).toBe(0);
    expect(
      (await f.s.su.query("select id from app.mcp_servers where connection_provider is not null")).rowCount,
    ).toBe(0);
  } finally {
    await f.stop();
  }
}, 60000);

it("uses a newly registered Microsoft 365 app before an existing advanced Outlook server", async () => {
  const s = await startAdvancedStack();
  const f = await startConnectFixture({}, s);
  try {
    const ask = async () =>
      f.connect(await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Outlook" }), {
        service: "Outlook",
        for: { kind: "me" },
      });
    expect((await ask()).body).toMatchObject({ card: "waiting_admin" });
    const company = await f.registerService("Microsoft 365");
    expect((await ask()).body).toMatchObject({ card: "sign_in", service: "Outlook" });
    expect(await f.requests()).toEqual(
      expect.arrayContaining([expect.objectContaining({ widget: "sign_in", server_id: company.id })]),
    );
  } finally {
    await f.stop();
  }
}, 60000);

it("a second Gmail request before enabling keeps just one live waiter", async () => {
  const s = await startAdvancedStack();
  const f = await startConnectFixture({}, s);
  try {
    for (let i = 0; i < 2; i++) {
      const answer = await f.connect(await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Gmail" }), {
        service: "Gmail",
        for: { kind: "me" },
      });
      expect(answer.body).toMatchObject({ card: "waiting_admin" });
    }
    expect(
      (await s.su.query("select id from app.advanced_connection_waiters where status='waiting'")).rowCount,
    ).toBe(1);
    const rows = await f.requests();
    expect(rows.map((r) => r.state).sort()).toEqual(["cancelled", "idle"]);
    const current = rows.find((r) => r.state === "idle");
    expect((await ok(f.readCard(f.ana, current?.card_message_id))).connect).toMatchObject({
      state: "idle",
      widget: "waiting_admin",
    });
  } finally {
    await f.stop();
  }
}, 60000);
