import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type ConnectFixture, seedSharedZendesk, startConnectFixture } from "../../testing-connect";
import {
  assertNoGlobalFetch,
  auditRows,
  insertConnectorAccount,
  type Json,
  ok,
  type Res,
} from "../../testing-connectors";

/**
 * 07.41-16 (D-03, R-03, R-04; CC-12; T-07.41-16-01 … -05): the decision routes of confirm cards and receipts, under
 * `/api/v1/connect/:requestId/…`.
 * - `confirm {actionHash}`: applies exactly the change the card showed, re-decided at the tap through 07.40's writers,
 *   once; the card becomes the receipt (Undo for a grant or revoke, Connect again for a disconnect) and the bot hears one
 *   card action.
 * - `cancel {actionHash}`: nothing changes, the card says so; no card action.
 * - `undo {undoHash}`: reverses only that person's own fresh change, within 24 hours, once; a change made since by
 *   someone else refuses `changed_since`.
 * - `connect-again {actionHash}`: a disconnect (or an undone connect) receipt turns back into the sign-in widget with
 *   the old label and audience, after station 2 is decided again.
 *
 * Cast (organization A): Víctor (admin). Ana leads Ops (so she may share with Soporte and Ventas, both under Ops); Ben
 * and Alex are in Soporte, Sam in Ventas. Eve is in organization B. Each case seeds its own shared Zendesk key account,
 * so no case depends on another's change.
 *
 * Real PostgreSQL + Redis; the fake OAuth-protected MCP server in-process (Notion), reached only through egress.
 */

let f: ConnectFixture;
const unit = { ops: "", soporte: "", ventas: "" };
let notion: Json;

const post = (who: TestClient, requestId: string, action: string, body: Json): Promise<Res> =>
  who.request("POST", `/api/v1/connect/${requestId}/${action}`, body);
const requestRow = async (id: string) =>
  (await f.s.su.query("select * from app.connect_requests where id = $1", [id])).rows[0] as Json;
const cardRow = async (messageId: string) =>
  (
    await f.s.su.query("select status, status_label from app.message_cards where message_id = $1", [
      messageId,
    ])
  ).rows[0] as Json;
const viewOf = async (who: TestClient, messageId: string) =>
  (await ok(f.readCard(who, messageId))).connect as Json;
const audienceOf = async (accountId: string) =>
  (
    await f.s.su.query(
      "select kind || ':' || target_id as k from app.connector_account_audiences where account_id = $1 order by 1",
      [accountId],
    )
  ).rows.map((r) => r.k as string);
const accountExists = async (accountId: string) =>
  (await f.s.su.query("select 1 from app.connector_accounts where id = $1", [accountId])).rows.length === 1;
const decidedAudits = async (requestId: string) =>
  (await auditRows(f.s, f.s.orgA, ["connector.connect_decided"])).filter(
    (a) => a.metadata?.requestId === requestId,
  );
const changeAudits = async (accountId: string) =>
  (
    await auditRows(f.s, f.s.orgA, [
      "connector.account_audience_changed",
      "connector.account_access_revoked",
      "connector.account_disconnected",
      "connector.disconnected",
    ])
  ).filter((a) => a.resource_id === accountId);
const cardActionsOf = async (messageId: string) =>
  (
    await f.s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $2 order by seq",
      [`cell:${f.s.orgA}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);

/** Inserts deny rules for `fn`'s duration (the resolver reads rules on every decision). */
async function withDenies(rows: Array<{ userId: string; permission: string }>, fn: () => Promise<void>) {
  const ids: string[] = [];
  try {
    for (const r of rows) {
      const res = await f.s.su.query(
        `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
         values ($1, null, 'user', $2, $3, 'deny') returning id`,
        [f.s.orgA, r.userId, r.permission],
      );
      ids.push(res.rows[0].id as string);
    }
    await fn();
  } finally {
    if (ids.length > 0)
      await f.s.su.query("delete from app.permission_rules where id = any($1::uuid[])", [ids]);
  }
}

/** A fresh shared Zendesk account named `label` for `unitIds` (created by the admin). */
async function seed(label: string, unitIds: string[]): Promise<Json> {
  return (await seedSharedZendesk(f, { label, audience: { kind: "units", unitIds } })).account;
}

/** Ana asks Nova for `body` (ocw_connections) in a fresh turn: the new confirm card's request row. */
async function confirmCard(body: Json): Promise<Json> {
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, {
    text: `cambia el acceso ${randomUUID().slice(0, 6)}`,
  });
  const res = await f.connections(ev, { service: "Zendesk", ...body });
  expect(res.body, JSON.stringify(res.body)).toMatchObject({
    ok: true,
    outcome: "card_posted",
    card: "confirm",
  });
  const row = (await f.requests()).find((r) => r.turn_event_id === ev.eventId) as Json;
  expect(row, "the new confirm request").toMatchObject({ widget: "confirm", state: "idle" });
  return row;
}

const grantVentas = (label: string) =>
  confirmCard({ action: "grant", account: label, for: { kind: "teams", names: ["Ventas"] } });
const revokeVentas = (label: string) =>
  confirmCard({ action: "revoke", account: label, for: { kind: "teams", names: ["Ventas"] } });

/** Confirms `row` as Ana and expects 200 `{ok: true}`. */
async function confirm(row: Json): Promise<void> {
  const res = await post(f.ana, row.id, "confirm", { actionHash: row.action_hash });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toEqual({ ok: true });
}

beforeAll(async () => {
  f = await startConnectFixture();
  notion = await f.registerService("Notion");
  const mk = async (kind: string, name: string, parentId: string | null) =>
    (await ok(f.s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  unit.ops = await mk("department", "Ops", null);
  unit.soporte = await mk("team", "Soporte", unit.ops);
  unit.ventas = await mk("team", "Ventas", unit.ops);
  await f.s.su.query("update app.org_members set role = 'lead' where organization_id = $1 and user_id = $2", [
    f.s.orgA,
    f.anaId,
  ]);
  await ok(
    f.s.victor.request("POST", `/api/v1/units/${unit.ops}/members`, { userId: f.anaId, role: "lead" }),
  );
  for (const [unitId, userId] of [
    [unit.soporte, f.benId],
    [unit.soporte, f.s.alexId],
    [unit.ventas, f.s.samId],
  ] as const) {
    await ok(f.s.victor.request("POST", `/api/v1/units/${unitId}/members`, { userId, role: "member" }));
  }
}, 240_000);

beforeEach(async () => {
  // Many decisions by one person in one file: forget the per-person minute buckets between cases.
  const redis = f.s.stack.built.core.bus.pub;
  const keys = await redis.keys("ocw:rl:*connect-*");
  for (const key of keys) await redis.del(key);
});

afterEach(() => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
});

afterAll(async () => {
  await f?.stop();
});

describe("confirm applies exactly the change the card showed, once", () => {
  it("Ana confirms the grant: Ventas is added through 07.40, the receipt offers Undo, one audit, one card action", async () => {
    const account = await seed("grant@", [unit.soporte]);
    const row = await grantVentas("grant@");
    const before = await changeAudits(account.id);
    const t0 = Date.now();
    await confirm(row);

    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`, `unit:${unit.ventas}`].sort());
    const after = await requestRow(row.id);
    expect(after).toMatchObject({
      widget: "receipt",
      state: "done",
      station: 8,
      outcome: "granted",
      account_id: account.id,
      expires_at: null,
      result_code: null,
      action_hash: row.action_hash,
    });
    expect(after.undo_hash).toMatch(/^[0-9a-f]{64}$/u);
    const until = new Date(after.undo_until).getTime();
    expect(until).toBeGreaterThanOrEqual(t0 + 24 * 3600_000 - 5_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 24 * 3600_000 + 5_000);
    // What was applied is kept with the change, so Undo reverses exactly that.
    expect(after.change).toMatchObject({ kind: "grant", applied: { version: expect.any(String) } });

    expect((await cardRow(row.card_message_id)).status).toBe("succeeded");
    const view = await viewOf(f.ana, row.card_message_id);
    expect(view).toMatchObject({
      viewerIsAsker: true,
      widget: "receipt",
      state: "done",
      outcome: "granted",
      label: "grant@",
      // The receipt names who was added ("Ventas can now use grant@"), not everyone who uses it after.
      audience: { kind: "teams", names: ["Ventas"] },
      undo: { undoHash: after.undo_hash },
      connectAgain: false,
    });

    // 07.40's own audit is the record of the change; ours records the decision, ids and codes only.
    const changes = await changeAudits(account.id);
    expect(changes.length - before.length).toBe(1);
    expect(changes.at(-1)?.action).toBe("connector.account_audience_changed");
    const audits = await decidedAudits(row.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.user_id).toBe(f.anaId);
    expect(audits[0]?.metadata).toEqual({ requestId: row.id, widget: "confirm", decision: "confirmed" });

    const actions = await cardActionsOf(row.card_message_id);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.cardAction).toMatchObject({ kind: "connect", outcome: "approved" });
    expect(actions[0]?.message.author.id).toBe(f.anaId);

    // A second confirm answers 409 and changes nothing.
    const again = await post(f.ana, row.id, "confirm", { actionHash: row.action_hash });
    expect(again.status).toBe(409);
    expect(again.body?.error?.code).toBe("card_not_decidable");
    expect((await changeAudits(account.id)).length - before.length).toBe(1);
    expect(await decidedAudits(row.id)).toHaveLength(1);
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(1);
  });

  it("a stale hash answers 409; Ben, another organization and an unknown id answer 404; nothing changes", async () => {
    const account = await seed("guard@", [unit.soporte]);
    const row = await grantVentas("guard@");
    const stale = await post(f.ana, row.id, "confirm", { actionHash: "0".repeat(64) });
    expect(stale.status).toBe(409);
    expect(stale.body?.error?.code).toBe("card_not_decidable");
    for (const who of [f.ben, f.s.eve]) {
      for (const action of ["confirm", "cancel"]) {
        const res = await post(who, row.id, action, { actionHash: row.action_hash });
        expect(res.status, `${action} ${JSON.stringify(res.body)}`).toBe(404);
        expect(res.body?.error?.code).toBe("card_not_found");
      }
    }
    expect((await post(f.ana, randomUUID(), "confirm", { actionHash: row.action_hash })).status).toBe(404);
    expect((await post(f.ana, row.id, "confirm", { actionHash: "not-a-hash" })).status).toBe(400);
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    expect(await requestRow(row.id)).toMatchObject({ widget: "confirm", state: "idle" });
    expect(await decidedAudits(row.id)).toHaveLength(0);
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(0);
  });

  it("after 30 minutes the confirmation is expired: 409 and the card shows expired", async () => {
    const account = await seed("late@", [unit.soporte]);
    const row = await grantVentas("late@");
    await f.s.su.query(
      "update app.connect_requests set expires_at = now() - interval '1 minute' where id = $1",
      [row.id],
    );
    const res = await post(f.ana, row.id, "confirm", { actionHash: row.action_hash });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("card_expired");
    expect(await requestRow(row.id)).toMatchObject({ state: "expired" });
    expect((await cardRow(row.card_message_id)).status).toBe("cancelled");
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({ state: "expired" });
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
  });

  it("a right lost between the post and the tap: 403 with 07.40's code, the card fails, nothing changes", async () => {
    const account = await seed("lost@", [unit.soporte]);
    const row = await grantVentas("lost@");
    const before = await changeAudits(account.id);
    await withDenies([{ userId: f.anaId, permission: "connector.share" }], async () => {
      const res = await post(f.ana, row.id, "confirm", { actionHash: row.action_hash });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body?.error?.code).toBe("audience_not_allowed");
    });
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    expect(await changeAudits(account.id)).toEqual(before);
    expect(await requestRow(row.id)).toMatchObject({
      widget: "confirm",
      state: "failed",
      result_code: "not_allowed",
    });
    expect((await cardRow(row.card_message_id)).status).toBe("failed");
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      widget: "confirm",
      state: "failed",
      error: { code: "not_allowed", retryable: false },
    });
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(0);
    const audits = await decidedAudits(row.id);
    expect(audits.map((a) => a.metadata)).toEqual([
      { requestId: row.id, widget: "confirm", decision: "refused", code: "audience_not_allowed" },
    ]);
  });

  it("Cancel changes nothing and says so: one audit, no card action", async () => {
    const account = await seed("cancel@", [unit.soporte]);
    const row = await grantVentas("cancel@");
    const res = await post(f.ana, row.id, "cancel", { actionHash: row.action_hash });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    expect(await requestRow(row.id)).toMatchObject({
      widget: "confirm",
      state: "cancelled",
      undo_hash: null,
    });
    expect((await cardRow(row.card_message_id)).status).toBe("cancelled");
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({ widget: "confirm", state: "cancelled" });
    expect((await decidedAudits(row.id)).map((a) => a.metadata)).toEqual([
      { requestId: row.id, widget: "confirm", decision: "cancelled" },
    ]);
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(0);
    // A cancelled card can be neither cancelled again nor confirmed.
    for (const action of ["cancel", "confirm"]) {
      const again = await post(f.ana, row.id, action, { actionHash: row.action_hash });
      expect(again.status).toBe(409);
    }
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
  });

  it("07.41 review HI-01: marks the asking turn gained after the card carry into the confirmed turn", async () => {
    await seed("marks@", [unit.soporte]);
    const row = await grantVentas("marks@");
    expect(row.tainted).toBe(false);
    await f.s.su.query(
      "update app.agent_turns set tainted = true, member_data = true, session_output_read = true where event_id = $1",
      [row.turn_event_id],
    );
    await confirm(row);
    const actions = await cardActionsOf(row.card_message_id);
    expect(actions).toHaveLength(1);
    const [turn] = (
      await f.s.su.query(
        "select tainted, member_data, session_output_read from app.agent_turns where event_id = $1",
        [actions[0]?.eventId],
      )
    ).rows as Json[];
    expect(turn).toEqual({ tainted: true, member_data: true, session_output_read: true });
  });

  it("Revoke confirm removes Ventas through 07.40 and offers Undo", async () => {
    const account = await seed("revoke@", [unit.soporte, unit.ventas]);
    const row = await revokeVentas("revoke@");
    await confirm(row);
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    const changes = await changeAudits(account.id);
    expect(changes.map((a) => a.action)).toEqual(["connector.account_access_revoked"]);
    expect(changes[0]?.metadata).toMatchObject({ kind: "unit", targetId: unit.ventas });
    expect(await requestRow(row.id)).toMatchObject({ widget: "receipt", state: "done", outcome: "revoked" });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      outcome: "revoked",
      // The receipt names who was removed ("Ventas no longer uses revoke@").
      audience: { kind: "teams", names: ["Ventas"] },
      undo: { undoHash: expect.any(String) },
      connectAgain: false,
    });
  });

  it("Disconnect confirm disconnects the shared account; its receipt offers Connect again, never Undo (R-04)", async () => {
    const account = await seed("bye@", [unit.soporte]);
    const row = await confirmCard({ action: "disconnect", account: "bye@" });
    await confirm(row);
    expect(await accountExists(account.id)).toBe(false);
    expect((await changeAudits(account.id)).map((a) => a.action)).toEqual(["connector.account_disconnected"]);
    const after = await requestRow(row.id);
    expect(after).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "disconnected",
      undo_hash: null,
      undo_until: null,
    });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      outcome: "disconnected",
      undo: null,
      connectAgain: true,
    });
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(1);
    // Undo is refused on a disconnect receipt, whatever is sent.
    const undo = await post(f.ana, row.id, "undo", { undoHash: "a".repeat(64) });
    expect(undo.status).toBe(409);
    expect(undo.body?.error?.code).toBe("card_not_decidable");
  });

  it("Ana disconnects her own personal account through 07.40's member removal", async () => {
    const zendesk = (
      await seedSharedZendesk(f, { label: "own-seed@", audience: { kind: "units", unitIds: [unit.soporte] } })
    ).server;
    const mine = await insertConnectorAccount(f.s.su, {
      organization_id: f.s.orgA,
      server_id: zendesk.id,
      custody: "member",
      owner_user_id: f.anaId,
      label: "mine",
    });
    const row = await confirmCard({ action: "disconnect", account: "mine" });
    await confirm(row);
    expect(await accountExists(mine.id)).toBe(false);
    expect((await changeAudits(mine.id)).map((a) => a.action)).toEqual(["connector.disconnected"]);
    expect(await requestRow(row.id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "disconnected",
    });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({ undo: null, connectAgain: true });
    expect((await decidedAudits(row.id)).map((a) => a.metadata)).toEqual([
      { requestId: row.id, widget: "confirm", decision: "confirmed" },
    ]);
  });
});

/** Ana's view of the receipt `row` turned into, with its Undo hash. */
async function undoHashOf(row: Json): Promise<string> {
  const view = await viewOf(f.ana, row.card_message_id);
  expect(view, "a receipt offering Undo").toMatchObject({
    widget: "receipt",
    undo: { undoHash: expect.any(String) },
  });
  return view.undo.undoHash as string;
}

describe("Undo reverses only that person's own fresh change, once, within 24 hours", () => {
  it("Undo of a grant removes exactly the targets it added; a second Undo answers 409", async () => {
    const account = await seed("undo-grant@", [unit.soporte]);
    const row = await grantVentas("undo-grant@");
    await confirm(row);
    const undoHash = await undoHashOf(row);
    const before = await changeAudits(account.id);

    const res = await post(f.ana, row.id, "undo", { undoHash });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    const changes = (await changeAudits(account.id)).slice(before.length);
    expect(changes.map((a) => a.action)).toEqual(["connector.account_access_revoked"]);
    expect(changes[0]?.metadata).toMatchObject({ kind: "unit", targetId: unit.ventas });
    expect(await requestRow(row.id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "undone",
      undo_hash: null,
      undo_until: null,
    });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      outcome: "undone",
      audience: { kind: "teams", names: ["Soporte"] },
      undo: null,
      connectAgain: false,
    });
    expect((await decidedAudits(row.id)).map((a) => a.metadata)).toEqual([
      { requestId: row.id, widget: "confirm", decision: "confirmed" },
      { requestId: row.id, widget: "receipt", decision: "undone" },
    ]);

    const again = await post(f.ana, row.id, "undo", { undoHash });
    expect(again.status).toBe(409);
    expect(again.body?.error?.code).toBe("card_not_decidable");
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    expect(await decidedAudits(row.id)).toHaveLength(2);
    // Connect again belongs to a disconnect: a grant's receipt answers 409.
    const reconnect = await post(f.ana, row.id, "connect-again", { actionHash: row.action_hash });
    expect(reconnect.status).toBe(409);
    expect(reconnect.body?.error?.code).toBe("card_not_decidable");
  });

  it("Undo of a revoke re-adds exactly the removed targets, only while Ana may still share them (403 otherwise)", async () => {
    const account = await seed("undo-revoke@", [unit.soporte, unit.ventas]);
    const row = await revokeVentas("undo-revoke@");
    await confirm(row);
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    const undoHash = await undoHashOf(row);

    await withDenies([{ userId: f.anaId, permission: "connector.share" }], async () => {
      const res = await post(f.ana, row.id, "undo", { undoHash });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body?.error?.code).toBe("audience_not_allowed");
    });
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`]);
    expect(await requestRow(row.id)).toMatchObject({ outcome: "revoked", undo_hash: undoHash });

    const res = await post(f.ana, row.id, "undo", { undoHash });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`, `unit:${unit.ventas}`].sort());
    expect(await requestRow(row.id)).toMatchObject({ outcome: "undone", undo_hash: null });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      outcome: "undone",
      audience: { kind: "teams", names: ["Soporte", "Ventas"] },
      undo: null,
    });
    expect((await decidedAudits(row.id)).map((a) => a.metadata.decision)).toEqual([
      "confirmed",
      "refused",
      "undone",
    ]);
  });

  it("Undo after 24 hours answers 409 and the view no longer offers it", async () => {
    const account = await seed("undo-late@", [unit.soporte]);
    const row = await grantVentas("undo-late@");
    await confirm(row);
    const undoHash = await undoHashOf(row);
    await f.s.su.query(
      "update app.connect_requests set undo_until = now() - interval '1 minute' where id = $1",
      [row.id],
    );
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({ outcome: "granted", undo: null });
    const res = await post(f.ana, row.id, "undo", { undoHash });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("undo_expired");
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`, `unit:${unit.ventas}`].sort());
    expect(await requestRow(row.id)).toMatchObject({ outcome: "granted" });
  });

  it("another person's edit since answers 409 changed_since: nothing changes and Undo disappears", async () => {
    const account = await seed("undo-changed@", [unit.soporte]);
    const row = await grantVentas("undo-changed@");
    await confirm(row);
    const undoHash = await undoHashOf(row);
    // Víctor (admin) removes Soporte on the Connections page.
    await ok(
      f.s.victor.request("DELETE", `/api/v1/connector-accounts/${account.id}/audience/unit/${unit.soporte}`),
    );
    const before = await changeAudits(account.id);

    const res = await post(f.ana, row.id, "undo", { undoHash });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("changed_since");
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.ventas}`]);
    expect(await changeAudits(account.id)).toEqual(before);
    expect(await requestRow(row.id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "granted",
      undo_hash: null,
      result_code: "not_allowed",
    });
    // The asker's card says why: the existing "no longer allowed" line, final.
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      outcome: "granted",
      undo: null,
      error: { code: "not_allowed", retryable: false },
    });
    expect((await decidedAudits(row.id)).at(-1)?.metadata).toEqual({
      requestId: row.id,
      widget: "receipt",
      decision: "refused",
      code: "changed_since",
    });
    // The hash is gone: a retry is not decidable.
    expect((await post(f.ana, row.id, "undo", { undoHash })).status).toBe(409);
  });

  it("Ben, another organization and an unknown id answer 404 to Undo and Connect again; nothing changes", async () => {
    const account = await seed("undo-guard@", [unit.soporte]);
    const row = await grantVentas("undo-guard@");
    await confirm(row);
    const undoHash = await undoHashOf(row);
    for (const who of [f.ben, f.s.eve]) {
      expect((await post(who, row.id, "undo", { undoHash })).status).toBe(404);
      expect((await post(who, row.id, "connect-again", { actionHash: row.action_hash })).status).toBe(404);
    }
    expect((await post(f.ana, randomUUID(), "undo", { undoHash })).status).toBe(404);
    expect((await post(f.ana, row.id, "undo", { undoHash: "0".repeat(64) })).status).toBe(409);
    expect((await post(f.ana, row.id, "undo", { undoHash: "nope" })).status).toBe(400);
    expect(await audienceOf(account.id)).toEqual([`unit:${unit.soporte}`, `unit:${unit.ventas}`].sort());
    expect(await requestRow(row.id)).toMatchObject({ outcome: "granted", undo_hash: undoHash });
  });
});

describe("Connect again: a disconnect (or an undone connect) becomes the sign-in again", () => {
  it("Undo of a connect removes that account; Connect again turns the card into the sign-in with the old label", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Notion" });
    // Ana leads Ops: "mi Notion" says who it is for (07.41-18: a lead who does not say is asked "Who is it for?").
    const asked = await f.connect(ev, { service: "Notion", for: { kind: "me" } });
    expect(asked.body, JSON.stringify(asked.body)).toMatchObject({ ok: true, card: "sign_in" });
    const row = (await f.requests()).find((r) => r.turn_event_id === ev.eventId) as Json;
    const authorizeUrl = await f.signInViaCard(f.ana, row.card_message_id);
    expect((await f.finishSignIn(f.ana, authorizeUrl)).status).toBe(302);

    const connected = await requestRow(row.id);
    expect(connected).toMatchObject({ widget: "receipt", state: "done", outcome: "connected" });
    expect(connected.undo_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(new Date(connected.undo_until).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const accountId = connected.account_id as string;
    expect(await accountExists(accountId)).toBe(true);
    const undoHash = await undoHashOf(row);

    const res = await post(f.ana, row.id, "undo", { undoHash });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await accountExists(accountId)).toBe(false);
    expect((await changeAudits(accountId)).map((a) => a.action)).toEqual(["connector.disconnected"]);
    expect(await requestRow(row.id)).toMatchObject({ outcome: "undone", undo_hash: null });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      widget: "receipt",
      outcome: "undone",
      undo: null,
      connectAgain: true,
    });
    expect((await post(f.ana, row.id, "undo", { undoHash })).status).toBe(409);

    // Connect again: the same card, the sign-in widget, the old label and audience, a fresh hash.
    const stale = await post(f.ana, row.id, "connect-again", { actionHash: "0".repeat(64) });
    expect(stale.status).toBe(409);
    const again = await post(f.ana, row.id, "connect-again", { actionHash: row.action_hash });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toEqual({ ok: true });
    const back = await requestRow(row.id);
    expect(back).toMatchObject({
      widget: "sign_in",
      state: "idle",
      station: 6,
      server_id: notion.id,
      label: row.label,
      audience: { kind: "owner" },
      outcome: null,
      undo_hash: null,
      undo_until: null,
      account_id: null,
    });
    expect(back.action_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(back.action_hash).not.toBe(row.action_hash);
    expect(new Date(back.expires_at).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect((await cardRow(row.card_message_id)).status).toBe("pending");
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      widget: "sign_in",
      state: "idle",
      actionHash: back.action_hash,
      audience: { kind: "me" },
    });
    expect((await decidedAudits(row.id)).map((a) => a.metadata)).toEqual([
      { requestId: row.id, widget: "sign_in", decision: "started" },
      { requestId: row.id, widget: "receipt", decision: "undone" },
      { requestId: row.id, widget: "receipt", decision: "connect_again" },
    ]);
    // A second Connect again answers 409; the next tap is the sign-in itself.
    expect((await post(f.ana, row.id, "connect-again", { actionHash: row.action_hash })).status).toBe(409);
    const url = await f.signInViaCard(f.ana, row.card_message_id);
    expect(new URL(url).pathname).toContain("/mcp-oauth/");
  });

  it("after a disconnect, Connect again restores the sign-in with the old label and audience, decided again", async () => {
    await seed("again@", [unit.soporte]);
    const row = await confirmCard({ action: "disconnect", account: "again@" });
    await confirm(row);
    const receipt = await viewOf(f.ana, row.card_message_id);
    expect(receipt).toMatchObject({ outcome: "disconnected", connectAgain: true, undo: null });

    // Station 2 again: without the right to share with Soporte, nothing changes.
    await withDenies([{ userId: f.anaId, permission: "connector.share" }], async () => {
      const res = await post(f.ana, row.id, "connect-again", { actionHash: receipt.actionHash });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body?.error?.code).toBe("audience_not_allowed");
    });
    expect(await requestRow(row.id)).toMatchObject({ widget: "receipt", outcome: "disconnected" });

    // 07.41 review ME-01: a request from a turn that read outside content never shares again.
    await f.s.su.query("update app.connect_requests set tainted = true where id = $1", [row.id]);
    const tainted = await post(f.ana, row.id, "connect-again", { actionHash: receipt.actionHash });
    expect(tainted.status, JSON.stringify(tainted.body)).toBe(403);
    expect(await requestRow(row.id)).toMatchObject({ widget: "receipt", outcome: "disconnected" });
    await f.s.su.query("update app.connect_requests set tainted = false where id = $1", [row.id]);

    const res = await post(f.ana, row.id, "connect-again", { actionHash: receipt.actionHash });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const back = await requestRow(row.id);
    // 07.41 review ME-01: Zendesk takes a key, so Connect again is the key field, never a sign-in that cannot start.
    expect(back).toMatchObject({
      widget: "secret",
      state: "idle",
      way_in: "key",
      label: "again@",
      audience: { kind: "units", unitIds: [unit.soporte] },
    });
    expect(back.action_hash).not.toBe(row.action_hash);
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      widget: "secret",
      state: "idle",
      label: "again@",
      audience: { kind: "teams", names: ["Soporte"] },
    });
    const audits = await decidedAudits(row.id);
    expect(audits.map((a) => a.metadata.decision)).toEqual([
      "confirmed",
      "refused",
      "refused",
      "connect_again",
    ]);
    for (const a of audits)
      expect(Object.keys(a.metadata).sort()).toEqual(
        a.metadata.code ? ["code", "decision", "requestId", "widget"] : ["decision", "requestId", "widget"],
      );
  });
});
