import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connectText } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createFakeMcpRegistry,
  type FakeMcpRegistryHandler,
} from "../../../../../infra/fake-model/fake-mcp-registry.mjs";
import type { TestClient } from "../../testing";
import { type ConnectFixture, seedSharedZendesk, startConnectFixture } from "../../testing-connect";
import { assertNoGlobalFetch, auditRows, type Json, join, ok, type Res } from "../../testing-connectors";
import { syncRegistryMirror } from "../connectors";
import { applyRegistryRows, type RegistryApplyRow } from "../connectors/registry-mirror";
import { CONNECT_STATION } from "./connect-pipeline";
import { actionHashOf } from "./connect-requests";

/**
 * 07.41-20 (D-02, D-03, R-02, R-03, R-06; CC-11, CC-12; T-07.41-20-01 … -05): the choice decisions that resume the
 * connect pipeline, `POST /api/v1/connect/:requestId/choose {actionHash, optionIds}` → `{next: "card"} | {authorizeUrl}`
 * and `GET /api/v1/connect/:requestId/options?q=` → `{options, total}`.
 * - Every choice card resumes the pipeline from where it stopped, in one audited call (`connector.connect_decided`,
 *   `decision: "chosen"`, ids and codes only): which service, which template value, who it is for, which team, the
 *   over-reach, Ask an admin, which account and which ambiguous name.
 * - A tapped option's value is read only from the request's own stored options; an id it does not hold answers 400, a
 *   stale hash or a second choice 409, anyone but the asker 404.
 * - "Ask an admin" files the kept member proposal (`createConnectorProposal`) and turns the card into "I asked your
 *   admins"; it is offered only when a proposal can be accepted (R-02).
 *
 * Cast (organization A): Víctor (admin, Atlas); Ana (member, Nova); Alex leads Soporte (Orion); Ben is in Soporte, Sam
 * in Ventas. Ops is a department over Soporte, Ventas and one "Calidad"; Comercial has its own "Calidad". Eve is in
 * organization B.
 *
 * Real PostgreSQL + Redis; the fake OAuth MCP and the fake public registry in-process, reached only through egress.
 */

let f: ConnectFixture;
let registry: FakeMcpRegistryHandler | null = null;
let registryServer: Server;
let notion: Json;
const unit = { ops: "", soporte: "", ventas: "", calidadOps: "", comercial: "", calidadCom: "" };
const agent = { atlas: "", atlasDm: "", orion: "", orionDm: "" };

async function turn(who: TestClient, dm: string, agentId: string): Promise<Json> {
  return f.turnOf(who, dm, agentId, { text: `conecta algo ${randomUUID().slice(0, 6)}` });
}
const victorTurn = () => turn(f.s.victor, agent.atlasDm, agent.atlas);
const alexTurn = () => turn(f.s.alex, agent.orionDm, agent.orion);
const anaTurn = () => turn(f.ana, f.novaDm, f.novaId);

const requestRow = async (id: string) => (await f.requests()).find((r) => r.id === id) as Json;
const requestOf = async (ev: Json) => (await f.requests()).find((r) => r.turn_event_id === ev.eventId);
const viewOf = async (who: TestClient, messageId: string) =>
  (await ok(f.readCard(who, messageId))).connect as Json;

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

/** Calls `ocw_connections` and expects a posted card of `widget`; answers the request row. */
async function connectionsCardOf(ev: Json, body: Json, widget: string): Promise<Json> {
  const res: Res = await f.connections(ev, body);
  expect(res.body, JSON.stringify(res.body)).toMatchObject({
    ok: true,
    outcome: "card_posted",
    card: widget,
  });
  const row = await requestOf(ev);
  expect(row, "the new request").toBeTruthy();
  return row as Json;
}

/** The option of `row` whose server-held value matches `value` (partially). */
function optionOf(row: Json, value: Json): string {
  const hit = (row.options as Json[]).find((o) =>
    Object.entries(value).every(([k, v]) => JSON.stringify(o.value?.[k]) === JSON.stringify(v)),
  );
  expect(hit, `an option ${JSON.stringify(value)} in ${JSON.stringify(row.options)}`).toBeTruthy();
  return hit?.id as string;
}

const choose = (who: TestClient, row: Json, optionIds: string[], actionHash = row.action_hash as string) =>
  who.request("POST", `/api/v1/connect/${row.id}/choose`, { actionHash, optionIds });

const decidedAudits = async (requestId: string) =>
  (await auditRows(f.s, f.s.orgA, ["connector.connect_decided"])).filter((r) => r.resource_id === requestId);

const cardActionsOf = async (messageId: string) =>
  (
    await f.s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $2",
      [`cell:${f.s.orgA}`, messageId],
    )
  ).rows;

const proposalsOf = async (userId: string) =>
  (
    await f.s.su.query(
      "select * from app.connector_proposals where organization_id = $1 and proposer_user_id = $2 order by created_at",
      [f.s.orgA, userId],
    )
  ).rows as Json[];

/** The organization's switch (R-02), set as an admin does it: `PUT /api/v1/bot-policy` (07.41-12, `bot.manage`). */
async function setSwitch(on: boolean) {
  const saved = await ok(f.s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: on }));
  expect(saved.memberRegistryInstalls).toBe(on);
}

/** Public-list rows this suite adds next to the fake registry's own (key services: nothing is fetched). */
function extraRows(): RegistryApplyRow[] {
  const row = (name: string, title: string, url: string, extra: Partial<RegistryApplyRow> = {}) =>
    ({
      name,
      version: "1.0.0",
      title,
      description: null,
      website_url: null,
      remote_type: "streamable_http",
      remote_url_template: url,
      url_variables: {},
      header_inputs: [],
      status: "active",
      updated_at_registry: "2026-12-10T09:00:00Z",
      search_text: `${name} ${title}`.toLowerCase(),
      ...extra,
    }) as RegistryApplyRow;
  return [
    // A templated key service whose region is one of two fixed values: the which-workspace choice.
    row("io.github.fake/regionly", "Regionly", "https://{region}.region.test/mcp", {
      url_variables: { region: { isRequired: true, choices: ["eu", "us"] } },
      header_inputs: [{ name: "X-Region-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A plain key service asked for while the organization's switch is off.
    row("io.github.fake/offly", "Offly", "https://offly.example/mcp", {
      header_inputs: [{ name: "X-Offly-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
  ];
}

beforeAll(async () => {
  registryServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    if (!registry?.(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => registryServer.listen(0, "127.0.0.1", resolve));
  const port = (registryServer.address() as AddressInfo).port;
  try {
    f = await startConnectFixture({ OCW_MCP_REGISTRY_URL: `http://fake-mcp:${port}/registry` });
  } catch (err) {
    registryServer.close();
    throw err;
  }
  registry = createFakeMcpRegistry({
    tasksMcpUrl: `${f.s.fakeBase}/mcp-oauth/mcp`,
    keyedMcpUrl: `${f.s.fakeBase}/keyed/mcp`,
  });
  const core = f.s.stack.built.core;
  let synced = await syncRegistryMirror(core);
  for (let i = 0; synced.state === "busy" && i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    synced = await syncRegistryMirror(core);
  }
  expect(synced, JSON.stringify(synced)).toMatchObject({ state: "done" });
  const client = await core.db.pool.connect();
  try {
    const counts = { upserted: 0, removed: 0, hidden: 0, skipped: 0 };
    await applyRegistryRows(client, extraRows(), counts);
    expect(counts.upserted).toBe(2);
  } finally {
    client.release();
  }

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
  // Many asks by the same people in one file: the per-day caps are not what this file tests.
  await f.s.su.query("delete from app.agent_tool_calls where tool in ('ocw_connect', 'ocw_connections')");
  const redis = f.s.stack.built.core.bus.pub;
  for (const key of await redis.keys("ocw:rl:*connect-*")) await redis.del(key);
});

afterEach(async () => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
  await setSwitch(true);
});

afterAll(async () => {
  try {
    await f?.stop();
  } finally {
    registryServer?.closeAllConnections();
    await new Promise<void>((resolve) => registryServer?.close(() => resolve()));
  }
});

describe("who it is for: one tap and the same card carries on", () => {
  it("Víctor taps Just me: the same card becomes his own sign-in, audited once, no card action for the bot", async () => {
    const row = await cardOf(await victorTurn(), { service: "Notion", for: { kind: "ask" } }, "choice");
    const res = await choose(f.s.victor, row, [
      optionOf(row, { kind: "audience", audience: { kind: "owner" } }),
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ next: "card" });
    expect(await requestRow(row.id)).toMatchObject({
      id: row.id,
      card_message_id: row.card_message_id,
      widget: "sign_in",
      state: "idle",
      station: CONNECT_STATION.signIn,
      server_id: notion.id,
      audience: { kind: "owner" },
    });
    expect(await viewOf(f.s.victor, row.card_message_id)).toMatchObject({
      widget: "sign_in",
      audience: { kind: "me" },
    });
    const audits = await decidedAudits(row.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({ requestId: row.id, widget: "choice", decision: "chosen" });
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(0);
  });

  it("Víctor taps Whole company: a sign-in for the company, decided again", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Notion", account: "info@", for: { kind: "ask" } },
      "choice",
    );
    const res = await choose(f.s.victor, row, [
      optionOf(row, { kind: "audience", audience: { kind: "company" } }),
    ]);
    expect(res.body).toEqual({ next: "card" });
    expect(await requestRow(row.id)).toMatchObject({
      widget: "sign_in",
      label: "info@",
      audience: { kind: "company" },
    });
  });

  it("Víctor's company tap after losing the right to give it: 403 and the card fails, nothing shared", async () => {
    const row = await cardOf(await victorTurn(), { service: "Notion", for: { kind: "ask" } }, "choice");
    await f.s.su.query(
      `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
       values ($1, null, 'user', $2, 'mcp.manage', 'deny')`,
      [f.s.orgA, f.s.victorId],
    );
    try {
      const res = await choose(f.s.victor, row, [
        optionOf(row, { kind: "audience", audience: { kind: "company" } }),
      ]);
      expect(res.status).toBe(403);
      expect(await requestRow(row.id)).toMatchObject({
        widget: "choice",
        state: "failed",
        result_code: "not_allowed",
      });
    } finally {
      await f.s.su.query(
        "delete from app.permission_rules where organization_id = $1 and subject_id = $2 and permission = 'mcp.manage'",
        [f.s.orgA, f.s.victorId],
      );
    }
  });

  it("Víctor taps A team: the same card becomes a searchable multi-select of teams that commits into the sign-in", async () => {
    const row = await cardOf(await victorTurn(), { service: "Notion", for: { kind: "ask" } }, "choice");
    const res = await choose(f.s.victor, row, [optionOf(row, { kind: "pick_audience", pick: "teams" })]);
    expect(res.body).toEqual({ next: "card" });
    const moved = await requestRow(row.id);
    expect(moved).toMatchObject({ widget: "choice", state: "idle", station: CONNECT_STATION.rights });
    expect(moved.change).toMatchObject({
      kind: "choice",
      question: "which_team",
      multi: true,
      searchable: "teams",
      commit: "sign_in",
    });
    // Every team and department of the company, by stable id, never another organization's.
    expect((moved.options as Json[]).map((o) => o.value.id).sort()).toEqual(Object.values(unit).sort());
    const view = await viewOf(f.s.victor, row.card_message_id);
    expect(view).toMatchObject({ widget: "choice", multi: true, searchable: "teams", commit: "sign_in" });
    expect(view.total).toBe(6);
    expect(JSON.stringify(view)).not.toContain(unit.soporte);
  });

  it("Víctor taps Some people: a multi-select of active people", async () => {
    const row = await cardOf(await victorTurn(), { service: "Notion", for: { kind: "ask" } }, "choice");
    await ok(choose(f.s.victor, row, [optionOf(row, { kind: "pick_audience", pick: "people" })]));
    const moved = await requestRow(row.id);
    expect(moved.change).toMatchObject({ question: "which_people", multi: true, searchable: "people" });
    const ids = (moved.options as Json[]).map((o) => o.value.id);
    expect(ids).toEqual(expect.arrayContaining([f.anaId, f.benId, f.s.samId, f.s.alexId]));
    expect(ids).not.toContain(f.s.victorId);
  });

  it("an ambiguous team name: the tapped candidate is the team, and the card becomes its sign-in", async () => {
    const row = await cardOf(
      await victorTurn(),
      { service: "Notion", account: "calidad@", for: { kind: "teams", names: ["Calidad"] } },
      "choice",
    );
    await ok(choose(f.s.victor, row, [optionOf(row, { kind: "name", id: unit.calidadOps })]));
    expect(await requestRow(row.id)).toMatchObject({
      widget: "sign_in",
      server_id: notion.id,
      audience: { kind: "units", unitIds: [unit.calidadOps] },
    });
  });
});

describe("over-reach: Just for me, or Ask an admin only when a proposal can be accepted (R-02)", () => {
  it("Ana for the company on Notion (the company already has it): only Just for me, which makes her own sign-in", async () => {
    const row = await cardOf(await anaTurn(), { service: "Notion", for: { kind: "company" } }, "choice");
    expect(row.change).toMatchObject({ question: "over_reach" });
    expect((row.options as Json[]).map((o) => o.value)).toEqual([
      { kind: "audience", audience: { kind: "owner" } },
    ]);
    await ok(choose(f.ana, row, [optionOf(row, { kind: "audience" })]));
    expect(await requestRow(row.id)).toMatchObject({
      widget: "sign_in",
      server_id: notion.id,
      audience: { kind: "owner" },
    });
  });

  it("Ana for the company on Linear (a reviewed service nobody added): Ask an admin files her proposal", async () => {
    const row = await cardOf(await anaTurn(), { service: "Linear", for: { kind: "company" } }, "choice");
    expect((row.options as Json[]).map((o) => o.value)).toEqual([
      { kind: "audience", audience: { kind: "owner" } },
      { kind: "ask_admin" },
    ]);
    const view = await viewOf(f.ana, row.card_message_id);
    expect(JSON.stringify(view)).not.toContain("linear.app");
    const before = (await proposalsOf(f.anaId)).length;
    const res = await choose(f.ana, row, [optionOf(row, { kind: "ask_admin" })]);
    expect(res.body).toEqual({ next: "card" });
    const proposals = await proposalsOf(f.anaId);
    expect(proposals).toHaveLength(before + 1);
    expect(proposals.at(-1)).toMatchObject({
      source: "directory",
      directory_id: "linear-mcp",
      url: "https://mcp.linear.app/mcp",
      status: "pending",
      conversation_id: f.novaDm,
      agent_id: f.novaId,
    });
    expect(await requestRow(row.id)).toMatchObject({
      widget: "receipt",
      state: "done",
      outcome: "asked_admin",
      undo_hash: null,
    });
    expect(await viewOf(f.ana, row.card_message_id)).toMatchObject({
      widget: "receipt",
      outcome: "asked_admin",
      undo: null,
      connectAgain: false,
    });
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(0);
  });

  it("a proposal refused anyway (someone asked first): the card shows the fixed failed line, nothing filed", async () => {
    const ev = await f.turnOf(f.ben, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte conecta Linear para todos",
    });
    const row = await cardOf(ev, { service: "Linear", for: { kind: "company" } }, "choice");
    const before = (await proposalsOf(f.benId)).length;
    // Ana's proposal for the same address is still pending: Ben's is refused (`already_proposed`).
    const res = await choose(f.ben, row, [optionOf(row, { kind: "ask_admin" })]);
    expect(res.body).toEqual({ next: "card" });
    expect(await proposalsOf(f.benId)).toHaveLength(before);
    expect(await requestRow(row.id)).toMatchObject({
      widget: "choice",
      state: "failed",
      result_code: "not_allowed",
    });
    expect((await viewOf(f.ben, row.card_message_id)).error).toEqual({
      code: "not_allowed",
      retryable: false,
    });
  });

  it("the switch is off: Ask an admin files a public-list proposal", async () => {
    await setSwitch(false);
    const row = await cardOf(await anaTurn(), { service: "Offly" }, "choice");
    expect(row.change).toMatchObject({ question: "registry_off_ask_admin" });
    await ok(choose(f.ana, row, [optionOf(row, { kind: "ask_admin" })]));
    expect((await proposalsOf(f.anaId)).at(-1)).toMatchObject({
      source: "registry",
      registry_name: "io.github.fake/offly",
      url: "https://offly.example/mcp",
      status: "pending",
    });
    expect(await requestRow(row.id)).toMatchObject({ widget: "receipt", outcome: "asked_admin" });
    // Nothing was installed.
    const servers = await f.s.su.query(
      "select id from app.mcp_servers where url = 'https://offly.example/mcp'",
    );
    expect(servers.rows).toHaveLength(0);
  });
});

describe("which service and which template value", () => {
  it("Ana taps the public-list row, then its region: the same card becomes the key field for the filled address", async () => {
    const row = await cardOf(await anaTurn(), { service: "Regionly", way: "public_list" }, "choice");
    expect(row.change).toMatchObject({ question: "which_service" });
    await ok(choose(f.ana, row, [optionOf(row, { kind: "service" })]));
    const asked = await requestRow(row.id);
    expect(asked).toMatchObject({ widget: "choice", state: "idle", card_message_id: row.card_message_id });
    expect(asked.change).toMatchObject({ question: "which_workspace" });
    expect((asked.options as Json[]).map((o) => o.label)).toEqual(["eu", "us"]);

    await ok(choose(f.ana, asked, [optionOf(asked, { kind: "template", value: "eu" })]));
    const keyed = await requestRow(row.id);
    expect(keyed).toMatchObject({ widget: "secret", state: "idle", way_in: "key" });
    const [server] = (await f.s.su.query("select * from app.mcp_servers where id = $1", [keyed.server_id]))
      .rows as Json[];
    expect(server).toMatchObject({ url: "https://eu.region.test/mcp", created_by: f.anaId });
    const audits = await decidedAudits(row.id);
    expect(audits.map((a) => a.metadata.decision)).toEqual(["chosen", "chosen"]);
  });
});

describe("ocw_connections: which account and which name resume the confirmation", () => {
  let zendesk: Json;
  let info: Json;
  let soporte: Json;

  beforeAll(async () => {
    const audience = { kind: "units" as const, unitIds: [unit.soporte] };
    ({ server: zendesk, account: info } = await seedSharedZendesk(f, { audience, label: "info@" }));
    ({ account: soporte } = await seedSharedZendesk(f, { audience, label: "soporte@" }));
  });

  it("which account: the tapped account gets the confirmation of the same change", async () => {
    const row = await connectionsCardOf(
      await victorTurn(),
      { action: "grant", service: "Zendesk", for: { kind: "teams", names: ["Ventas"] } },
      "choice",
    );
    expect(row.change).toMatchObject({ question: "which_account" });
    expect(await ok(choose(f.s.victor, row, [optionOf(row, { accountId: info.id })]))).toEqual({
      next: "card",
    });
    const confirm = await requestRow(row.id);
    expect(confirm).toMatchObject({
      intent: "connections",
      widget: "confirm",
      state: "idle",
      server_id: zendesk.id,
      account_id: info.id,
      label: "info@",
      change: {
        kind: "grant",
        target: { kind: "units", unitIds: [unit.ventas] },
        after: { kind: "units", unitIds: [unit.soporte, unit.ventas].sort() },
      },
    });
    expect(confirm.action_hash).not.toBe(row.action_hash);
    expect(await viewOf(f.s.victor, row.card_message_id)).toMatchObject({
      widget: "confirm",
      change: "grant",
    });
  });

  it("which team: the tapped candidate is the target of the confirmation", async () => {
    const row = await connectionsCardOf(
      await victorTurn(),
      {
        action: "grant",
        service: "Zendesk",
        account: "soporte@",
        for: { kind: "teams", names: ["Calidad"] },
      },
      "choice",
    );
    expect(row.change).toMatchObject({ question: "which_team" });
    await ok(choose(f.s.victor, row, [optionOf(row, { kind: "unit", id: unit.calidadCom })]));
    expect(await requestRow(row.id)).toMatchObject({
      widget: "confirm",
      account_id: soporte.id,
      change: { kind: "grant", target: { kind: "units", unitIds: [unit.calidadCom] } },
    });
  });
});

describe("only the asker, only the card's own options, once", () => {
  let row: Json;

  beforeEach(async () => {
    row = await cardOf(await victorTurn(), { service: "Notion", for: { kind: "ask" } }, "choice");
  });

  it("an option id the request does not hold: 400; two ids on a single choice: 400; nothing moves", async () => {
    expect((await choose(f.s.victor, row, ["AAAAAAAAAAAAAAAAAAAAAA"])).status).toBe(400);
    const ids = (row.options as Json[]).map((o) => o.id as string);
    expect((await choose(f.s.victor, row, ids.slice(0, 2))).status).toBe(400);
    expect(await requestRow(row.id)).toMatchObject({ widget: "choice", state: "idle" });
    expect(await decidedAudits(row.id)).toHaveLength(0);
  });

  it("a stale hash: 409; choosing twice: 409", async () => {
    const id = optionOf(row, { kind: "audience", audience: { kind: "owner" } });
    expect((await choose(f.s.victor, row, [id], "0".repeat(64))).status).toBe(409);
    await ok(choose(f.s.victor, row, [id]));
    const again = await choose(f.s.victor, row, [id]);
    expect(again.status).toBe(409);
    expect(await decidedAudits(row.id)).toHaveLength(1);
  });

  it("Ben and Eve (another organization): 404, nothing moves", async () => {
    const id = optionOf(row, { kind: "audience", audience: { kind: "owner" } });
    expect((await choose(f.ben, row, [id])).status).toBe(404);
    expect((await choose(f.s.eve, row, [id])).status).toBe(404);
    expect(await requestRow(row.id)).toMatchObject({ widget: "choice", state: "idle" });
  });

  it("an expired card: 409 card_expired, marked expired", async () => {
    await f.s.su.query(
      "update app.connect_requests set expires_at = now() - interval '1 minute' where id = $1",
      [row.id],
    );
    const res = await choose(f.s.victor, row, [optionOf(row, { kind: "audience" })]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "card_expired" } });
    expect(await requestRow(row.id)).toMatchObject({ state: "expired" });
  });
});

// ---------------------------------------------------------------- Task 2: the multi-select and its search

const options = (who: TestClient, row: Json, q: string) =>
  who.request("GET", `/api/v1/connect/${row.id}/options?q=${encodeURIComponent(q)}`);
const flowOf = async (requestId: string) =>
  (await f.flowRecords()).find((r) => (r.connect as Json | undefined)?.requestId === requestId);

/** Asks `ask` for Notion with no audience and taps "A team" / "Some people": answers the multi-select's row. */
async function multiSelect(
  who: TestClient,
  ask: () => Promise<Json>,
  pick: "teams" | "people",
  service = "Notion",
): Promise<Json> {
  const row = await cardOf(await ask(), { service, account: `${pick}@`, for: { kind: "ask" } }, "choice");
  await ok(choose(who, row, [optionOf(row, { kind: "pick_audience", pick })]));
  return requestRow(row.id);
}

describe("a multi-select commits straight into the sign-in (R-03)", () => {
  it("Víctor searches 'sop', checks Soporte and taps the commit: one call answers where to sign in", async () => {
    const row = await multiSelect(f.s.victor, victorTurn, "teams");
    const found = await ok(options(f.s.victor, row, "sop"));
    expect(found.total).toBe(1);
    expect(found.options).toEqual([
      {
        id: optionOf(row, { kind: "unit", id: unit.soporte }),
        label: "Soporte",
        detail: connectText(row.language, "cta_n_people", { n: "2" }),
      },
    ]);
    // Opaque ids only: never a unit's stable id.
    expect(JSON.stringify(found)).not.toContain(unit.soporte);

    const res = await choose(f.s.victor, row, [found.options[0].id]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body ?? {})).toEqual(["authorizeUrl"]);
    expect(String(res.body?.authorizeUrl).startsWith(`${f.s.fakeBase}/mcp-oauth/`)).toBe(true);
    const signing = await requestRow(row.id);
    expect(signing).toMatchObject({
      widget: "sign_in",
      state: "pending",
      server_id: notion.id,
      label: "teams@",
      audience: { kind: "units", unitIds: [unit.soporte] },
    });
    expect(await flowOf(row.id)).toMatchObject({
      principal: "organization",
      userId: f.s.victorId,
      shared: { label: "teams@", audience: { kind: "units", unitIds: [unit.soporte] } },
      connect: { requestId: row.id, actionHash: signing.action_hash },
    });
    expect((await decidedAudits(row.id)).map((a) => a.metadata.decision)).toEqual([
      "chosen",
      "chosen",
      "started",
    ]);
    expect(await cardActionsOf(row.card_message_id)).toHaveLength(0);
  });

  it("a search result is stored on the request, so a team created after the card can be found and chosen", async () => {
    const row = await multiSelect(f.s.victor, victorTurn, "teams");
    const norte = (
      await ok(
        f.s.victor.request("POST", "/api/v1/units", {
          kind: "team",
          name: "Soporte Norte",
          parentId: unit.ops,
        }),
      )
    ).id as string;
    const found = await ok(options(f.s.victor, row, "norte"));
    expect(found.options.map((o: Json) => o.label)).toEqual(["Soporte Norte"]);
    const again = await ok(options(f.s.victor, row, "soporte"));
    // The same team keeps its id from one search to the next.
    expect(again.options.find((o: Json) => o.label === "Soporte Norte")?.id).toBe(found.options[0].id);
    const stored = await requestRow(row.id);
    expect((stored.options as Json[]).find((o) => o.id === found.options[0].id)?.value).toEqual({
      kind: "unit",
      id: norte,
    });
    await f.s.su.query("delete from app.org_units where id = $1", [norte]);
  });

  it("an empty selection is refused by the body (400)", async () => {
    const row = await multiSelect(f.s.victor, victorTurn, "teams");
    expect((await choose(f.s.victor, row, [])).status).toBe(400);
  });

  it("Alex (a lead) sees only the teams he leads; another card's id is 400; Soporte once he no longer leads it is 403", async () => {
    const row = await multiSelect(f.s.alex, alexTurn, "teams");
    expect((row.options as Json[]).map((o) => o.value)).toEqual([{ kind: "unit", id: unit.soporte }]);
    expect(await ok(options(f.s.alex, row, ""))).toMatchObject({ total: 1 });
    expect((await ok(options(f.s.alex, row, "ventas"))).options).toEqual([]);

    const victors = await multiSelect(f.s.victor, victorTurn, "teams");
    const ventas = optionOf(victors, { kind: "unit", id: unit.ventas });
    expect((await choose(f.s.alex, row, [ventas])).status).toBe(400);

    await f.s.su.query(
      "update app.unit_memberships set role = 'member' where unit_id = $1 and user_id = $2",
      [unit.soporte, f.s.alexId],
    );
    try {
      const res = await choose(f.s.alex, row, [optionOf(row, { kind: "unit", id: unit.soporte })]);
      expect(res.status).toBe(403);
      expect(await requestRow(row.id)).toMatchObject({
        widget: "choice",
        state: "failed",
        result_code: "not_allowed",
      });
      expect(await flowOf(row.id)).toBeUndefined();
    } finally {
      await f.s.su.query(
        "update app.unit_memberships set role = 'lead' where unit_id = $1 and user_id = $2",
        [unit.soporte, f.s.alexId],
      );
    }
  });

  it("people search answers active members only, with their team, and commits into a sign-in for them", async () => {
    const [, beaId] = await join(f.s, "bea@example.test", "Bea Ortiz");
    await f.s.su.query(
      "update app.org_members set deactivated_at = now() where organization_id = $1 and user_id = $2",
      [f.s.orgA, beaId],
    );
    const row = await multiSelect(f.s.victor, victorTurn, "people");
    const found = await ok(options(f.s.victor, row, "ort"));
    expect(found).toMatchObject({ total: 1, options: [{ label: "Ben Ortega", detail: "Soporte" }] });
    const res = await choose(f.s.victor, row, [found.options[0].id]);
    expect(Object.keys(res.body ?? {})).toEqual(["authorizeUrl"]);
    expect(await requestRow(row.id)).toMatchObject({
      widget: "sign_in",
      state: "pending",
      audience: { kind: "people", userIds: [f.benId] },
    });
  });

  it("the search answers the asker only: Ben and Eve get 404; a single choice has no search (409)", async () => {
    const row = await multiSelect(f.s.victor, victorTurn, "teams");
    expect((await options(f.ben, row, "sop")).status).toBe(404);
    expect((await options(f.s.eve, row, "sop")).status).toBe(404);
    const single = await cardOf(await victorTurn(), { service: "Notion", for: { kind: "ask" } }, "choice");
    expect((await options(f.s.victor, single, "sop")).status).toBe(409);
  });
});

describe("the commit starts the sign-in only when the sign-in card has nothing new to say (security review, 07.41-20)", () => {
  let pizarra: Json;
  let lista: Json;

  beforeAll(async () => {
    // An admin's server for Soporte and Comercial only (Víctor joins Comercial; Sam, in Ventas, may not use it), and an
    // OAuth server installed from the public list (its sign-in card shows the host and "not reviewed").
    await ok(
      f.s.victor.request("POST", `/api/v1/units/${unit.comercial}/members`, {
        userId: f.s.victorId,
        role: "member",
      }),
    );
    pizarra = await f.registerService("Pizarra", {
      audience: { kind: "units", unitIds: [unit.soporte, unit.comercial] },
    });
    lista = await f.registerService("Lista");
    await f.s.su.query("update app.mcp_servers set registry_name = 'io.github.fake/lista' where id = $1", [
      lista.id,
    ]);
  });

  it("an admin picks Sam on a server Sam may not use: the card says it opens to the whole company, no sign-in yet", async () => {
    const row = await multiSelect(f.s.victor, victorTurn, "people", "Pizarra");
    const found = await ok(options(f.s.victor, row, "sam"));
    const res = await choose(f.s.victor, row, [found.options[0].id]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ next: "card" });
    const signing = await requestRow(row.id);
    expect(signing).toMatchObject({
      widget: "sign_in",
      state: "idle",
      server_id: pizarra.id,
      audience: { kind: "people", userIds: [f.s.samId] },
      change: { kind: "server_audience", to: { kind: "everyone" } },
    });
    expect(await flowOf(row.id)).toBeUndefined();
    expect(await viewOf(f.s.victor, signing.card_message_id as string)).toMatchObject({
      widget: "sign_in",
      opensServer: "company",
    });
    // The person taps the sign-in card they now see, with its own hash.
    expect(await f.signInViaCard(f.s.victor, signing.card_message_id as string)).toContain("/mcp-oauth/");
  });

  it("a public-list server: the card shows its host and 'not reviewed' first, bound into the hash", async () => {
    const row = await multiSelect(f.s.victor, victorTurn, "teams", "Lista");
    const found = await ok(options(f.s.victor, row, "sop"));
    const res = await choose(f.s.victor, row, [found.options[0].id]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ next: "card" });
    const signing = await requestRow(row.id);
    const unreviewed = { host: new URL(lista.url as string).hostname, publisher: "io.github.fake" };
    expect(signing).toMatchObject({ widget: "sign_in", state: "idle", candidate: { unreviewed } });
    expect(await flowOf(row.id)).toBeUndefined();
    expect(await viewOf(f.s.victor, signing.card_message_id as string)).toMatchObject({ unreviewed });
    const bound: Parameters<typeof actionHashOf>[0] = {
      requestId: row.id as string,
      serverId: lista.id as string,
      label: "teams@",
      audience: { kind: "units", unitIds: [unit.soporte] },
      wayIn: signing.way_in as Parameters<typeof actionHashOf>[0]["wayIn"],
    };
    expect(signing.action_hash).toBe(actionHashOf({ ...bound, unreviewed }));
    expect(signing.action_hash).not.toBe(actionHashOf(bound));
  });

  it("a plain team on a catalog server Soporte may use: still one call to the sign-in", async () => {
    const row = await multiSelect(f.s.victor, victorTurn, "teams", "Pizarra");
    const found = await ok(options(f.s.victor, row, "sop"));
    const res = await choose(f.s.victor, row, [found.options[0].id]);
    expect(Object.keys(res.body ?? {})).toEqual(["authorizeUrl"]);
    expect(await requestRow(row.id)).toMatchObject({ widget: "sign_in", state: "pending", change: null });
  });
});

it("resumes the agent with the API draft request after an admin chooses Just me, exactly once", async () => {
  const row = await cardOf(
    await victorTurn(),
    { service: "Warehouse Custom", for: { kind: "ask" } },
    "choice",
  );
  const pick = [optionOf(row, { kind: "audience", audience: { kind: "owner" } })];
  expect((await choose(f.s.victor, row, pick)).status).toBe(200);
  expect(await requestRow(row.id)).toMatchObject({
    state: "done",
    outcome: "has_api",
    audience: { kind: "owner" },
    card_message_id: row.card_message_id,
  });
  expect((await choose(f.s.victor, row, pick)).status).toBe(409);
  const events = await cardActionsOf(row.card_message_id);
  expect(events).toHaveLength(1);
  expect(events[0]?.payload.message.text).toContain("ocw_api_draft");
  expect(events[0]?.payload.message.text).toContain(row.id);
  expect(events[0]?.payload.cardAction.connected).toBeUndefined();
});
