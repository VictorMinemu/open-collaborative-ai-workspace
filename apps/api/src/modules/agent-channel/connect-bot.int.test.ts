import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CONNECTOR_ACCOUNT_AAD_FORMS, connectText } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeMcp } from "../../../../../infra/fake-model/fake-mcp.mjs";
import type { TestClient } from "../../testing";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { assertNoGlobalFetch, type Json, ok, type Res, registerConnector } from "../../testing-connectors";
import { actionHashOf } from "./connect-requests";

/**
 * 07.41-25 (gap A; ADR-0115 §1 "one bot", ADR-0062's stated exception): a bot as an audience, by talking. "Connect
 * Correo info@ for the Soporte bot" posts the same sign-in (or key) card; the account it saves is the bot's fixed account
 * (custody `bot`, sealed with the bot form), used by the bot whoever asks it. The card says so, and the audience is bound
 * into the action hash.
 * - Who may do it is exactly who may set that bot's fixed account today (07.26 D-30, `mayConfigureBotAccount`): a
 *   personal agent's owner; for a team bot, someone with `bot.configure` on it and `mcp.manage`.
 * - The bot is resolved by stable id among the bots the asker may read: an unseen bot (someone else's personal agent),
 *   another organization's bot or an unknown name all answer the same "not found" sentence (LO-07).
 * - After outside content a bot audience is a widening: `outside_content`.
 * - `ocw_connections`: "who can use" lists the bot's account to those D-30 allows; "give Atlas access to soporte@" posts
 *   the bot's sign-in card; "remove the Soporte bot" posts a confirm card that removes the bot's account; Undo of a bot
 *   connect removes it again, decided by D-30 at the tap.
 *
 * Cast (organization A): Víctor (admin; his personal agent Atlas), Ana (standard member; her personal agent Nova), the
 * team bot Soporte. Organization B: Eve (admin) with her team bot Helios. Real PostgreSQL + Redis; the fake OAuth MCP
 * server and a keyed fake MCP server in-process, reached only through egress.
 */

let f: ConnectFixture;
let correo: Json;
let clave: Json;
let keyed: Server;
let keyedUrl = "";
/** Built at runtime: never a key-shaped literal in the source. */
const KEY = `bot-${randomBytes(20).toString("hex")}`;
const agent = { atlas: "", atlasDm: "", helios: "" };

const victorTurn = () =>
  f.turnOf(f.s.victor, agent.atlasDm, agent.atlas, { text: `conecta ${randomUUID().slice(0, 6)}` });
const anaTurn = () => f.turnOf(f.ana, f.novaDm, f.novaId, { text: `conecta ${randomUUID().slice(0, 6)}` });
const requestOf = async (ev: Json) => (await f.requests()).find((r) => r.turn_event_id === ev.eventId);
const requestRow = async (id: string) => (await f.requests()).find((r) => r.id === id) as Json;
const viewOf = async (who: TestClient, messageId: string) =>
  (await ok(f.readCard(who, messageId))).connect as Json;
const botAccounts = async (serverId: string) =>
  (
    await f.s.su.query(
      "select * from app.connector_accounts where server_id = $1 and custody = 'bot' order by created_at",
      [serverId],
    )
  ).rows as Json[];
const flowOf = async (requestId: string) =>
  (await f.flowRecords()).find((r) => (r.connect as Json | undefined)?.requestId === requestId);
const cardActionsOf = async (messageId: string) =>
  (
    await f.s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $2 order by seq",
      [`cell:${f.s.orgA}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);
const world = async () => ({
  cards: Number(
    (await f.s.su.query("select count(*)::int as n from app.message_cards where kind = 'connect'")).rows[0]
      ?.n,
  ),
  requests: (await f.requests()).length,
  flows: (await f.flowRecords()).length,
  accounts: Number((await f.s.su.query("select count(*)::int as n from app.connector_accounts")).rows[0]?.n),
});
const WEB = () => (f.s.stack.built.core.env.OCW_PUBLIC_WEB_URL as string).replace(/\/+$/u, "");

/** Calls `ocw_connect` and expects a posted card of `widget`; answers the request row. */
async function cardOf(ev: Json, body: Json, widget: string): Promise<Json> {
  const res: Res = await f.connect(ev, body);
  expect(res.body, JSON.stringify(res.body)).toMatchObject({
    ok: true,
    outcome: "card_posted",
    card: widget,
  });
  const row = await requestOf(ev);
  expect(row, "the new request").toBeTruthy();
  return row as Json;
}

/** The name-not-found refusal, the same for an unknown, an unseen and another organization's bot (LO-07). */
const notFoundAnswer = (name: string) => ({
  ok: false,
  code: "not_allowed",
  sentence: connectText("en", "model_bot_not_found", { name }),
});

beforeAll(async () => {
  f = await startConnectFixture();
  correo = await f.registerService("Correo");
  const handle = createFakeMcp({ token: KEY });
  keyed = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    if (!handle(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => keyed.listen(0, "127.0.0.1", resolve));
  keyedUrl = `http://fake-mcp:${(keyed.address() as AddressInfo).port}/mcp`;
  clave = await registerConnector(f.s, {
    name: "Clave",
    url: keyedUrl,
    authMode: "per_member_secret",
    memberHeaderName: "Authorization",
    memberHeaderPrefix: "Bearer ",
    oauthClient: undefined,
  });
  const atlas = await ok(f.s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
  agent.atlas = atlas.agent.id as string;
  agent.atlasDm = atlas.dmId as string;
  agent.helios = (
    await ok(
      f.s.eve.request("POST", "/api/v1/agents", {
        name: "Helios",
        username: "helios",
        instructions: "You are Helios.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id as string;
  await f.s.su.query("update app.agents set status = 'ready' where id = any($1)", [[agent.atlas]]);
}, 240_000);

beforeEach(async () => {
  await f.s.su.query("delete from app.agent_tool_calls where tool in ('ocw_connect', 'ocw_connections')");
  const redis = f.s.stack.built.core.bus.pub;
  for (const key of await redis.keys("ocw:rl:*connect-*")) await redis.del(key);
});

afterEach(() => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
});

afterAll(async () => {
  await new Promise<void>((resolve) => (keyed ? keyed.close(() => resolve()) : resolve()));
  await f?.stop();
});

describe("an admin connects an account for a team bot, by talking", () => {
  it("the sign-in card states the bot and ADR-0062's exception, and the hash binds the bot", async () => {
    const before = await world();
    const row = await cardOf(
      await victorTurn(),
      { service: "Correo", account: "info@", for: { kind: "bot", name: "soporte" } },
      "sign_in",
    );
    expect(row).toMatchObject({
      station: 6,
      label: "info@",
      server_id: correo.id,
      audience: { kind: "bot", agentId: f.soporteId },
      change: null,
    });
    const audience = { kind: "bot" as const, agentId: f.soporteId };
    const bound = { requestId: row.id, serverId: correo.id, label: "info@", wayIn: row.way_in };
    expect(row.action_hash).toBe(actionHashOf({ ...bound, audience }));
    expect(row.action_hash).not.toBe(actionHashOf({ ...bound, audience: { kind: "owner" } }));
    const view = await viewOf(f.s.victor, row.card_message_id);
    expect(view).toMatchObject({
      widget: "sign_in",
      label: "info@",
      audience: { kind: "bot", names: ["Soporte"], more: 0, people: null },
    });
    expect(connectText("en", "audience_bot", { name: "Soporte" })).toBe(
      "Only the Soporte bot will use this account, whoever asks it.",
    );
    // Nothing is stored before the tap.
    expect(await world()).toMatchObject({ accounts: before.accounts, flows: before.flows });
  });

  it("the tap starts the bot's sign-in; the callback seals the bot's account, answers the card and continues; Undo removes it", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Correo", account: "info@", for: { kind: "bot", name: "Soporte" } },
      "sign_in",
    );
    const authorizeUrl = await f.signInViaCard(f.s.victor, row.card_message_id);
    expect(await flowOf(row.id)).toMatchObject({
      principal: "bot",
      agentId: f.soporteId,
      userId: f.s.victorId,
      serverId: correo.id,
      connect: { requestId: row.id, actionHash: row.action_hash },
    });
    f.s.fake.setScenario({ id_token_email: "info@fake-mcp.test" });
    const done = await f.finishSignIn(f.s.victor, authorizeUrl);
    expect(done.status).toBe(302);
    expect(done.location).toBe(`${WEB()}/chat/dm/${agent.atlasDm}?m=${row.card_message_id}`);

    const accounts = await botAccounts(correo.id);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      custody: "bot",
      audience_kind: "bot",
      agent_id: f.soporteId,
      aad_form: CONNECTOR_ACCOUNT_AAD_FORMS.bot,
      status: "connected",
      created_by: f.s.victorId,
      owner_user_id: null,
    });
    const receiptRow = await requestRow(row.id);
    expect(receiptRow).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "connected",
      account_id: accounts[0]?.id,
    });
    const receipt = await viewOf(f.s.victor, row.card_message_id);
    expect(receipt).toMatchObject({
      widget: "receipt",
      outcome: "connected",
      audience: { kind: "bot", names: ["Soporte"] },
    });
    expect(receipt.undo).not.toBeNull();
    const actions = await cardActionsOf(row.card_message_id);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.cardAction).toMatchObject({ kind: "connect", outcome: "approved" });

    // The same bot and service again: one fixed account per bot and service, already there.
    const again: Res = await f.connect(await victorTurn(), {
      service: "Correo",
      for: { kind: "bot", name: "Soporte" },
    });
    expect(again.body).toMatchObject({ ok: true, outcome: "already_connected" });

    // Undo, decided again by D-30 at the tap: the bot's account is gone.
    const undone = await f.s.victor.request("POST", `/api/v1/connect/${row.id}/undo`, {
      undoHash: receipt.undo.undoHash,
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(await botAccounts(correo.id)).toHaveLength(0);
    expect(await requestRow(row.id)).toMatchObject({ outcome: "undone", undo_hash: null });
  });

  it("a key service: the key card for the bot seals the bot's account with the bot form", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Clave", for: { kind: "bot", name: "Soporte" } },
      "secret",
    );
    expect(row.audience).toEqual({ kind: "bot", agentId: f.soporteId });
    const view = await viewOf(f.s.victor, row.card_message_id);
    expect(view).toMatchObject({ widget: "secret", audience: { kind: "bot", names: ["Soporte"] } });
    const saved = await f.s.victor.request("POST", `/api/v1/connect/${row.id}/secret`, {
      actionHash: view.actionHash,
      value: KEY,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const accounts = await botAccounts(clave.id);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      agent_id: f.soporteId,
      method: "secret",
      aad_form: CONNECTOR_ACCOUNT_AAD_FORMS.bot,
      status: "connected",
    });
    expect(JSON.stringify(await requestRow(row.id))).not.toContain(KEY);
  });

  it("Ana's own personal agent: she may set its account (its owner), and the card is for Nova", async () => {
    const row = await cardOf(
      await anaTurn(),
      { service: "Correo", for: { kind: "bot", name: "Nova" } },
      "sign_in",
    );
    expect(row.audience).toEqual({ kind: "bot", agentId: f.novaId });
  });
});

describe("refusals leave nothing behind", () => {
  it("Ana may read the team bot but not set its account: not allowed, no card", async () => {
    const before = await world();
    const res: Res = await f.connect(await anaTurn(), {
      service: "Correo",
      for: { kind: "bot", name: "Soporte" },
    });
    expect(res.body).toEqual({
      ok: false,
      code: "not_allowed",
      sentence: connectText("en", "model_not_allowed"),
    });
    expect(await world()).toEqual(before);
  });

  it("an unseen bot, another organization's bot and an unknown name all answer the same not found", async () => {
    const before = await world();
    // Víctor's personal agent is not Ana's to see.
    expect(
      (await f.connect(await anaTurn(), { service: "Correo", for: { kind: "bot", name: "Atlas" } })).body,
    ).toEqual(notFoundAnswer("Atlas"));
    // Helios lives in organization B.
    expect(
      (await f.connect(await victorTurn(), { service: "Correo", for: { kind: "bot", name: "Helios" } })).body,
    ).toEqual(notFoundAnswer("Helios"));
    expect(
      (await f.connect(await victorTurn(), { service: "Correo", for: { kind: "bot", name: "Nadie" } })).body,
    ).toEqual(notFoundAnswer("Nadie"));
    expect(await world()).toEqual(before);
  });

  it("after outside content a bot audience is refused outside_content", async () => {
    const ev = await victorTurn();
    await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const before = await world();
    const res: Res = await f.connect(ev, { service: "Correo", for: { kind: "bot", name: "Soporte" } });
    expect(res.body).toMatchObject({ ok: false, code: "outside_content" });
    expect(await world()).toEqual(before);
  });
});

/**
 * 07.41-25 security review (MEDIUM 3): a key typed as the bot's name is refused at station 1 (`key_in_chat`), on both
 * tools, before the taint, the caps and the claim: never looked up, stored or echoed. Key shapes built at runtime.
 */
describe("a key typed as a bot's name", () => {
  const stripeShaped = () => ["sk", "live", randomBytes(12).toString("hex")].join("_");
  const githubShaped = () => ["ghp", randomBytes(18).toString("hex")].join("_");
  const deniedKeyInChat = async (eventId: string) =>
    (
      await f.s.su.query(
        "select decision, reason from app.agent_tool_calls where event_id = $1 order by created_at",
        [eventId],
      )
    ).rows;
  const rowsHolding = async (k: string) =>
    Number(
      (
        await f.s.su.query(
          "select (select count(*) from app.connect_requests where row_to_json(connect_requests)::text like $1) + (select count(*) from app.audit_events where row_to_json(audit_events)::text like $1) as n",
          [`%${k}%`],
        )
      ).rows[0]?.n,
    );

  it("ocw_connect and ocw_connections answer key_in_chat with the fixed sentence and keep nothing", async () => {
    const keys: string[] = [];
    const cases: Array<["connect" | "connections", (k: string) => Json, "en" | "es"]> = [
      ["connect", (k) => ({ service: "Correo", for: { kind: "bot", name: k } }), "en"],
      [
        "connect",
        (k) => ({ service: "Correo", for: { kind: "bot", name: `Soporte ${k}` }, language: "es" }),
        "es",
      ],
      ["connections", (k) => ({ action: "grant", service: "Correo", for: { kind: "bot", name: k } }), "en"],
      [
        "connections",
        (k) => ({ action: "revoke", service: "Correo", for: { kind: "bot", name: k }, language: "es" }),
        "es",
      ],
    ];
    for (const [tool, bodyOf, language] of cases) {
      for (const make of [stripeShaped, githubShaped]) {
        const k = make();
        keys.push(k);
        const ev = await victorTurn();
        const before = await world();
        const body = bodyOf(k);
        const res: Res = tool === "connect" ? await f.connect(ev, body) : await f.connections(ev, body);
        expect(res.body, `${tool} ${language}`).toEqual({
          ok: false,
          code: "key_in_chat",
          sentence: connectText(language, "model_key_in_chat"),
        });
        expect(await deniedKeyInChat(ev.eventId)).toEqual([{ decision: "denied", reason: "key_in_chat" }]);
        expect(await world()).toEqual(before);
      }
    }
    for (const k of keys) expect(await rowsHolding(k)).toBe(0);
  });
});

describe("ocw_connections for a bot", () => {
  it("who can use it lists the bot's account to Víctor and not to Ana; revoke removes it after a confirm", async () => {
    // A bot account to manage: Víctor connects Correo for Soporte.
    const row = await cardOf(
      await victorTurn(),
      { service: "Correo", for: { kind: "bot", name: "Soporte" } },
      "sign_in",
    );
    f.s.fake.setScenario({ id_token_email: "soporte@fake-mcp.test" });
    await f.finishSignIn(f.s.victor, await f.signInViaCard(f.s.victor, row.card_message_id));
    const [account] = await botAccounts(correo.id);
    expect(account).toBeTruthy();

    const listed: Res = await f.connections(await victorTurn(), { action: "list", service: "Correo" });
    expect(listed.body).toMatchObject({ ok: true, outcome: "listed" });
    expect(listed.body?.accounts).toEqual(
      expect.arrayContaining([
        { label: account?.label, audience: { kind: "bot", names: ["Soporte"], more: 0 }, canUse: false },
      ]),
    );
    const anaList: Res = await f.connections(await anaTurn(), { action: "list", service: "Correo" });
    expect(JSON.stringify(anaList.body)).not.toContain("Soporte");

    // Ana may not remove it: she does not even see it.
    const anaRevoke: Res = await f.connections(await anaTurn(), {
      action: "revoke",
      service: "Correo",
      for: { kind: "bot", name: "Soporte" },
    });
    expect(anaRevoke.body).toMatchObject({ ok: true, outcome: "nothing_to_change" });

    const ev = await victorTurn();
    const revoke: Res = await f.connections(ev, {
      action: "revoke",
      service: "Correo",
      for: { kind: "bot", name: "Soporte" },
    });
    expect(revoke.body, JSON.stringify(revoke.body)).toMatchObject({
      ok: true,
      outcome: "card_posted",
      card: "confirm",
    });
    const confirmRow = (await requestOf(ev)) as Json;
    expect(confirmRow).toMatchObject({ intent: "connections", account_id: account?.id });
    expect(confirmRow.change).toMatchObject({
      kind: "disconnect",
      target: { kind: "bot", agentId: f.soporteId },
      before: { kind: "bot", agentId: f.soporteId },
      after: null,
    });
    const confirmView = await viewOf(f.s.victor, confirmRow.card_message_id);
    expect(confirmView).toMatchObject({
      widget: "confirm",
      change: "disconnect",
      target: { kind: "bot", names: ["Soporte"] },
    });
    const confirmed = await f.s.victor.request("POST", `/api/v1/connect/${confirmRow.id}/confirm`, {
      actionHash: confirmView.actionHash,
    });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(await botAccounts(correo.id)).toHaveLength(0);
    expect(await requestRow(confirmRow.id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "disconnected",
      undo_hash: null,
    });
  });

  it("'give Atlas access to soporte@' posts Atlas's sign-in card, for Atlas alone", async () => {
    const ev = await victorTurn();
    const res: Res = await f.connections(ev, {
      action: "grant",
      service: "Correo",
      account: "soporte@",
      for: { kind: "bot", name: "Atlas" },
    });
    expect(res.body, JSON.stringify(res.body)).toMatchObject({
      ok: true,
      outcome: "card_posted",
      card: "sign_in",
    });
    const row = (await requestOf(ev)) as Json;
    expect(row).toMatchObject({
      intent: "connect",
      label: "soporte@",
      server_id: correo.id,
      audience: { kind: "bot", agentId: agent.atlas },
    });
    expect(await viewOf(f.s.victor, row.card_message_id)).toMatchObject({
      widget: "sign_in",
      audience: { kind: "bot", names: ["Atlas"] },
    });
  });

  it("a grant for a bot after outside content is refused outside_content", async () => {
    const ev = await victorTurn();
    await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const res: Res = await f.connections(ev, {
      action: "grant",
      service: "Correo",
      for: { kind: "bot", name: "Atlas" },
    });
    expect(res.body).toMatchObject({ ok: false, code: "outside_content" });
  });
});

/**
 * 07.41-25 security review (MEDIUM 2): a connect card never replaces a bot's account it did not show. A card is posted
 * only while the bot has no account on that server; one that appears since (set on the bot's page) is refused at the tap
 * and at the seal (`changed_since`), and the account stays exactly as it was.
 */
describe("a card never overwrites a bot's account set since it was posted", () => {
  const accountOf = async (agentId: string, serverId: string) =>
    (
      await f.s.su.query(
        "select id, secret_id, connected_at, account_label, status from app.connector_accounts where custody = 'bot' and agent_id = $1 and server_id = $2",
        [agentId, serverId],
      )
    ).rows as Json[];

  it("a key card: the account set on the bot's page meanwhile makes the key tap 409 changed_since; nothing replaced", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Clave", for: { kind: "bot", name: "Atlas" } },
      "secret",
    );
    const view = await viewOf(f.s.victor, row.card_message_id);
    const set = await f.s.victor.request(
      "PUT",
      `/api/v1/agents/${agent.atlas}/connectors/${clave.id}/secret`,
      {
        value: KEY,
      },
    );
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const before = await accountOf(agent.atlas, clave.id);
    expect(before).toHaveLength(1);
    const saved: Res = await f.s.victor.request("POST", `/api/v1/connect/${row.id}/secret`, {
      actionHash: view.actionHash,
      value: KEY,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(409);
    expect(saved.body?.error?.code).toBe("changed_since");
    expect(await accountOf(agent.atlas, clave.id)).toEqual(before);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", account_id: null });
  });

  it("a sign-in card: an account set on the bot's page meanwhile makes the tap 409 changed_since; no flow starts", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Correo", account: "ventas@", for: { kind: "bot", name: "Atlas" } },
      "sign_in",
    );
    const view = await viewOf(f.s.victor, row.card_message_id);
    f.s.fake.setScenario({ id_token_email: "atlas@fake-mcp.test" });
    const page = await ok(
      f.s.victor.request("POST", `/api/v1/agents/${agent.atlas}/connectors/${correo.id}/connect`, {}),
    );
    expect((await f.finishSignIn(f.s.victor, page.authorizeUrl as string)).status).toBe(302);
    const before = await accountOf(agent.atlas, correo.id);
    expect(before).toHaveLength(1);
    const flows = (await f.flowRecords()).length;
    const tap: Res = await f.s.victor.request("POST", `/api/v1/connect/${row.id}/sign-in`, {
      actionHash: view.actionHash,
    });
    expect(tap.status, JSON.stringify(tap.body)).toBe(409);
    expect(tap.body?.error?.code).toBe("changed_since");
    expect((await f.flowRecords()).length).toBe(flows);
    expect(await accountOf(agent.atlas, correo.id)).toEqual(before);
  });

  it("a sign-in already under way: an account set on the bot's page before the callback is never replaced", async () => {
    const row = await cardOf(
      await anaTurn(),
      { service: "Correo", for: { kind: "bot", name: "Nova" } },
      "sign_in",
    );
    const cardUrl = await f.signInViaCard(f.ana, row.card_message_id);
    f.s.fake.setScenario({ id_token_email: "nova-page@fake-mcp.test" });
    const page = await ok(
      f.ana.request("POST", `/api/v1/agents/${f.novaId}/connectors/${correo.id}/connect`, {}),
    );
    expect((await f.finishSignIn(f.ana, page.authorizeUrl as string)).status).toBe(302);
    const before = await accountOf(f.novaId, correo.id);
    expect(before).toHaveLength(1);
    f.s.fake.setScenario({ id_token_email: "nova-card@fake-mcp.test" });
    const done = await f.finishSignIn(f.ana, cardUrl);
    expect(done.status).toBe(302);
    expect(done.location).toBe(`${WEB()}/chat/dm/${f.novaDm}?m=${row.card_message_id}`);
    expect(await accountOf(f.novaId, correo.id)).toEqual(before);
    expect(await requestRow(row.id)).toMatchObject({
      state: "failed",
      result_code: "not_allowed",
      account_id: null,
    });
  });
});

/**
 * 07.41-25 security review (MEDIUM 1): Undo removes only the very account its card connected. The receipt keeps that
 * account's version (bound when the connect completed); an account replaced since (set again on the bot's page) is
 * someone else's to keep: Undo answers 409 `changed_since`, removes nothing and is gone from the receipt.
 */
describe("Undo of a bot connect is bound to the account it connected", () => {
  it("replaced on the bot's page since: Undo is changed_since and the new account stays", async () => {
    const row = await cardOf(
      await anaTurn(),
      { service: "Clave", for: { kind: "bot", name: "Nova" } },
      "secret",
    );
    const view = await viewOf(f.ana, row.card_message_id);
    const saved: Res = await f.ana.request("POST", `/api/v1/connect/${row.id}/secret`, {
      actionHash: view.actionHash,
      value: KEY,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const receipt = await viewOf(f.ana, row.card_message_id);
    expect(receipt.undo).not.toBeNull();

    // Set again on Nova's page: the same row, a new credential (a new connection time).
    await new Promise((resolve) => setTimeout(resolve, 5));
    const set: Res = await f.ana.request("PUT", `/api/v1/agents/${f.novaId}/connectors/${clave.id}/secret`, {
      value: KEY,
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const replaced = (
      await f.s.su.query(
        "select id, secret_id, connected_at from app.connector_accounts where custody = 'bot' and agent_id = $1 and server_id = $2",
        [f.novaId, clave.id],
      )
    ).rows;
    expect(replaced).toHaveLength(1);

    const undone: Res = await f.ana.request("POST", `/api/v1/connect/${row.id}/undo`, {
      undoHash: receipt.undo.undoHash,
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(409);
    expect(undone.body?.error?.code).toBe("changed_since");
    expect(
      (
        await f.s.su.query(
          "select id, secret_id, connected_at from app.connector_accounts where custody = 'bot' and agent_id = $1 and server_id = $2",
          [f.novaId, clave.id],
        )
      ).rows,
    ).toEqual(replaced);
    expect(await requestRow(row.id)).toMatchObject({ outcome: "connected", undo_hash: null });
  });
});
