import { randomUUID } from "node:crypto";
import { connectText } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { assertNoGlobalFetch, type Json, ok, type Res } from "../../testing-connectors";
import { askerCatalog, installForAsker } from "../connectors";
import { createPermissionService } from "../organization";
import { resolveAudienceWords } from "./connect-audience";
import { actionHashOf } from "./connect-requests";

/**
 * 07.41-18 (D-02 station 2 and the save station, R-03, R-05, Pitfall 8; CC-11, CC-12; T-07.41-18-01 … -05): who a
 * connection is for, by talking.
 * - A member is never asked: it is theirs. Asking for more than they may give is the "Just for me" / "Ask an admin"
 *   choice, never a card for the wider audience.
 * - An admin or lead who does not say gets one "Who is it for?" choice (only the audiences their role allows). When
 *   they do say, the sign-in card states that audience, and the tap is the consent to it (R-03).
 * - Names resolve by stable ids in the asker's tenant: an ambiguous one asks which, an unknown one says so.
 * - After outside content in the turn only the asker's own account can be started (R-05).
 * - The action hash binds the audience by sorted ids.
 *
 * Cast (organization A): Víctor (admin, his personal agent Atlas); Ana (standard member, Nova); Alex leads Soporte
 * (his personal agent Orion), Ben is in Soporte, Sam in Ventas. Ops is a department over Soporte, Ventas and one
 * "Calidad"; Comercial is another department with its own "Calidad" (an ambiguous name).
 *
 * Real PostgreSQL + Redis; the fake OAuth-protected MCP server in-process (Notion), reached only through egress.
 */

let f: ConnectFixture;
let notion: Json;
const unit = { ops: "", soporte: "", ventas: "", calidadOps: "", comercial: "", calidadCom: "" };
const agent = { atlas: "", atlasDm: "", orion: "", orionDm: "" };

/** `who` asks their agent in a fresh turn; answers the event. */
async function turn(who: TestClient, dm: string, agentId: string): Promise<Json> {
  return f.turnOf(who, dm, agentId, { text: `conecta algo ${randomUUID().slice(0, 6)}` });
}
const victorTurn = () => turn(f.s.victor, agent.atlasDm, agent.atlas);
const alexTurn = () => turn(f.s.alex, agent.orionDm, agent.orion);
const anaTurn = () => turn(f.ana, f.novaDm, f.novaId);

/** The request a turn's call created (or undefined). */
const requestOf = async (ev: Json) => (await f.requests()).find((r) => r.turn_event_id === ev.eventId);
const viewOf = async (who: TestClient, messageId: string) =>
  (await ok(f.readCard(who, messageId))).connect as Json;
const serverAudience = async (serverId: string) =>
  (
    await f.s.su.query(
      "select kind || ':' || target_id as k from app.mcp_server_audiences where server_id = $1 order by 1",
      [serverId],
    )
  ).rows.map((r) => r.k as string);
const world = async () => ({
  cards: Number(
    (await f.s.su.query("select count(*)::int as n from app.message_cards where kind = 'connect'")).rows[0]
      ?.n,
  ),
  requests: (await f.requests()).length,
  flows: (await f.flowRecords()).length,
});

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

beforeAll(async () => {
  f = await startConnectFixture();
  notion = await f.registerService("Notion");
  const mk = async (kind: string, name: string, parentId: string | null) =>
    (await ok(f.s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  unit.ops = await mk("department", "Ops", null);
  unit.soporte = await mk("team", "Soporte", unit.ops);
  unit.ventas = await mk("team", "Ventas", unit.ops);
  unit.calidadOps = await mk("team", "Calidad", unit.ops);
  unit.comercial = await mk("department", "Comercial", null);
  unit.calidadCom = await mk("team", "Calidad", unit.comercial);
  await f.s.su.query("update app.org_members set role = 'lead' where organization_id = $1 and user_id = $2", [
    f.s.orgA,
    f.s.alexId,
  ]);
  await ok(
    f.s.victor.request("POST", `/api/v1/units/${unit.soporte}/members`, { userId: f.s.alexId, role: "lead" }),
  );
  for (const [unitId, userId] of [
    [unit.soporte, f.benId],
    [unit.ventas, f.s.samId],
  ] as const) {
    await ok(f.s.victor.request("POST", `/api/v1/units/${unitId}/members`, { userId, role: "member" }));
  }
  const atlas = await ok(f.s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
  const orion = await ok(f.s.alex.request("POST", "/api/v1/agents/personal", { name: "Orion" }));
  agent.atlas = atlas.agent.id as string;
  agent.atlasDm = atlas.dmId as string;
  agent.orion = orion.agent.id as string;
  agent.orionDm = orion.dmId as string;
  await f.s.su.query("update app.agents set status = 'ready' where id = any($1)", [
    [agent.atlas, agent.orion],
  ]);
}, 240_000);

beforeEach(async () => {
  // Many asks by the same people in one file: the per-day cap is not what this file tests.
  await f.s.su.query("delete from app.agent_tool_calls where tool = 'ocw_connect'");
  const redis = f.s.stack.built.core.bus.pub;
  for (const key of await redis.keys("ocw:rl:*connect-*")) await redis.del(key);
});

afterEach(() => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
});

afterAll(async () => {
  await f?.stop();
});

describe("a member is never asked who it is for", () => {
  it("Ana without words for anyone: the sign-in card for her alone", async () => {
    const row = await cardOf(await anaTurn(), { service: "Notion" }, "sign_in");
    expect(row).toMatchObject({ widget: "sign_in", station: 6, audience: { kind: "owner" } });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({ audience: { kind: "me" } });
  });

  it("Ana for the whole company: Just for me, never a card for everyone (no Ask an admin: the company has Notion)", async () => {
    const ev = await anaTurn();
    const before = await world();
    const row = await cardOf(ev, { service: "Notion", for: { kind: "company" } }, "choice");
    expect(row).toMatchObject({
      widget: "choice",
      state: "idle",
      station: 2,
      audience: null,
      server_id: null,
    });
    expect(row.change).toMatchObject({ kind: "choice", question: "over_reach", multi: false });
    // 07.41-20 (R-02): "Ask an admin" is offered only when a proposal could be accepted; Notion is already in the
    // company's catalog for Ana (`already_available`), so only "Just for me" is (connect-choice.int.test.ts covers the
    // proposal for a service the company does not hold).
    expect(row.options.map((o: Json) => o.value)).toEqual([
      { kind: "audience", audience: { kind: "owner" } },
    ]);
    const view = await viewOf(f.ana, row.card_message_id);
    expect(view).toMatchObject({ widget: "choice", question: "over_reach" });
    expect(view.options.map((o: Json) => o.label)).toEqual([connectText("en", "just_for_me")]);
    // One card, no sign-in started for anyone.
    expect(await world()).toEqual({ ...before, cards: before.cards + 1, requests: before.requests + 1 });
  });
});

describe("a lead connects for the teams she leads", () => {
  it("Alex for Soporte: the sign-in card states the team and its people, bound to the account", async () => {
    const ev = await alexTurn();
    const row = await cardOf(
      ev,
      { service: "Notion", account: "soporte@", for: { kind: "teams", names: ["soporte"] } },
      "sign_in",
    );
    expect(row).toMatchObject({
      station: 6,
      label: "soporte@",
      server_id: notion.id,
      audience: { kind: "units", unitIds: [unit.soporte] },
    });
    expect(await viewOf(f.s.alex, row.card_message_id)).toMatchObject({
      widget: "sign_in",
      label: "soporte@",
      labelKind: "mailbox",
      audience: { kind: "teams", names: ["Soporte"], people: 2 },
    });
    // Nothing is shared before the tap: the server's own audience is unchanged.
    expect(await serverAudience(notion.id)).toEqual([]);
  });

  it("Alex for Ventas (he does not lead it) gets the over-reach choice", async () => {
    const row = await cardOf(
      await alexTurn(),
      { service: "Notion", for: { kind: "teams", names: ["Ventas"] } },
      "choice",
    );
    expect(row.change).toMatchObject({ question: "over_reach" });
  });

  it("Alex, for others without saying whom: Who is it for? with Just me and A team only", async () => {
    const row = await cardOf(await alexTurn(), { service: "Notion", for: { kind: "ask" } }, "choice");
    expect(row).toMatchObject({ station: 2, audience: null });
    expect(row.change).toMatchObject({ question: "who_for" });
    expect(row.options.map((o: Json) => o.value)).toEqual([
      { kind: "audience", audience: { kind: "owner" } },
      { kind: "pick_audience", pick: "teams" },
    ]);
  });
});

describe("an admin connects for anyone", () => {
  it("Víctor, for others without saying whom: Who is it for? with every audience, in his language", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Notion", language: "es", for: { kind: "ask" } },
      "choice",
    );
    expect(row.change).toMatchObject({ question: "who_for", multi: false });
    expect(row.options.map((o: Json) => o.label)).toEqual([
      connectText("es", "who_me"),
      connectText("es", "who_company"),
      connectText("es", "who_team"),
      connectText("es", "who_people"),
    ]);
    expect(row.options.map((o: Json) => o.value)).toEqual([
      { kind: "audience", audience: { kind: "owner" } },
      { kind: "audience", audience: { kind: "company" } },
      { kind: "pick_audience", pick: "teams" },
      { kind: "pick_audience", pick: "people" },
    ]);
    // ADR-0182: saying nothing is an answer too: just him, and the sign-in card states it.
    const mine = await cardOf(await victorTurn(), { service: "Notion", account: "mia@" }, "sign_in");
    expect(mine.audience).toEqual({ kind: "owner" });
    // Saying "me" is an answer.
    await cardOf(await victorTurn(), { service: "Notion", for: { kind: "me" } }, "sign_in");
  });

  it("Víctor for the whole company: the sign-in card says everyone in the company", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Notion", account: "info@", for: { kind: "company" } },
      "sign_in",
    );
    expect(row).toMatchObject({ audience: { kind: "company" }, label: "info@" });
    const view = await viewOf(f.s.victor, row.card_message_id);
    expect(view.audience).toMatchObject({ kind: "company" });
    expect(view.audience.people).toBeGreaterThanOrEqual(5);
  });

  it("the action hash binds the audience by sorted ids", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Notion", account: "dos@", for: { kind: "teams", names: ["Ventas", "Soporte"] } },
      "sign_in",
    );
    const audience = { kind: "units" as const, unitIds: [unit.soporte, unit.ventas].sort() };
    expect(row.audience).toEqual(audience);
    const bound = { requestId: row.id, serverId: notion.id, label: "dos@", wayIn: row.way_in };
    expect(row.action_hash).toBe(actionHashOf({ ...bound, audience }));
    expect(row.action_hash).not.toBe(actionHashOf({ ...bound, audience: { kind: "owner" } }));
    expect(row.action_hash).not.toBe(
      actionHashOf({ ...bound, audience: { kind: "units", unitIds: [unit.soporte] } }),
    );
  });

  it("an ambiguous team name asks which, with what tells them apart; an unknown one says so", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Notion", for: { kind: "teams", names: ["Calidad"] } },
      "choice",
    );
    expect(row).toMatchObject({ station: 2, audience: null });
    expect(row.change).toMatchObject({ question: "which_team" });
    expect(row.candidate).toMatchObject({ for: { kind: "teams", names: ["Calidad"] } });
    expect(row.options.map((o: Json) => [o.label, o.detail]).sort()).toEqual([
      ["Calidad", "Comercial"],
      ["Calidad", "Ops"],
    ]);
    expect(
      row.options.map((o: Json) => o.value).sort((a: Json, b: Json) => a.id.localeCompare(b.id)),
    ).toEqual(
      [
        { kind: "name", word: "Calidad", id: unit.calidadCom },
        { kind: "name", word: "Calidad", id: unit.calidadOps },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );

    const ev = await victorTurn();
    const before = await world();
    const res = await f.connect(ev, { service: "Notion", for: { kind: "teams", names: ["Nadie"] } });
    expect(res.body).toEqual({
      ok: false,
      code: "not_allowed",
      sentence: connectText("en", "model_name_not_found", { name: "Nadie" }),
    });
    expect(await world()).toEqual(before);
  });

  it("a picked candidate resolves the ambiguous word to that id (plan 20's resume)", async () => {
    const resolved = await f.s.stack.built.core.db.withTenant(
      { organizationId: f.s.orgA, userId: f.s.victorId },
      (tx) =>
        resolveAudienceWords(
          tx,
          f.s.victorId,
          { kind: "teams", names: ["Calidad", "Ventas"] },
          {
            picked: { calidad: unit.calidadOps },
            perms: createPermissionService(f.s.stack.built.core),
          },
        ),
    );
    expect(resolved).toEqual({ audience: { kind: "units", unitIds: [unit.calidadOps, unit.ventas].sort() } });
  });
});

describe("after outside content, only the asker's own account (R-05)", () => {
  it("Víctor's tainted turn: the company is refused with no card; without words it is his own sign-in, unasked", async () => {
    const ev = await victorTurn();
    await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const before = await world();
    const res = await f.connect(ev, { service: "Notion", for: { kind: "company" } });
    expect(res.body).toMatchObject({ ok: false, code: "outside_content" });
    expect(await world()).toEqual(before);
    const row = await cardOf(ev, { service: "Notion" }, "sign_in");
    expect(row).toMatchObject({ audience: { kind: "owner" }, tainted: true });
  });
});

// ---------------------------------------------------------------- Task 2: the shared sign-in, start to receipt

const WEB = () => (f.s.stack.built.core.env.OCW_PUBLIC_WEB_URL as string).replace(/\/+$/u, "");
const requestRow = async (id: string) => (await f.requests()).find((r) => r.id === id) as Json;
const cardActionsOf = async (messageId: string) =>
  (
    await f.s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $2 order by seq",
      [`cell:${f.s.orgA}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);
const sharedAccounts = async (serverId: string) =>
  (
    await f.s.su.query(
      `select a.*, coalesce((select array_agg(t.kind || ':' || t.target_id order by 1)
                               from app.connector_account_audiences t where t.account_id = a.id), '{}') as targets
         from app.connector_accounts a where a.server_id = $1 and a.custody = 'org' order by a.created_at`,
      [serverId],
    )
  ).rows as Json[];
const flowOf = async (requestId: string) =>
  (await f.flowRecords()).find((r) => (r.connect as Json | undefined)?.requestId === requestId);

/**
 * Makes `serverId` `userId`'s own personal install (07.41-15: origin `member`, created by them, enabled, the audience
 * exactly them): the one server a lead may open to the teams they lead without an admin (security review, 07.41-18).
 */
async function personalInstallOf(serverId: string, userId: string) {
  await f.s.su.query(
    "update app.mcp_servers set install_origin = 'member', created_by = $2, org_enabled = true where id = $1",
    [serverId, userId],
  );
}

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

describe("a shared sign-in saves exactly the audience the card stated", () => {
  let linear: Json;

  beforeAll(async () => {
    // Alex's own install (a name no directory entry claims, so his install is found by it): nobody else may use it
    // yet, and only because it is his may he open it to his team.
    linear = await f.registerService("Tablero", { audience: { kind: "user", userId: f.s.alexId } });
    await personalInstallOf(linear.id, f.s.alexId);
  });

  it("Alex taps the Soporte card: the shared sign-in, the server opened to Soporte, one account for Soporte, the chat", async () => {
    const row = await cardOf(
      await alexTurn(),
      { service: "Tablero", account: "soporte@", for: { kind: "teams", names: ["Soporte"] } },
      "sign_in",
    );
    expect(await serverAudience(linear.id)).toEqual([`user:${f.s.alexId}`]);

    const authorizeUrl = await f.signInViaCard(f.s.alex, row.card_message_id);
    expect(await flowOf(row.id)).toMatchObject({
      principal: "organization",
      userId: f.s.alexId,
      serverId: linear.id,
      shared: {
        label: "soporte@",
        audience: { kind: "units", unitIds: [unit.soporte] },
        createdBy: f.s.alexId,
      },
      connect: { requestId: row.id, actionHash: row.action_hash },
    });
    // The tap is the consent (R-03), but the server opens only where the account is sealed (security review).
    expect(await serverAudience(linear.id)).toEqual([`user:${f.s.alexId}`]);

    f.s.fake.setScenario({ id_token_email: "soporte@fake-mcp.test" });
    const done = await f.finishSignIn(f.s.alex, authorizeUrl);
    expect(done.status).toBe(302);
    expect(done.location).toBe(`${WEB()}/chat/dm/${agent.orionDm}?m=${row.card_message_id}`);
    expect(await serverAudience(linear.id)).toEqual([`unit:${unit.soporte}`]);

    const accounts = await sharedAccounts(linear.id);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      label: "soporte@",
      audience_kind: "units",
      targets: [`unit:${unit.soporte}`],
      created_by: f.s.alexId,
      status: "connected",
    });
    expect(await requestRow(row.id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "connected",
      account_id: accounts[0]?.id,
      provider_label: null,
      audience: { kind: "units", unitIds: [unit.soporte] },
    });
    const receipt = await viewOf(f.s.alex, row.card_message_id);
    expect(receipt).toMatchObject({
      widget: "receipt",
      outcome: "connected",
      label: "soporte@",
      providerLabel: null,
      audience: { kind: "teams", names: ["Soporte"] },
    });
    expect(receipt.undo).not.toBeNull();
    const actions = await cardActionsOf(row.card_message_id);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.cardAction).toMatchObject({
      kind: "connect",
      outcome: "approved",
      connected: { service: "Tablero", label: "soporte@" },
    });
    expect(JSON.stringify(actions[0])).not.toMatch(/https?:|fake-mcp|access_token|refresh/iu);
  });

  it("07.41 review HI-03: the lead's install opened to Soporte stays his; Ana, outside Soporte, still gets her own", async () => {
    // The previous case opened Alex's own install to Soporte, the one team he leads: a lead's act, never an admin's.
    expect(await serverAudience(linear.id)).toEqual([`unit:${unit.soporte}`]);
    const [stored] = (
      await f.s.su.query("select install_origin from app.mcp_servers where id = $1", [linear.id])
    ).rows as Json[];
    expect(stored?.install_origin).toBe("member");
    const core = f.s.stack.built.core;
    const asAna = { organizationId: f.s.orgA, userId: f.anaId };

    // Ana may not use it, and it restricts her nothing: neither its name nor its address.
    const catalog = await core.db.withTenant(asAna, (tx) => askerCatalog(tx, f.anaId));
    expect(catalog.find((r) => r.server.id === linear.id)).toMatchObject({
      usable: false,
      memberInstalled: true,
    });
    const asked = await f.connect(await anaTurn(), { service: "Tablero" });
    expect(asked.body?.outcome, JSON.stringify(asked.body)).not.toBe("not_available_here");
    // By name (every fixture server shares the fake's one address, so the address rule is the unit test's).
    const done = await core.db.withTenant(asAna, (tx) =>
      installForAsker(core, tx, {
        source: "directory",
        askerId: f.anaId,
        words: ["Tablero"],
        plan: {
          name: "Tablero",
          url: "https://tablero.example/mcp",
          transport: "streamable-http",
          authMode: "per_member_oauth",
        },
      }),
    );
    try {
      expect(done).toMatchObject({ kind: "installed" });
      if (done.kind === "installed") expect(await serverAudience(done.serverId)).toEqual([`user:${f.anaId}`]);
      // Alex's install is untouched.
      expect(await serverAudience(linear.id)).toEqual([`unit:${unit.soporte}`]);
    } finally {
      if (done.kind === "installed")
        await f.s.su.query("delete from app.mcp_servers where id = $1", [done.serverId]);
    }
  });

  it("07.41 review HI-03: an admin re-scoping a member's install in Settings makes it an admin's decision", async () => {
    const pizarron = await f.registerService("Pizarrón", { audience: { kind: "user", userId: f.s.alexId } });
    await personalInstallOf(pizarron.id, f.s.alexId);
    await ok(
      f.s.victor.request("PUT", `/api/v1/mcp-servers/${pizarron.id}/audience`, {
        kind: "units",
        unitIds: [unit.soporte],
      }),
    );
    const [stored] = (
      await f.s.su.query("select install_origin from app.mcp_servers where id = $1", [pizarron.id])
    ).rows as Json[];
    expect(stored?.install_origin).toBe("admin");
    const core = f.s.stack.built.core;
    const asAna = { organizationId: f.s.orgA, userId: f.anaId };
    const catalog = await core.db.withTenant(asAna, (tx) => askerCatalog(tx, f.anaId));
    expect(catalog.find((r) => r.server.id === pizarron.id)).toMatchObject({
      usable: false,
      memberInstalled: false,
    });
    const done = await core.db.withTenant(asAna, (tx) =>
      installForAsker(core, tx, {
        source: "directory",
        askerId: f.anaId,
        words: ["Pizarrón"],
        plan: {
          name: "Pizarrón",
          url: "https://pizarron.example/mcp",
          transport: "streamable-http",
          authMode: "per_member_oauth",
        },
      }),
    );
    expect(done).toEqual({ kind: "held" });
  });

  it("the vendor signs in as another account: saved under the provider's name, and the receipt says so with Undo", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Notion", account: "mix@", for: { kind: "company" } },
      "sign_in",
    );
    const authorizeUrl = await f.signInViaCard(f.s.victor, row.card_message_id);
    f.s.fake.setScenario({ id_token_email: "ventas@fake-mcp.test" });
    const done = await f.finishSignIn(f.s.victor, authorizeUrl);
    expect(done.location).toBe(`${WEB()}/chat/dm/${agent.atlasDm}?m=${row.card_message_id}`);
    const account = (await sharedAccounts(notion.id)).find((a) => a.label === "mix@") as Json;
    expect(account).toMatchObject({ audience_kind: "company", account_label: "ventas@fake-mcp.test" });
    expect(await requestRow(row.id)).toMatchObject({ provider_label: "ventas@fake-mcp.test" });
    const receipt = await viewOf(f.s.victor, row.card_message_id);
    expect(receipt).toMatchObject({
      outcome: "connected",
      label: "mix@",
      providerLabel: "ventas@fake-mcp.test",
    });
    expect(receipt.undo).not.toBeNull();
  });

  it("a second account of the same service within 10 minutes: the sign-in card names the earlier one", async () => {
    const first = await cardOf(
      await victorTurn(),
      { service: "Notion", account: "hint-a@", for: { kind: "company" } },
      "sign_in",
    );
    await f.finishSignIn(f.s.victor, await f.signInViaCard(f.s.victor, first.card_message_id));
    const second = await cardOf(
      await victorTurn(),
      { service: "Notion", account: "hint-b@", for: { kind: "company" } },
      "sign_in",
    );
    expect(await viewOf(f.s.victor, second.card_message_id)).toMatchObject({
      widget: "sign_in",
      label: "hint-b@",
      previousLabel: "hint-a@",
    });
  });

  it("the tap decides again: without the right to share with Soporte, 403, no flow, the server untouched", async () => {
    const asana = await f.registerService("Bitacora", { audience: { kind: "user", userId: f.s.alexId } });
    await personalInstallOf(asana.id, f.s.alexId);
    const row = await cardOf(
      await alexTurn(),
      { service: "Bitacora", account: "soporte@", for: { kind: "teams", names: ["Soporte"] } },
      "sign_in",
    );
    const flows = (await f.flowRecords()).length;
    await withDenies([{ userId: f.s.alexId, permission: "connector.share" }], async () => {
      const res = await f.tap(f.s.alex, row.id, row.action_hash);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body?.error?.code).toBe("not_allowed");
    });
    expect((await f.flowRecords()).length).toBe(flows);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "not_allowed" });
    expect(await serverAudience(asana.id)).toEqual([`user:${f.s.alexId}`]);
  });

  it("a lead who loses the team before the callback gets nothing saved; the card says so, in the chat", async () => {
    const row = await cardOf(
      await alexTurn(),
      { service: "Tablero", account: "otro@", for: { kind: "teams", names: ["Soporte"] } },
      "sign_in",
    );
    const authorizeUrl = await f.signInViaCard(f.s.alex, row.card_message_id);
    let done: { status: number; location: string } | null = null;
    await withDenies([{ userId: f.s.alexId, permission: "connector.share" }], async () => {
      done = await f.finishSignIn(f.s.alex, authorizeUrl);
    });
    expect(done).toMatchObject({
      status: 302,
      location: `${WEB()}/chat/dm/${agent.orionDm}?m=${row.card_message_id}`,
    });
    expect((await sharedAccounts(linear.id)).map((a) => a.label)).toEqual(["soporte@"]);
    expect(await requestRow(row.id)).toMatchObject({
      widget: "sign_in",
      state: "failed",
      result_code: "not_allowed",
    });
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(0);
  });

  it("the person cancels at the vendor: the card offers Try again, nothing is saved", async () => {
    const row = await cardOf(
      await alexTurn(),
      { service: "Tablero", account: "cancel@", for: { kind: "teams", names: ["Soporte"] } },
      "sign_in",
    );
    const authorizeUrl = await f.signInViaCard(f.s.alex, row.card_message_id);
    f.s.fake.setScenario({ deny: true });
    const done = await f.finishSignIn(f.s.alex, authorizeUrl);
    expect(done.location).toBe(`${WEB()}/chat/dm/${agent.orionDm}?m=${row.card_message_id}`);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "vendor_cancel" });
    expect((await sharedAccounts(linear.id)).map((a) => a.label)).toEqual(["soporte@"]);
  });

  it("Connect again after disconnecting a team account signs in for that team again, never a personal account", async () => {
    const ev = await alexTurn();
    const res = await f.connections(ev, { action: "disconnect", service: "Tablero", account: "soporte@" });
    expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, card: "confirm" });
    const row = (await requestOf(ev)) as Json;
    const confirmed = await f.s.alex.request("POST", `/api/v1/connect/${row.id}/confirm`, {
      actionHash: row.action_hash,
    });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(await sharedAccounts(linear.id)).toEqual([]);
    const receipt = await viewOf(f.s.alex, row.card_message_id);
    const again = await f.s.alex.request("POST", `/api/v1/connect/${row.id}/connect-again`, {
      actionHash: receipt.actionHash,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);

    const authorizeUrl = await f.signInViaCard(f.s.alex, row.card_message_id);
    expect(await flowOf(row.id)).toMatchObject({
      principal: "organization",
      shared: { label: "soporte@", audience: { kind: "units", unitIds: [unit.soporte] } },
    });
    expect((await f.finishSignIn(f.s.alex, authorizeUrl)).status).toBe(302);
    expect(await sharedAccounts(linear.id)).toMatchObject([
      { label: "soporte@", audience_kind: "units", targets: [`unit:${unit.soporte}`] },
    ]);
    const personal = await f.s.su.query(
      "select count(*)::int as n from app.connector_accounts where server_id = $1 and custody = 'member'",
      [linear.id],
    );
    expect(personal.rows[0]?.n).toBe(0);
    expect(await requestRow(row.id)).toMatchObject({ widget: "receipt", outcome: "connected" });
  });

  it("a Settings shared sign-in (no connect request) lands on Settings exactly as before", async () => {
    const started = await ok(
      f.s.victor.request("POST", `/api/v1/connectors/${notion.id}/accounts`, {
        label: "settings@",
        audience: { kind: "company" },
      }),
    );
    const done = await f.finishSignIn(f.s.victor, started.authorizeUrl as string);
    expect(done).toEqual({ status: 302, location: `${WEB()}/settings/connections?connected=${notion.id}` });
  });
});

// ---------------------------------------------------------------- security review: who may open a server's audience

describe("only an admin opens a server an admin set (security review, 07.41-18)", () => {
  let jira: Json;
  let atencion = "";

  beforeAll(async () => {
    // An admin's server for Soporte only; Alex (lead of Soporte) may use it. Alex also leads a new team, Atención.
    jira = await f.registerService("Jira", { audience: { kind: "units", unitIds: [unit.soporte] } });
    atencion = (
      await ok(
        f.s.victor.request("POST", "/api/v1/units", { kind: "team", name: "Atención", parentId: unit.ops }),
      )
    ).id as string;
    await ok(
      f.s.victor.request("POST", `/api/v1/units/${atencion}/members`, { userId: f.s.alexId, role: "lead" }),
    );
  });

  it("Alex for Ventas on the admin's Soporte-only server: Just for me or Ask an admin, the server untouched", async () => {
    const row = await cardOf(
      await alexTurn(),
      { service: "Jira", for: { kind: "teams", names: ["Ventas"] } },
      "choice",
    );
    expect(row.change).toMatchObject({ question: "over_reach" });
    expect(await serverAudience(jira.id)).toEqual([`unit:${unit.soporte}`]);
  });

  it("Alex for Atención, a team he leads, on the admin's server: still Ask an admin, never a widening", async () => {
    const row = await cardOf(
      await alexTurn(),
      { service: "Jira", for: { kind: "teams", names: ["Atención"] } },
      "choice",
    );
    expect(row.change).toMatchObject({ question: "over_reach" });
    expect(await serverAudience(jira.id)).toEqual([`unit:${unit.soporte}`]);
    expect((await f.flowRecords()).filter((r) => r.serverId === jira.id)).toEqual([]);
  });
});

describe("named people never silently open a server to everyone (security review, 07.41-18)", () => {
  let pizarra: Json;
  let agenda: Json;

  beforeAll(async () => {
    // An admin's server for Soporte and Comercial (Víctor joins Comercial; Sam, in Ventas, may not use it), and
    // Alex's own install.
    await ok(
      f.s.victor.request("POST", `/api/v1/units/${unit.comercial}/members`, {
        userId: f.s.victorId,
        role: "member",
      }),
    );
    pizarra = await f.registerService("Pizarra", {
      audience: { kind: "units", unitIds: [unit.soporte, unit.comercial] },
    });
    agenda = await f.registerService("Agenda", { audience: { kind: "user", userId: f.s.alexId } });
    await personalInstallOf(agenda.id, f.s.alexId);
  });

  it("a lead for a named person on his own install: Just for me or Ask an admin, the server untouched", async () => {
    const row = await cardOf(
      await alexTurn(),
      { service: "Agenda", for: { kind: "people", names: ["Ben Ortega"] } },
      "choice",
    );
    expect(row.change).toMatchObject({ question: "over_reach" });
    expect(await serverAudience(agenda.id)).toEqual([`user:${f.s.alexId}`]);
  });

  it("an admin for Sam: the card says it opens the service to the whole company, bound into the hash", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Pizarra", account: "sam@", for: { kind: "people", names: ["Sam Lee"] } },
      "sign_in",
    );
    expect(row.audience).toEqual({ kind: "people", userIds: [f.s.samId] });
    expect(row.change).toEqual({ kind: "server_audience", to: { kind: "everyone" } });
    expect(row.action_hash).toBe(
      actionHashOf({
        requestId: row.id,
        serverId: pizarra.id,
        label: "sam@",
        audience: { kind: "people", userIds: [f.s.samId] },
        wayIn: row.way_in,
        serverAudience: { kind: "everyone" },
      }),
    );
    const view = await viewOf(f.s.victor, row.card_message_id);
    expect(view).toMatchObject({ widget: "sign_in", opensServer: "company" });
    expect((await serverAudience(pizarra.id)).sort()).toEqual(
      [`unit:${unit.soporte}`, `unit:${unit.comercial}`].sort(),
    );

    const authorizeUrl = await f.signInViaCard(f.s.victor, row.card_message_id);
    expect(await flowOf(row.id)).toMatchObject({ shared: { serverAudience: { kind: "everyone" } } });
    expect((await serverAudience(pizarra.id)).length).toBe(2);
    expect((await f.finishSignIn(f.s.victor, authorizeUrl)).status).toBe(302);
    expect(await serverAudience(pizarra.id)).toEqual([]);
    expect(await sharedAccounts(pizarra.id)).toMatchObject([
      { label: "sam@", audience_kind: "people", targets: [`user:${f.s.samId}`] },
    ]);
  });

  it("an admin for a person who already may use it: no line, nothing opened", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Pizarra", account: "ben@", for: { kind: "people", names: ["Ben Ortega"] } },
      "sign_in",
    );
    expect(row.change).toBeNull();
    expect(await viewOf(f.s.victor, row.card_message_id)).toMatchObject({ opensServer: null });
  });
});

describe("the server opens only where the account is sealed, under its row lock (security review, 07.41-18)", () => {
  /** An admin's server for Comercial and Ops' Calidad (Víctor is in Comercial). */
  const adminServer = (name: string) =>
    f.registerService(name, { audience: { kind: "units", unitIds: [unit.comercial, unit.calidadOps] } });
  const sorted = async (serverId: string) => (await serverAudience(serverId)).sort();
  const both = () => [`unit:${unit.calidadOps}`, `unit:${unit.comercial}`].sort();

  /** Runs `fn` while a superuser transaction holds the server row and changes it; commits after `fn` started. */
  async function adminChangesWhile<T>(serverId: string, change: string, fn: () => Promise<T>): Promise<T> {
    await f.s.su.query("begin");
    await f.s.su.query("select id from app.mcp_servers where id = $1 for update", [serverId]);
    await f.s.su.query(change, [serverId]);
    const running = fn();
    await new Promise((r) => setTimeout(r, 400));
    await f.s.su.query("commit");
    return running;
  }

  it("Víctor taps Sign in for Ventas, then cancels at the vendor: the server audience is unchanged", async () => {
    const mural = await adminServer("Mural");
    const row = await cardOf(
      await victorTurn(),
      { service: "Mural", account: "ventas@", for: { kind: "teams", names: ["Ventas"] } },
      "sign_in",
    );
    expect(row.change).toEqual({
      kind: "server_audience",
      to: { kind: "units", unitIds: [unit.calidadOps, unit.comercial, unit.ventas].sort() },
    });
    const authorizeUrl = await f.signInViaCard(f.s.victor, row.card_message_id);
    expect(await sorted(mural.id)).toEqual(both());
    f.s.fake.setScenario({ deny: true });
    const done = await f.finishSignIn(f.s.victor, authorizeUrl);
    expect(done.location).toBe(`${WEB()}/chat/dm/${agent.atlasDm}?m=${row.card_message_id}`);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "vendor_cancel" });
    expect(await sorted(mural.id)).toEqual(both());
    expect(await sharedAccounts(mural.id)).toEqual([]);
  });

  it("an admin narrows the server between the card and the tap: the tap refuses, nothing re-added", async () => {
    const tapiz = await adminServer("Tapiz");
    const row = await cardOf(
      await victorTurn(),
      { service: "Tapiz", account: "ventas@", for: { kind: "teams", names: ["Ventas"] } },
      "sign_in",
    );
    await f.s.su.query("delete from app.mcp_server_audiences where server_id = $1 and target_id = $2", [
      tapiz.id,
      unit.calidadOps,
    ]);
    const flows = (await f.flowRecords()).length;
    const res = await f.tap(f.s.victor, row.id, row.action_hash);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body?.error?.code).toBe("not_allowed");
    expect((await f.flowRecords()).length).toBe(flows);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "not_allowed" });
    expect(await serverAudience(tapiz.id)).toEqual([`unit:${unit.comercial}`]);
  });

  it("an admin re-scopes the server while the callback is in flight: it waits on the row and keeps the admin's change", async () => {
    const lienzo = await adminServer("Lienzo");
    const row = await cardOf(
      await victorTurn(),
      { service: "Lienzo", account: "ventas@", for: { kind: "teams", names: ["Ventas"] } },
      "sign_in",
    );
    const authorizeUrl = await f.signInViaCard(f.s.victor, row.card_message_id);
    const done = await adminChangesWhile(
      lienzo.id,
      `delete from app.mcp_server_audiences where server_id = $1 and target_id = '${unit.calidadOps}'`,
      () => f.finishSignIn(f.s.victor, authorizeUrl),
    );
    expect(done.location).toBe(`${WEB()}/chat/dm/${agent.atlasDm}?m=${row.card_message_id}`);
    expect(await serverAudience(lienzo.id)).toEqual([`unit:${unit.comercial}`]);
    expect(await sharedAccounts(lienzo.id)).toEqual([]);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "not_allowed" });
  });

  it("an admin turns the lead's own install off while his callback is in flight: nothing saved, nothing opened", async () => {
    const cuaderno = await f.registerService("Cuaderno", { audience: { kind: "user", userId: f.s.alexId } });
    await personalInstallOf(cuaderno.id, f.s.alexId);
    const row = await cardOf(
      await alexTurn(),
      { service: "Cuaderno", account: "soporte@", for: { kind: "teams", names: ["Soporte"] } },
      "sign_in",
    );
    const authorizeUrl = await f.signInViaCard(f.s.alex, row.card_message_id);
    const done = await adminChangesWhile(
      cuaderno.id,
      "update app.mcp_servers set org_enabled = false where id = $1",
      () => f.finishSignIn(f.s.alex, authorizeUrl),
    );
    expect(done.location).toBe(`${WEB()}/chat/dm/${agent.orionDm}?m=${row.card_message_id}`);
    expect(await serverAudience(cuaderno.id)).toEqual([`user:${f.s.alexId}`]);
    expect(await sharedAccounts(cuaderno.id)).toEqual([]);
    expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "not_allowed" });
  });
});

describe("07.41 review HI-02: Undo of a shared connect is the shared disconnect, decided again", () => {
  const undo = (who: TestClient, requestId: string, undoHash: string): Promise<Res> =>
    who.request("POST", `/api/v1/connect/${requestId}/undo`, { undoHash });

  it("Víctor's company account: Undo removes it through 07.40's shared disconnect, once", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Notion", account: "undo@", for: { kind: "company" } },
      "sign_in",
    );
    const authorizeUrl = await f.signInViaCard(f.s.victor, row.card_message_id);
    expect((await f.finishSignIn(f.s.victor, authorizeUrl)).status).toBe(302);
    const account = (await sharedAccounts(notion.id)).find((a) => a.label === "undo@") as Json;
    expect(account).toMatchObject({ audience_kind: "company" });
    const receipt = await viewOf(f.s.victor, row.card_message_id);
    expect(receipt.undo).toMatchObject({ undoHash: expect.any(String) });

    const res = await undo(f.s.victor, row.id, receipt.undo.undoHash);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await sharedAccounts(notion.id)).some((a) => a.id === account.id)).toBe(false);
    const disconnected = await f.s.su.query(
      "select count(*)::int as n from app.audit_events where action = 'connector.account_disconnected' and resource_id = $1",
      [account.id],
    );
    expect(disconnected.rows[0]?.n).toBe(1);
    expect(await requestRow(row.id)).toMatchObject({ outcome: "undone", undo_hash: null, undo_until: null });
    expect(await viewOf(f.s.victor, row.card_message_id)).toMatchObject({
      outcome: "undone",
      undo: null,
      connectAgain: true,
    });
    expect((await undo(f.s.victor, row.id, receipt.undo.undoHash)).status).toBe(409);
  });

  it("a lead: Undo is decided again (403 without the right, nothing removed); a change since answers changed_since", async () => {
    const libreta = await f.registerService("Libreta", { audience: { kind: "user", userId: f.s.alexId } });
    await personalInstallOf(libreta.id, f.s.alexId);
    const row = await cardOf(
      await alexTurn(),
      { service: "Libreta", account: "deshacer@", for: { kind: "teams", names: ["Soporte"] } },
      "sign_in",
    );
    expect(
      (await f.finishSignIn(f.s.alex, await f.signInViaCard(f.s.alex, row.card_message_id))).status,
    ).toBe(302);
    const [account] = await sharedAccounts(libreta.id);
    expect(account).toMatchObject({ label: "deshacer@", targets: [`unit:${unit.soporte}`] });
    const receipt = await viewOf(f.s.alex, row.card_message_id);
    expect(receipt.undo).toMatchObject({ undoHash: expect.any(String) });

    await withDenies([{ userId: f.s.alexId, permission: "connector.share" }], async () => {
      const res = await undo(f.s.alex, row.id, receipt.undo.undoHash);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
    });
    expect(await sharedAccounts(libreta.id)).toHaveLength(1);
    expect(await requestRow(row.id)).toMatchObject({
      outcome: "connected",
      undo_hash: receipt.undo.undoHash,
    });

    // Víctor adds Ventas meanwhile: the account is no longer what Alex connected.
    await f.s.su.query(
      `insert into app.connector_account_audiences (organization_id, account_id, kind, target_id, created_by)
       values ($1, $2, 'unit', $3, $4)`,
      [f.s.orgA, account?.id, unit.ventas, f.s.victorId],
    );
    const res = await undo(f.s.alex, row.id, receipt.undo.undoHash);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("changed_since");
    expect(await sharedAccounts(libreta.id)).toHaveLength(1);
    expect((await viewOf(f.s.alex, row.card_message_id)).undo).toBeNull();
  });

  it("the company account is re-sealed with a newer sign-in after the receipt: Undo answers changed_since, nothing removed", async () => {
    const caballete = await f.registerService("Caballete");
    const row = await cardOf(
      await victorTurn(),
      { service: "Caballete", account: "caballete@", for: { kind: "company" } },
      "sign_in",
    );
    expect(
      (await f.finishSignIn(f.s.victor, await f.signInViaCard(f.s.victor, row.card_message_id))).status,
    ).toBe(302);
    const [connected] = await sharedAccounts(caballete.id);
    expect(connected).toMatchObject({ label: "caballete@", audience_kind: "company" });
    const receipt = await viewOf(f.s.victor, row.card_message_id);
    expect(receipt.undo).toMatchObject({ undoHash: expect.any(String) });

    // A newer sign-in re-sealed in place (07.40's `storeOrgConnection` re-seals a company account so): same row, a
    // new credential and `connected_at`. The receipt's Undo was offered for the account as it was connected.
    await f.s.su.query(
      "update app.connector_accounts set connected_at = connected_at + interval '1 minute', account_label = 'otra@' where id = $1",
      [connected?.id],
    );
    const [replaced] = await sharedAccounts(caballete.id);
    expect(replaced?.id).toBe(connected?.id);
    expect(replaced?.connected_at).not.toEqual(connected?.connected_at);

    const res = await undo(f.s.victor, row.id, receipt.undo.undoHash);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("changed_since");
    expect(await sharedAccounts(caballete.id)).toEqual([replaced]);
    expect(
      (
        await f.s.su.query(
          "select count(*)::int as n from app.audit_events where action = 'connector.account_disconnected' and resource_id = $1",
          [connected?.id],
        )
      ).rows[0]?.n,
    ).toBe(0);
    expect(await requestRow(row.id)).toMatchObject({ outcome: "connected", undo_hash: null });
    expect((await viewOf(f.s.victor, row.card_message_id)).undo).toBeNull();
  });
});

describe("07.41 review LO-07: a name the asker may not see answers like a name that names nobody", () => {
  it("Ana, who may not see the teams, names Soporte: the same answer as a team that does not exist, no candidates", async () => {
    await withDenies([{ userId: f.anaId, permission: "unit.read" }], async () => {
      const before = await world();
      const hidden = await f.connect(await anaTurn(), {
        service: "Notion",
        for: { kind: "teams", names: ["Soporte"] },
      });
      expect(hidden.body).toEqual({
        ok: false,
        code: "not_allowed",
        sentence: connectText("en", "model_name_not_found", { name: "Soporte" }),
      });
      const missing = await f.connect(await anaTurn(), {
        service: "Notion",
        for: { kind: "teams", names: ["Nadie"] },
      });
      expect(missing.body).toEqual({
        ok: false,
        code: "not_allowed",
        sentence: connectText("en", "model_name_not_found", { name: "Nadie" }),
      });
      expect(await world()).toEqual(before);
    });
  });
});

describe("07.41 review LO-03: one card per audience in a turn", () => {
  it("Víctor asks for Notion for himself, then for Soporte, in one turn: two cards, each stating its own audience", async () => {
    const ev = await victorTurn();
    const mine: Res = await f.connect(ev, { service: "Notion", account: "turno@", for: { kind: "me" } });
    expect(mine.body).toMatchObject({ ok: true, outcome: "card_posted", card: "sign_in" });
    const team: Res = await f.connect(ev, {
      service: "Notion",
      account: "turno@",
      for: { kind: "teams", names: ["Soporte"] },
    });
    expect(team.body).toMatchObject({ ok: true, outcome: "card_posted", card: "sign_in" });

    const rows = (await f.requests()).filter((r) => r.turn_event_id === ev.eventId);
    expect(rows.map((r) => r.audience)).toEqual(
      expect.arrayContaining([{ kind: "owner" }, { kind: "units", unitIds: [unit.soporte] }]),
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.card_message_id)).size).toBe(2);

    // The same call again answers its own card: still two.
    await f.connect(ev, { service: "Notion", account: "turno@", for: { kind: "teams", names: ["Soporte"] } });
    expect((await f.requests()).filter((r) => r.turn_event_id === ev.eventId)).toHaveLength(2);
  });
});

describe("07.41 gap B: a lead never opens their own install only to teams they are not in", () => {
  let cuaderno: Json;
  let turnoNoche = "";

  beforeAll(async () => {
    // "Turno noche" sits under Soporte, which Alex leads; Alex is a member of Soporte only, never of Turno noche.
    turnoNoche = (
      await ok(
        f.s.victor.request("POST", "/api/v1/units", {
          kind: "team",
          name: "Turno noche",
          parentId: unit.soporte,
        }),
      )
    ).id as string;
    cuaderno = await f.registerService("Cuaderno", { audience: { kind: "user", userId: f.s.alexId } });
    await personalInstallOf(cuaderno.id, f.s.alexId);
  });

  it("Alex for Turno noche alone: no sign-in card, the card says he would lose it and only an admin can share it", async () => {
    const before = await world();
    const row = await cardOf(
      await alexTurn(),
      { service: "Cuaderno", account: "noche@", for: { kind: "teams", names: ["Turno noche"] } },
      "choice",
    );
    expect(row.change).toMatchObject({ kind: "choice", question: "keeps_own_use", multi: false });
    // Only "Just for me": the company already holds the service (his own install), so no proposal could be accepted.
    expect(row.options.map((o: Json) => o.value)).toEqual([
      { kind: "audience", audience: { kind: "owner" } },
    ]);
    const view = await viewOf(f.s.alex, row.card_message_id);
    expect(view).toMatchObject({ widget: "choice", question: "keeps_own_use" });
    expect(view.options.map((o: Json) => o.label)).toEqual([connectText("en", "just_for_me")]);
    // Nothing started and nothing opened: the server audience is still Alex alone.
    expect(await world()).toEqual({ ...before, cards: before.cards + 1, requests: before.requests + 1 });
    expect(await serverAudience(cuaderno.id)).toEqual([`user:${f.s.alexId}`]);
  });

  it("Alex for Soporte and Turno noche: he stays in, so the sign-in card stands", async () => {
    const row = await cardOf(
      await alexTurn(),
      {
        service: "Cuaderno",
        account: "ambos@",
        for: { kind: "teams", names: ["Soporte", "Turno noche"] },
      },
      "sign_in",
    );
    expect(row.audience).toEqual({ kind: "units", unitIds: [unit.soporte, turnoNoche].sort() });
    expect(row.change).toMatchObject({ kind: "server_audience" });
  });
});
