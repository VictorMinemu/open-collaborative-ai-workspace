import { expect, it } from "vitest";
import {
  completeHostedSignIn,
  createAdvancedJobs,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../../testing-advanced";
import { startConnectFixture } from "../../../testing-connect";
import { ok } from "../../../testing-connectors";
import { ensureProviderServer } from "./servers";

for (const mode of ["enabled", "waiting", "immediate"]) {
  const enabled = mode === "enabled";
  it(`signs in from the original Gmail request ${mode}`, async () => {
    const s = await startAdvancedStack();
    const f = await startConnectFixture({}, s);
    try {
      if (enabled) await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
      const ask = async () =>
        f.connect(await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Gmail" }), {
          service: "Gmail",
          for: { kind: "me" },
          language: "es",
        });
      const result = await ask();
      expect(result.body, JSON.stringify(result.body)).toMatchObject({
        ok: true,
        card: enabled ? "sign_in" : "waiting_admin",
      });
      const [card] = await f.cardsIn(f.novaDm, "connect");
      const id = card?.message_id;
      const view = async () => (await ok(f.ana.request("GET", `/api/v1/cards/${id}`))).connect;
      if (!enabled) {
        const { waiterId } = await view();
        await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
        expect(await view()).toMatchObject({ widget: "sign_in", advancedOn: true });
        if (mode === "waiting")
          await createAdvancedJobs(s.stack.built.core).wake({
            organizationId: s.orgA,
            userId: f.anaId,
            waiterId,
          });
      }
      expect(await view()).toMatchObject({ widget: "sign_in", state: "idle", advancedOn: true });
      const link = await f.signInViaCard(f.ana, id);
      const res = await completeHostedSignIn(s, link, f.ana);
      expect(res.location).toContain(f.novaDm);
      expect(await view()).toMatchObject({ widget: "receipt", state: "done" });
      const events = await s.su.query(
        "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2",
        [`cell:${s.orgA}`, id],
      );
      expect(events.rows).toHaveLength(1);
      expect(events.rows[0]?.payload.cardAction).toMatchObject({
        kind: "connect",
        outcome: "approved",
        connected: { service: "Gmail" },
      });
      expect(
        (
          await s.su.query("select user_id,agent_id,conversation_id from app.agent_turns where event_id=$1", [
            events.rows[0]?.payload.eventId,
          ])
        ).rows,
      ).toEqual([{ user_id: f.anaId, agent_id: f.novaId, conversation_id: f.novaDm }]);
      expect((await ask()).body).toMatchObject({ ok: true, outcome: "already_connected" });
    } finally {
      await s.stop();
    }
  }, 60000);
}

it("turns on advanced connections from an admin's own request, then retries a cancelled sign-in", async () => {
  const s = await startAdvancedStack();
  const f = await startConnectFixture({}, s);
  try {
    const admin = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Orion" }));
    const event = await f.turnOf(s.victor, admin.dmId, admin.agent.id);
    const result = await f.connect(event, { service: "Outlook", for: { kind: "me" }, language: "es" });
    expect(result.body).toMatchObject({ ok: true, card: "turn_on", service: "Outlook" });
    expect((await s.su.query("select id from app.advanced_connection_waiters")).rowCount).toBe(0);
    const [card] = await f.cardsIn(admin.dmId, "connect");
    const id = card?.message_id;
    const view = async () => (await ok(f.readCard(s.victor, id))).connect;
    expect(await view()).toMatchObject({ widget: "turn_on", services: ["Outlook"], state: "idle" });
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    const ready = await view();
    expect(ready).toMatchObject({ widget: "sign_in", advancedOn: true });
    expect((await f.tap(f.ana, ready.requestId, ready.actionHash)).status).toBe(404);
    expect((await f.tap(s.victor, ready.requestId, "0".repeat(64))).status).toBe(409);
    const denied = await completeHostedSignIn(s, await f.signInViaCard(s.victor, id), s.victor, "deny");
    expect(denied.location).toContain(admin.dmId);
    expect(await view()).toMatchObject({ state: "failed", error: { code: "vendor_cancel" } });
    expect((await s.su.query("select id from app.connector_accounts where method='provider'")).rowCount).toBe(
      0,
    );
    const success = await completeHostedSignIn(s, await f.signInViaCard(s.victor, id), s.victor);
    expect(success.location).toContain(admin.dmId);
    expect(await view()).toMatchObject({ widget: "receipt", state: "done" });
  } finally {
    await f.stop();
  }
}, 60000);

for (const decision of ["allow", "deny"] as const) {
  it(`ignores an abandoned hosted ${decision} after a new attempt starts`, async () => {
    const s = await startAdvancedStack();
    const f = await startConnectFixture({}, s);
    try {
      await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
      await f.connect(await f.turnOf(f.ana, f.novaDm, f.novaId), { service: "Gmail", for: { kind: "me" } });
      const [card] = await f.cardsIn(f.novaDm, "connect");
      const id = card?.message_id;
      const view = async () => (await ok(f.readCard(f.ana, id))).connect;
      const old = await f.signInViaCard(f.ana, id);
      await s.su.query(
        "update app.connect_requests set updated_at=updated_at-interval '11 minutes' where id=$1",
        [(await view()).requestId],
      );
      const fresh = await f.signInViaCard(f.ana, id);
      await completeHostedSignIn(s, old, f.ana, decision);
      expect(await view()).toMatchObject({ state: "pending" });
      expect(
        (await s.su.query("select id from app.connector_accounts where method='provider'")).rowCount,
      ).toBe(0);
      await completeHostedSignIn(s, fresh, f.ana);
      expect(await view()).toMatchObject({ state: "done", widget: "receipt" });
    } finally {
      await f.stop();
    }
  }, 60000);
}

it("undoes a shared hosted account and offers a fresh hosted sign-in", async () => {
  const s = await startAdvancedStack();
  const f = await startConnectFixture({}, s);
  try {
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    const admin = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Orion" }));
    const core = s.stack.built.core;
    const serverId = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      ensureProviderServer(tx, core, { toolkit: "gmail", name: "Gmail", actorUserId: s.victorId }),
    );
    await ok(
      s.victor.request("PUT", `/api/v1/mcp-servers/${serverId}/audience`, {
        kind: "user",
        userId: s.victorId,
      }),
    );
    const restrictions = async () =>
      (await s.su.query("select kind from app.mcp_server_audiences where server_id=$1", [serverId])).rows;
    const res = await f.connect(await f.turnOf(s.victor, admin.dmId, admin.agent.id), {
      service: "Gmail",
      account: "office",
      for: { kind: "company" },
    });
    expect(res.body).toMatchObject({ card: "sign_in" });
    const [card] = await f.cardsIn(admin.dmId, "connect");
    const id = card?.message_id;
    const view = async () => (await ok(f.readCard(s.victor, id))).connect;
    const link = await f.signInViaCard(s.victor, id);
    expect(await restrictions()).toEqual([{ kind: "user" }]);
    await completeHostedSignIn(s, link, s.victor);
    expect(await restrictions()).toEqual([]);
    const receipt = await view();
    expect(receipt.undo).toMatchObject({ undoHash: expect.any(String) });
    const path = `/api/v1/connect/${receipt.requestId}`;
    await ok(s.victor.request("POST", `${path}/undo`, { undoHash: receipt.undo.undoHash }));
    expect((await s.su.query("select id from app.connector_accounts where method='provider'")).rowCount).toBe(
      0,
    );
    expect(
      (
        await s.su.query(
          "select result,metadata from app.audit_events where action='connector.provider_revocation'",
        )
      ).rows,
    ).toMatchObject([{ result: "success", metadata: { serverId, outcome: "revoked" } }]);
    await ok(s.victor.request("POST", `${path}/connect-again`, { actionHash: (await view()).actionHash }));
    expect(await view()).toMatchObject({ widget: "sign_in", advancedOn: true });
    await completeHostedSignIn(s, await f.signInViaCard(s.victor, id), s.victor);
    expect(await view()).toMatchObject({ state: "done", widget: "receipt" });
  } finally {
    await f.stop();
  }
}, 60000);

it("refuses hosted consent when the asker loses permission after the tap", async () => {
  const s = await startAdvancedStack();
  const f = await startConnectFixture({}, s);
  try {
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    const result = await f.connect(await f.turnOf(f.ana, f.novaDm, f.novaId), {
      service: "Gmail",
      for: { kind: "me" },
    });
    expect(result.body).toMatchObject({ card: "sign_in" });
    const [card] = await f.cardsIn(f.novaDm, "connect");
    const id = card?.message_id;
    const link = await f.signInViaCard(f.ana, id);
    await s.su.query(
      "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'user', $2, 'connector.connect', 'deny')",
      [s.orgA, f.anaId],
    );
    await completeHostedSignIn(s, link, f.ana);
    expect((await ok(f.readCard(f.ana, id))).connect).toMatchObject({
      state: "failed",
      error: { code: "not_allowed" },
    });
    expect((await s.su.query("select id from app.connector_accounts where method='provider'")).rowCount).toBe(
      0,
    );
    expect(
      (
        await s.su.query(
          "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2",
          [`cell:${s.orgA}`, id],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.stop();
  }
}, 60000);
