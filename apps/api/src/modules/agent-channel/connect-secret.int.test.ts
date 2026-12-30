import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connectText } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeMcp } from "../../../../../infra/fake-model/fake-mcp.mjs";
import type { TestClient } from "../../testing";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import {
  accountBundleOf,
  assertNoGlobalFetch,
  auditRows,
  type Json,
  ok,
  type Res,
  registerConnector,
} from "../../testing-connectors";
import { actionHashOf } from "./connect-requests";

/**
 * 07.41-21 (D-02 station 7, D-03 W3, D-05, Pitfall 5; CC-11, CC-12; T-07.41-21-01 … -05): the sealed key field. A key
 * pasted into a `secret` card goes to `POST /api/v1/connect/:requestId/secret {actionHash, value}`, the asker's own
 * browser call. The key is tested in memory against the service (through egress, to the installed server's address
 * only); only when it works is it sealed through 07.40's writers with the card's audience (a shared audience decided
 * again at the tap, and the server widened only in the sealing transaction, exactly as the card stated). Then the card
 * becomes the receipt and the bot continues. A key that does not work stores nothing and the card asks again.
 *
 * The key never appears in a message, a card, an audit row, a log line, a realtime frame, a cell event, a connect
 * request row, Redis or the model's answers (the canary sweep). A key typed in chat as a service or account name is
 * refused with a fixed sentence and never stored.
 *
 * Real PostgreSQL + Redis; the keyed fake MCP server (it accepts only `KEY`) and the fake OAuth server in-process,
 * reached only through the egress guard. The API logs at debug level, captured for the sweep.
 */

const CANARY = "ocw-canary-7c1f";
const KEY = `${CANARY}-4e9a2b6d8f0c3a5e7b9d1f2a4c6e8b0d`;
const WRONG = `${CANARY}-rejected-1b3d5f7a9c2e4f6a8b0d2c4e`;

let f: ConnectFixture;
let keyed: Server;
let keyedUrl = "";
/** Requests the keyed fake received (an outbound call reached the service). */
let keyedHits = 0;
const unit = { ops: "", soporte: "", comercial: "" };
const agent = { atlas: "", atlasDm: "", orion: "", orionDm: "" };
/** Everything the bus published while the file ran (the realtime spy). */
const published: string[] = [];
/** Every answer the model got from `ocw_connect` in this file. */
const modelAnswers: Json[] = [];

const registerKeyService = (name: string, extra: Json = {}) =>
  registerConnector(f.s, {
    name,
    url: keyedUrl,
    authMode: "per_member_secret",
    memberHeaderName: "Authorization",
    memberHeaderPrefix: "Bearer ",
    oauthClient: undefined,
    // Allowed in personal agents, as a service the company installs for its people is (ADR-0182).
    personalAllowed: true,
    ...extra,
  });

const post = (who: TestClient, requestId: string, body: Json): Promise<Res> =>
  who.request("POST", `/api/v1/connect/${requestId}/secret`, body);

const requestRow = async (id: string) => (await f.requests()).find((r) => r.id === id) as Json;
const viewOf = async (who: TestClient, messageId: string) =>
  (await ok(f.readCard(who, messageId))).connect as Json;
const decidedAudits = async (requestId: string) =>
  (await auditRows(f.s, f.s.orgA, ["connector.connect_decided"])).filter(
    (a) => a.metadata?.requestId === requestId,
  );
const cardActionsOf = async (messageId: string) =>
  (
    await f.s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $2 order by seq",
      [`cell:${f.s.orgA}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);
const memberAccounts = async (serverId: string, userId: string) =>
  (
    await f.s.su.query(
      "select * from app.connector_accounts where server_id = $1 and custody = 'member' and owner_user_id = $2",
      [serverId, userId],
    )
  ).rows as Json[];
const sharedAccounts = async (serverId: string) =>
  (
    await f.s.su.query(
      `select a.*, coalesce((select array_agg(t.kind || ':' || t.target_id order by 1)
                               from app.connector_account_audiences t where t.account_id = a.id), '{}') as targets
         from app.connector_accounts a where a.server_id = $1 and a.custody = 'org' order by a.created_at`,
      [serverId],
    )
  ).rows as Json[];
const serverAudience = async (serverId: string) =>
  (
    await f.s.su.query(
      "select kind || ':' || target_id as k from app.mcp_server_audiences where server_id = $1 order by 1",
      [serverId],
    )
  ).rows.map((r) => r.k as string);
const toolCount = async (serverId: string) =>
  Number(
    (
      await f.s.su.query("select count(*)::int as n from app.mcp_server_tools where server_id = $1", [
        serverId,
      ])
    ).rows[0]?.n,
  );

/** Secrets and accounts across both organizations: a refusal must leave them exactly as they were. */
async function stored(): Promise<{ secrets: number; accounts: number; audiences: number }> {
  const one = async (q: string) => Number((await f.s.su.query(q)).rows[0].n);
  return {
    secrets: await one("select count(*)::int as n from app.secrets"),
    accounts: await one("select count(*)::int as n from app.connector_accounts"),
    audiences: await one("select count(*)::int as n from app.connector_account_audiences"),
  };
}

/** `who` asks their agent to connect, and the call posts a `secret` card; answers the request row. */
async function secretCard(who: TestClient, dm: string, agentId: string, body: Json): Promise<Json> {
  const ev = await f.turnOf(who, dm, agentId, { text: `conecta algo ${randomUUID().slice(0, 6)}` });
  const res = await f.connect(ev, body);
  modelAnswers.push(res.body as Json);
  expect(res.body, JSON.stringify(res.body)).toMatchObject({
    ok: true,
    outcome: "card_posted",
    card: "secret",
  });
  const row = (await f.requests()).find((r) => r.turn_event_id === ev.eventId) as Json;
  expect(row, "the new request").toMatchObject({ widget: "secret", state: "idle", way_in: "key" });
  return row;
}
const anaCard = (service: string, extra: Json = {}) =>
  secretCard(f.ana, f.novaDm, f.novaId, { service, ...extra });
const victorCard = (body: Json) => secretCard(f.s.victor, agent.atlasDm, agent.atlas, body);
const alexCard = (body: Json) => secretCard(f.s.alex, agent.orionDm, agent.orion, body);

beforeAll(async () => {
  f = await startConnectFixture({ LOG_LEVEL: "debug" });
  const handle = createFakeMcp({ token: KEY });
  keyed = createServer((req, res) => {
    keyedHits += 1;
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    if (!handle(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => keyed.listen(0, "127.0.0.1", resolve));
  keyedUrl = `http://fake-mcp:${(keyed.address() as AddressInfo).port}/mcp`;

  const mk = async (kind: string, name: string, parentId: string | null) =>
    (await ok(f.s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  unit.ops = await mk("department", "Ops", null);
  unit.soporte = await mk("team", "Soporte", unit.ops);
  unit.comercial = await mk("department", "Comercial", null);
  await f.s.su.query("update app.org_members set role = 'lead' where organization_id = $1 and user_id = $2", [
    f.s.orgA,
    f.s.alexId,
  ]);
  await ok(
    f.s.victor.request("POST", `/api/v1/units/${unit.soporte}/members`, { userId: f.s.alexId, role: "lead" }),
  );
  await ok(
    f.s.victor.request("POST", `/api/v1/units/${unit.soporte}/members`, { userId: f.benId, role: "member" }),
  );
  await ok(
    f.s.victor.request("POST", `/api/v1/units/${unit.comercial}/members`, {
      userId: f.s.victorId,
      role: "member",
    }),
  );
  const atlas = await ok(f.s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
  const orion = await ok(f.s.alex.request("POST", "/api/v1/agents/personal", { name: "Orion" }));
  agent.atlas = atlas.agent.id as string;
  agent.atlasDm = atlas.dmId as string;
  agent.orion = orion.agent.id as string;
  agent.orionDm = orion.dmId as string;
  await f.s.su.query("update app.agents set status = 'ready' where id = any($1)", [
    [agent.atlas, agent.orion],
  ]);

  // The realtime spy: every publish (the bus and anything on its client) is kept for the sweep.
  const pub = f.s.stack.built.core.bus.pub as unknown as {
    publish: (channel: string, message: string) => Promise<number>;
  };
  const original = pub.publish.bind(pub);
  pub.publish = (channel: string, message: string) => {
    published.push(`${channel} ${message}`);
    return original(channel, message);
  };
}, 240_000);

beforeEach(async () => {
  // Many asks by the same people in one file: the per-day cap and the tap buckets are not what most cases test.
  await f.s.su.query("delete from app.agent_tool_calls where tool = 'ocw_connect'");
  const redis = f.s.stack.built.core.bus.pub;
  for (const key of await redis.keys("ocw:rl:*connect-*")) await redis.del(key);
});

afterEach(() => {
  assertNoGlobalFetch(f.s);
});

afterAll(async () => {
  await f?.stop();
  if (keyed) {
    keyed.closeAllConnections();
    await new Promise<void>((resolve) => keyed.close(() => resolve()));
  }
});

describe("a working key is checked, sealed for the asker and the turn continues", () => {
  it("Ana pastes Holded's key: one account just for her, sealed, the tools listed, the receipt with Undo, one card action", async () => {
    const holded = await registerKeyService("Holded");
    const row = await anaCard("Holded");
    const view = await viewOf(f.ana, row.card_message_id);
    expect(view).toMatchObject({ viewerIsAsker: true, widget: "secret", state: "idle" });
    const hits = keyedHits;
    const before = await stored();

    const res = await post(f.ana, view.requestId, { actionHash: view.actionHash, value: KEY });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true });
    // Tested against the service before it was kept.
    expect(keyedHits).toBeGreaterThan(hits);

    const accounts = await memberAccounts(holded.id, f.anaId);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ status: "connected", audience_kind: "owner", method: "secret" });
    expect(await accountBundleOf(f.s, accounts[0])).toMatchObject({ kind: "secret", value: KEY });
    expect(await stored()).toMatchObject({ secrets: before.secrets + 1, accounts: before.accounts + 1 });
    expect(await toolCount(holded.id)).toBeGreaterThan(0);

    expect(await requestRow(row.id)).toMatchObject({
      state: "done",
      widget: "receipt",
      outcome: "connected",
      account_id: accounts[0]?.id,
      result_code: null,
    });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "connected",
      audience: { kind: "me" },
      undo: { undoHash: expect.any(String) },
    });

    const actions = await cardActionsOf(row.card_message_id);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.cardAction).toMatchObject({
      kind: "connect",
      outcome: "approved",
      connected: { service: "Holded", label: null },
    });
    expect(actions[0]?.message.author.id).toBe(f.anaId);

    const audits = await decidedAudits(row.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.user_id).toBe(f.anaId);
    expect(audits[0]?.metadata).toEqual({ requestId: row.id, widget: "secret", decision: "saved" });

    // Done: the same card takes no second key.
    const again = await post(f.ana, view.requestId, { actionHash: view.actionHash, value: KEY });
    expect(again.status).toBe(409);
    expect(await memberAccounts(holded.id, f.anaId)).toHaveLength(1);
  });
});

describe("07.41 review ME-01: Connect again on a key service asks for the key again", () => {
  it("Ana undoes her Sésamo key, taps Connect again: the key field (not a sign-in), and a key then works", async () => {
    const sesamo = await registerKeyService("Sésamo");
    const row = await anaCard("Sésamo");
    expect((await post(f.ana, row.id, { actionHash: row.action_hash, value: KEY })).status).toBe(200);
    const receipt = await viewOf(f.ana, row.card_message_id);
    const undone = await f.ana.request("POST", `/api/v1/connect/${row.id}/undo`, {
      undoHash: receipt.undo.undoHash,
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(await memberAccounts(sesamo.id, f.anaId)).toHaveLength(0);

    const again = await f.ana.request("POST", `/api/v1/connect/${row.id}/connect-again`, {
      actionHash: row.action_hash,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    const back = await requestRow(row.id);
    expect(back).toMatchObject({ widget: "secret", state: "idle", way_in: "key", station: 6 });
    const view = await viewOf(f.ana, row.card_message_id);
    expect(view).toMatchObject({ widget: "secret", state: "idle", actionHash: back.action_hash });

    const res = await post(f.ana, row.id, { actionHash: view.actionHash, value: KEY });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await memberAccounts(sesamo.id, f.anaId)).toHaveLength(1);
    expect(await requestRow(row.id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "connected",
    });
  });
});

describe("07.41 review ME-04: the key goes only to the host the card showed", () => {
  it("the public-list server's address changed after the card: 409 changed_since, nothing reaches either host", async () => {
    const listed = await registerKeyService("Libreto");
    await f.s.su.query("update app.mcp_servers set registry_name = 'io.github.fake/libreto' where id = $1", [
      listed.id,
    ]);
    const row = await anaCard("Libreto");
    const shown = new URL(keyedUrl).hostname;
    expect(row.candidate).toMatchObject({ unreviewed: { host: shown, publisher: "io.github.fake" } });
    const moved = new URL(keyedUrl);
    moved.hostname = "elsewhere.fake-mcp.test";
    await f.s.su.query("update app.mcp_servers set url = $2 where id = $1", [listed.id, moved.toString()]);
    const hits = keyedHits;
    const before = await stored();

    const res = await post(f.ana, row.id, { actionHash: row.action_hash, value: KEY });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("changed_since");
    expect(keyedHits).toBe(hits);
    expect(await stored()).toEqual(before);
    expect(await requestRow(row.id)).toMatchObject({ widget: "secret", state: "failed" });
  });
});

describe("a key that does not work stores nothing and the card asks again", () => {
  it("Factorial answers 401: 409 key_rejected, nothing stored, the card says so; a new key then works", async () => {
    const factorial = await registerKeyService("Factorial");
    const row = await anaCard("Factorial");
    const view = await viewOf(f.ana, row.card_message_id);
    const before = await stored();

    const res = await post(f.ana, view.requestId, { actionHash: view.actionHash, value: WRONG });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("key_rejected");
    expect(await stored()).toEqual(before);
    expect(await memberAccounts(factorial.id, f.anaId)).toEqual([]);
    expect(await requestRow(row.id)).toMatchObject({
      state: "failed",
      widget: "secret",
      result_code: "key_rejected",
    });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      widget: "secret",
      state: "failed",
      error: { code: "key_rejected", retryable: true },
    });
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(0);
    expect((await decidedAudits(row.id)).map((a) => a.metadata)).toEqual([
      { requestId: row.id, widget: "secret", decision: "rejected" },
    ]);

    const second = await post(f.ana, view.requestId, { actionHash: view.actionHash, value: KEY });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(await memberAccounts(factorial.id, f.anaId)).toHaveLength(1);
    expect(await requestRow(row.id)).toMatchObject({ state: "done", outcome: "connected" });
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(1);
  });
});

describe("refusals before any outbound call", () => {
  let row: Json;
  let view: Json;

  beforeAll(async () => {
    await registerKeyService("Sage");
  });
  beforeEach(async () => {
    row = await anaCard("Sage");
    view = await viewOf(f.ana, row.card_message_id);
  });

  it("a value over 4,096 characters, empty, blank or with a line break: 400 before anything", async () => {
    const hits = keyedHits;
    const before = await stored();
    for (const value of ["k".repeat(4097), "", "   ", `${KEY}\nx`, `x\r${KEY}`]) {
      const res = await post(f.ana, view.requestId, { actionHash: view.actionHash, value });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body?.error?.code).toBe("invalid_key");
      expect(JSON.stringify(res.body)).not.toContain(CANARY);
    }
    expect(keyedHits).toBe(hits);
    expect(await stored()).toEqual(before);
    expect(await requestRow(row.id)).toMatchObject({ state: "idle", widget: "secret" });
  });

  it("a stale hash 409; Ben, another organization and an unknown id 404; nothing reaches the service", async () => {
    const hits = keyedHits;
    const stale = await post(f.ana, view.requestId, { actionHash: "0".repeat(64), value: KEY });
    expect(stale.status).toBe(409);
    expect(stale.body?.error?.code).toBe("card_not_decidable");
    for (const who of [f.ben, f.s.eve]) {
      const res = await post(who, view.requestId, { actionHash: view.actionHash, value: KEY });
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(res.body?.error?.code).toBe("card_not_found");
    }
    expect((await post(f.ana, randomUUID(), { actionHash: view.actionHash, value: KEY })).status).toBe(404);
    expect(keyedHits).toBe(hits);
    expect(await requestRow(row.id)).toMatchObject({ state: "idle" });
    expect(await decidedAudits(row.id)).toHaveLength(0);
  });

  it("a sign-in card takes no key", async () => {
    await f.registerService("Notion");
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Notion" });
    expect((await f.connect(ev, { service: "Notion" })).body).toMatchObject({ card: "sign_in" });
    const signIn = (await f.requests()).find((r) => r.turn_event_id === ev.eventId) as Json;
    const res = await post(f.ana, signIn.id, { actionHash: signIn.action_hash, value: KEY });
    expect(res.status).toBe(409);
    expect(res.body?.error?.code).toBe("card_not_decidable");
  });

  it("an expired card answers 409 card_expired", async () => {
    await f.s.su.query(
      "update app.connect_requests set expires_at = now() - interval '1 minute' where id = $1",
      [row.id],
    );
    const res = await post(f.ana, view.requestId, { actionHash: view.actionHash, value: KEY });
    expect(res.status).toBe(409);
    expect(res.body?.error?.code).toBe("card_expired");
    expect(await requestRow(row.id)).toMatchObject({ state: "expired" });
  });

  it("connector.connect denied after the card: 403, the card fails with not allowed, nothing stored", async () => {
    const hits = keyedHits;
    const before = await stored();
    await f.s.su.query(
      "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'user', $2, 'connector.connect', 'deny')",
      [f.s.orgA, f.anaId],
    );
    try {
      const res = await post(f.ana, view.requestId, { actionHash: view.actionHash, value: KEY });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body?.error?.code).toBe("not_allowed");
      expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "not_allowed" });
    } finally {
      await f.s.su.query(
        "delete from app.permission_rules where organization_id = $1 and subject_id = $2 and permission = 'connector.connect'",
        [f.s.orgA, f.anaId],
      );
    }
    expect(keyedHits).toBe(hits);
    expect(await stored()).toEqual(before);
  });

  it("07.41 review LO-06: a service the organization turned off after the card: 403, nothing sent, nothing stored", async () => {
    const hits = keyedHits;
    const before = await stored();
    await f.s.su.query("update app.mcp_servers set org_enabled = false where id = $1", [row.server_id]);
    try {
      const res = await post(f.ana, view.requestId, { actionHash: view.actionHash, value: KEY });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(await requestRow(row.id)).toMatchObject({ state: "failed" });
    } finally {
      await f.s.su.query("update app.mcp_servers set org_enabled = true where id = $1", [row.server_id]);
    }
    expect(keyedHits).toBe(hits);
    expect(await stored()).toEqual(before);
  });

  it("rate limited like the other connect routes", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) {
      codes.push((await post(f.ana, view.requestId, { actionHash: view.actionHash, value: "a\nb" })).status);
    }
    expect(codes.slice(0, 20).every((c) => c === 400)).toBe(true);
    expect(codes[20]).toBe(429);
  });
});

describe("a shared key: the audience decided again at the tap, the server opened only where it is sealed", () => {
  it("Víctor for Soporte on a Comercial-only service: the server opens to Soporte with the sealed account", async () => {
    const pleo = await registerKeyService("Pleo", { audience: { kind: "units", unitIds: [unit.comercial] } });
    const row = await victorCard({
      service: "Pleo",
      account: "soporte@",
      for: { kind: "teams", names: ["Soporte"] },
    });
    expect(row.audience).toEqual({ kind: "units", unitIds: [unit.soporte] });
    expect(row.change).toEqual({
      kind: "server_audience",
      to: { kind: "units", unitIds: [unit.comercial, unit.soporte].sort() },
    });
    const view = await viewOf(f.s.victor, row.card_message_id);

    // A rejected key widens nothing.
    const rejected = await post(f.s.victor, view.requestId, { actionHash: view.actionHash, value: WRONG });
    expect(rejected.status).toBe(409);
    expect(await serverAudience(pleo.id)).toEqual([`unit:${unit.comercial}`]);
    expect(await sharedAccounts(pleo.id)).toEqual([]);

    const res = await post(f.s.victor, view.requestId, { actionHash: view.actionHash, value: KEY });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await serverAudience(pleo.id)).sort()).toEqual(
      [`unit:${unit.comercial}`, `unit:${unit.soporte}`].sort(),
    );
    const accounts = await sharedAccounts(pleo.id);
    expect(accounts).toMatchObject([
      { label: "soporte@", audience_kind: "units", targets: [`unit:${unit.soporte}`], method: "secret" },
    ]);
    expect(await accountBundleOf(f.s, accounts[0])).toMatchObject({ kind: "secret", value: KEY });
    expect(await requestRow(row.id)).toMatchObject({
      state: "done",
      outcome: "connected",
      account_id: accounts[0]?.id,
    });
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(1);
  });

  it("Víctor for Sam on a Comercial-only service: the key card says it opens to the whole company, and only that card opens it", async () => {
    const bizum = await registerKeyService("Bizum", {
      audience: { kind: "units", unitIds: [unit.comercial] },
    });
    const row = await victorCard({
      service: "Bizum",
      account: "sam@",
      for: { kind: "people", names: ["Sam Lee"] },
    });
    expect(row.audience).toEqual({ kind: "people", userIds: [f.s.samId] });
    expect(row.change).toEqual({ kind: "server_audience", to: { kind: "everyone" } });
    expect(row.action_hash).toBe(
      actionHashOf({
        requestId: row.id,
        serverId: bizum.id,
        label: "sam@",
        audience: { kind: "people", userIds: [f.s.samId] },
        wayIn: "key",
        serverAudience: { kind: "everyone" },
      }),
    );
    const view = await viewOf(f.s.victor, row.card_message_id);
    expect(view).toMatchObject({ widget: "secret", opensServer: "company" });
    expect(await serverAudience(bizum.id)).toEqual([`unit:${unit.comercial}`]);

    const res = await post(f.s.victor, view.requestId, { actionHash: view.actionHash, value: KEY });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await serverAudience(bizum.id)).toEqual([]);
    expect(await sharedAccounts(bizum.id)).toMatchObject([
      { label: "sam@", audience_kind: "people", targets: [`user:${f.s.samId}`], method: "secret" },
    ]);
  });

  it("a hash that does not bind the widening is refused: 403, nothing opened, nothing stored", async () => {
    const revolut = await registerKeyService("Revolut", {
      audience: { kind: "units", unitIds: [unit.comercial] },
    });
    const row = await victorCard({
      service: "Revolut",
      account: "sam@",
      for: { kind: "people", names: ["Sam Lee"] },
    });
    expect(row.change).toEqual({ kind: "server_audience", to: { kind: "everyone" } });
    // A card whose hash never stated the widening (as a card that did not show it would carry).
    const unshown = actionHashOf({
      requestId: row.id,
      serverId: revolut.id,
      label: "sam@",
      audience: { kind: "people", userIds: [f.s.samId] },
      wayIn: "key",
    });
    await f.s.su.query("update app.connect_requests set action_hash = $2 where id = $1", [row.id, unshown]);
    const hits = keyedHits;
    const before = await stored();
    const res = await post(f.s.victor, row.id, { actionHash: unshown, value: KEY });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body?.error?.code).toBe("not_allowed");
    expect(keyedHits).toBe(hits);
    expect(await stored()).toEqual(before);
    expect(await serverAudience(revolut.id)).toEqual([`unit:${unit.comercial}`]);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "not_allowed" });
  });

  it("an admin narrows the server between the card and the tap: 403, nothing stored, nothing re-added", async () => {
    const payhawk = await registerKeyService("Payhawk", {
      audience: { kind: "units", unitIds: [unit.comercial, unit.ops] },
    });
    const row = await victorCard({
      service: "Payhawk",
      account: "soporte@",
      for: { kind: "teams", names: ["Soporte"] },
    });
    // Ops covers Soporte today: no widening on the card. The admin then removes Ops.
    expect(row.change).toBeNull();
    await f.s.su.query("delete from app.mcp_server_audiences where server_id = $1 and target_id = $2", [
      payhawk.id,
      unit.ops,
    ]);
    const view = await viewOf(f.s.victor, row.card_message_id);
    const hits = keyedHits;
    const before = await stored();
    const res = await post(f.s.victor, view.requestId, { actionHash: view.actionHash, value: KEY });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body?.error?.code).toBe("not_allowed");
    expect(keyedHits).toBe(hits);
    expect(await stored()).toEqual(before);
    expect(await serverAudience(payhawk.id)).toEqual([`unit:${unit.comercial}`]);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "not_allowed" });
  });

  it("Alex is no longer Soporte's lead at the tap: 403, nothing stored", async () => {
    await registerKeyService("Quipu");
    const row = await alexCard({
      service: "Quipu",
      account: "soporte@",
      for: { kind: "teams", names: ["Soporte"] },
    });
    expect(row.audience).toEqual({ kind: "units", unitIds: [unit.soporte] });
    const view = await viewOf(f.s.alex, row.card_message_id);
    await f.s.su.query(
      "update app.unit_memberships set role = 'member' where unit_id = $1 and user_id = $2",
      [unit.soporte, f.s.alexId],
    );
    try {
      const before = await stored();
      const res = await post(f.s.alex, view.requestId, { actionHash: view.actionHash, value: KEY });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body?.error?.code).toBe("not_allowed");
      expect(await stored()).toEqual(before);
    } finally {
      await f.s.su.query(
        "update app.unit_memberships set role = 'lead' where unit_id = $1 and user_id = $2",
        [unit.soporte, f.s.alexId],
      );
    }
  });
});

describe("the key reaches only the secret store (the canary sweep)", () => {
  it("a key typed in chat as the service or the account is refused with the fixed sentence and never kept", async () => {
    for (const [body, language] of [
      [{ service: KEY }, "en"],
      [{ service: "Holded", account: KEY, language: "es" }, "es"],
      [{ service: `Holded ${WRONG}` }, "en"],
      // 07.41-21 review: the workspace and every name in `for` are kept and echoed too.
      [{ service: "Holded", workspace: KEY }, "en"],
      [{ service: "Holded", for: { kind: "teams", names: ["Soporte", KEY] } }, "en"],
      [{ service: "Holded", for: { kind: "people", names: [WRONG] } }, "en"],
    ] as const) {
      const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta esto" });
      const res = await f.connect(ev, body);
      modelAnswers.push(res.body as Json);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        ok: false,
        code: "key_in_chat",
        sentence: connectText(language, "model_key_in_chat"),
      });
      expect((await f.requests()).filter((r) => r.turn_event_id === ev.eventId)).toEqual([]);
    }
    // An account name is not a key: "soporte@" and "facturas@empresa.es" still post a card.
    await registerKeyService("Contasimple");
    for (const account of ["soporte@", "facturas@empresa.es"]) {
      const row = await anaCard("Contasimple", { account });
      expect(row.label).toBe(account);
    }
  });

  it("a 400 (a line break, a body that is not JSON, an unknown field) and a 409 (a stale hash) echo nothing", async () => {
    const row = await anaCard("Holded", { account: "otra@" });
    const view = await viewOf(f.ana, row.card_message_id);
    const answers: Res[] = [
      await post(f.ana, view.requestId, { actionHash: view.actionHash, value: `${KEY}\nmore` }),
      await post(f.ana, view.requestId, { actionHash: view.actionHash, value: KEY, extra: KEY }),
      await post(f.ana, view.requestId, { actionHash: "0".repeat(64), value: KEY }),
    ];
    const raw = await fetch(`${f.s.stack.baseUrl}/api/v1/connect/${view.requestId}/secret`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: f.ana.cookieHeader },
      body: `{"actionHash":"${view.actionHash}","value":"${KEY}`,
    });
    answers.push({ status: raw.status, body: JSON.parse(await raw.text()) as Json });
    expect(answers.map((a) => a.status)).toEqual([400, 400, 409, 400]);
    expect(answers.map((a) => a.body?.error?.code)).toEqual([
      "invalid_key",
      "invalid_key",
      "card_not_decidable",
      "invalid_key",
    ]);
    for (const a of answers) expect(JSON.stringify(a.body)).not.toContain(CANARY);
  });

  it("after a success, a rejection, a 400 and a 409: the key is in no row, Redis key or value, log line, publish or model answer", async () => {
    // Every table the API writes (app, auth and the job queue): messages, cards, audit, connect requests, cell and
    // realtime events (stream_events) included. Sealed secrets are ciphertext, so the plain key is nowhere.
    const tables = (
      await f.s.su.query(
        `select table_schema, table_name from information_schema.tables
          where table_type = 'BASE TABLE' and table_schema in ('app', 'auth', 'pgboss') order by 1, 2`,
      )
    ).rows as Array<{ table_schema: string; table_name: string }>;
    expect(tables.map((t) => `${t.table_schema}.${t.table_name}`)).toEqual(
      expect.arrayContaining([
        "app.messages",
        "app.message_cards",
        "app.audit_events",
        "app.connect_requests",
        "app.stream_events",
        "app.secrets",
      ]),
    );
    const leaks: string[] = [];
    for (const t of tables) {
      const n = Number(
        (
          await f.s.su.query(
            `select count(*)::int as n from "${t.table_schema}"."${t.table_name}" r where r::text like $1`,
            [`%${CANARY}%`],
          )
        ).rows[0]?.n,
      );
      if (n > 0) leaks.push(`${t.table_schema}.${t.table_name}`);
    }
    expect(leaks).toEqual([]);
    // The sweep is real: the secret rows exist and the requests were done, failed and refused above.
    expect(
      Number((await f.s.su.query("select count(*)::int as n from app.secrets")).rows[0]?.n),
    ).toBeGreaterThan(0);
    const states = new Set((await f.requests()).map((r) => `${r.widget}:${r.state}`));
    expect([...states]).toEqual(expect.arrayContaining(["receipt:done", "secret:failed"]));

    // Every Redis key and value (SCAN), whatever its type.
    const redis = f.s.stack.built.core.bus.pub;
    const send = (args: string[]) => redis.sendCommand(args) as Promise<unknown>;
    const seen: string[] = [];
    let cursor = "0";
    do {
      const [next, keys] = (await send(["SCAN", cursor, "COUNT", "500"])) as [string, string[]];
      cursor = String(next);
      for (const key of keys) {
        const type = String(await send(["TYPE", key]));
        const value =
          type === "string"
            ? await send(["GET", key])
            : type === "hash"
              ? await send(["HGETALL", key])
              : type === "list"
                ? await send(["LRANGE", key, "0", "-1"])
                : type === "set"
                  ? await send(["SMEMBERS", key])
                  : type === "zset"
                    ? await send(["ZRANGE", key, "0", "-1"])
                    : type === "stream"
                      ? await send(["XRANGE", key, "-", "+"])
                      : null;
        seen.push(`${key} ${JSON.stringify(value)}`);
      }
    } while (cursor !== "0");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((line) => line.includes(CANARY))).toEqual([]);

    // The request logger at debug level: incoming requests, responses and errors of every secret call above.
    const logs = f.s.logs;
    // The secret calls' request ids (their incoming lines carry the route), then those requests' completed statuses.
    const reqIdOf = (line: string) => /"reqId":"([^"]+)"/u.exec(line)?.[1] ?? null;
    const secretReqs = new Set(
      logs.filter((l) => l.includes("/api/v1/connect/:requestId/secret")).flatMap((l) => reqIdOf(l) ?? []),
    );
    const statuses = new Set(
      logs
        .filter((l) => secretReqs.has(reqIdOf(l) ?? ""))
        .flatMap((l) => /"statusCode":(\d{3})/u.exec(l)?.[1] ?? []),
    );
    expect([...statuses]).toEqual(expect.arrayContaining(["200", "400", "409"]));
    expect(logs.filter((l) => l.includes(CANARY))).toEqual([]);

    // Every realtime publish, every cell event (stream_events, swept above) and every answer the model got.
    expect(published.length).toBeGreaterThan(0);
    expect(published.filter((m) => m.includes(CANARY))).toEqual([]);
    expect(modelAnswers.length).toBeGreaterThan(0);
    expect(JSON.stringify(modelAnswers)).not.toContain(CANARY);
  });
});

describe("07.41 review IN-07: the turn that continues says it in the request's language", () => {
  it("Ana asks in Spanish and pastes Cifra's key: the bot hears it in Spanish", async () => {
    await registerKeyService("Cifra");
    const row = await anaCard("Cifra", { language: "es" });
    expect((await post(f.ana, row.id, { actionHash: row.action_hash, value: KEY })).status).toBe(200);
    const actions = await cardActionsOf(row.card_message_id);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.message.text).toBe("Ana Ruiz conectó Cifra.");
    expect(actions[0]?.cardAction).toMatchObject({ connected: { service: "Cifra", label: null } });
  });
});
