import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  BUILTIN_TOOLS,
  CONNECTOR_FIND_LIMITS,
  CONNECTOR_FIND_SENTENCES,
  type ConnectorFindRefusal,
} from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createFakeMcpRegistry,
  type FakeMcpRegistryHandler,
  HOLDED_LOOKALIKE_NAMES,
  HOSTILE_DESCRIPTION,
} from "../../../../../infra/fake-model/fake-mcp-registry.mjs";
import { mcpRegistryCacheKey } from "../../lib/mcp-registry";
import { finishFixtureTurns, type TestClient } from "../../testing";
import {
  assertNoGlobalFetch,
  auditRows,
  type ConnectorsStack,
  type Json,
  join,
  ok,
  type Res,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { confirmedVault } from "../../testing-vault";
import { installForAsker } from "../connectors";

/**
 * 07.26-14 (AGS4-04, AGS4-07; D-25, D-26, D-34, D-61): `ocw_connector_find`, the cell route `POST
 * /agent-channel/v1/connectors/find` and the person's `POST /api/v1/connectors/find`. A bot asked "connect Holded" looks
 * in the organization's catalog first (the asker's state, the unchanged Connect card), then the public MCP registry
 * (the in-process fake, reached only through the egress guard, cached in Redis), then OCW's curated directory, then the
 * asker's keychain; the model gets trusted fields only, and one platform-owned `connector_offer` card puts the vendor's
 * "Checked by OCW" server first. Real PostgreSQL + Redis.
 *
 * Cast (organization A): Sam = `s.victor` (admin: `mcp.manage`, `bot.configure`); Ana and Mia are standard members;
 * Nova is Ana's personal agent; Finanzas is a team bot Sam creates. Leo = `s.eve` (organization B).
 */

const CELL_TOKEN = "ocw-test-cell-token-connector-find-0123456789abcdef";
const TOOL = BUILTIN_TOOLS.connectorFind;

let s: ConnectorsStack;
let registry: FakeMcpRegistryHandler;
let registryServer: Server;
let ana: TestClient;
let anaId = "";
let mia: TestClient;
let miaId = "";
let novaId = "";
let novaDm = "";
let finanzasId = "";
let samFinanzasDm = "";
let financeChannel = "";

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

/** `who` writes in `conversationId` (mentioning `agentId` when asked); `agentId`'s one delivered turn, with the tool. */
async function turnOf(
  who: TestClient,
  conversationId: string,
  agentId: string,
  opts: { mention?: boolean; text?: string } = {},
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(s.stack, s.su, conversationId);
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: opts.text ?? `connect Holded ${randomUUID().slice(0, 6)}`,
      ...(opts.mention ? { mentions: [{ kind: "agent", id: agentId }] } : {}),
    }),
  );
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
      [`cell:${s.orgA}`, msg.id, agentId],
    )
  ).rows;
  expect(rows, `one delivered turn of ${agentId}`).toHaveLength(1);
  const ev = rows[0].payload as Json;
  // Puts the tool on the stored turn (a no-op once the turn was offered it).
  await s.su.query(
    "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
    [ev.eventId, TOOL],
  );
  return ev;
}

const find = (ev: Json, query = "Holded") =>
  cell("/connectors/find", { eventId: ev.eventId, agentId: ev.agent.id, query });

async function findOk(ev: Json, query = "Holded"): Promise<Json> {
  const res = await find(ev, query);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
  return res.body?.result as Json;
}

const refusalOf = (code: ConnectorFindRefusal) => ({
  ok: false,
  code,
  sentence: CONNECTOR_FIND_SENTENCES[code],
});

/** The platform cards a bot posted in `conversationId` (any thread), oldest first. */
const cardsIn = async (conversationId: string, kind?: string) =>
  (
    await s.su.query(
      `select c.message_id, c.kind, c.title, c.fields, c.platform_owned, c.status, c.status_label, m.body, m.thread_id
         from app.message_cards c join app.messages m on m.id = c.message_id
        where (m.conversation_id = $1 or m.conversation_id in (select id from app.conversations where parent_conversation_id = $1))
          ${kind ? "and c.kind = $2" : ""}
        order by m.created_at`,
      kind ? [conversationId, kind] : [conversationId],
    )
  ).rows as Json[];

const toolCalls = async (eventId: string) =>
  (
    await s.su.query(
      "select decision, reason, status from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
      [eventId, TOOL],
    )
  ).rows as Json[];

const readCard = (who: TestClient, messageId: string) => who.request("GET", `/api/v1/cards/${messageId}`);

beforeAll(async () => {
  registry = createFakeMcpRegistry();
  registryServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    if (!registry(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => registryServer.listen(0, "127.0.0.1", resolve));
  const port = (registryServer.address() as AddressInfo).port;
  try {
    s = await startConnectorsStack({
      env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MCP_REGISTRY_URL: `http://fake-mcp:${port}/registry` },
    });
  } catch (err) {
    registryServer.close();
    throw err;
  }
  [ana, anaId] = await join(s, "ana@example.test", "Ana Ruiz");
  [mia, miaId] = await join(s, "mia@example.test", "Mia Sol");
  const nova = await ok(ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  finanzasId = (
    await ok(
      s.victor.request("POST", "/api/v1/agents", {
        name: "Finanzas",
        username: "finanzas",
        instructions: "You are Finanzas.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id as string;
  await s.su.query("update app.agents set status = 'ready' where id = any($1)", [[novaId, finanzasId]]);
  samFinanzasDm = (
    await ok(s.victor.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: finanzasId }] }))
  ).id as string;
  financeChannel = (
    await ok(s.victor.request("POST", "/api/v1/channels", { name: "finance", visibility: "private" }))
  ).id as string;
  for (const member of [
    { kind: "agent", id: finanzasId },
    { kind: "user", id: anaId },
    { kind: "user", id: miaId },
  ]) {
    await ok(s.victor.request("POST", `/api/v1/channels/${financeChannel}/members`, member));
  }
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(s);
});

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    registryServer?.closeAllConnections();
    await new Promise<void>((resolve) =>
      registryServer ? registryServer.close(() => resolve()) : resolve(),
    );
  }
});

// ---------------------------------------------------------------- Task 1 (tracer)

describe("tracer: Ana asks Nova for Holded and gets one offer card with the vendor's server first", () => {
  let ev: Json;
  let result: Json;

  it("catalog empty: the registry's lookalikes and the directory's Holded, merged by URL, at most 5 per group; one platform-owned connector_offer card, propose, the Checked by Tandem candidate first and selected", async () => {
    registry.control({ reset: true });
    ev = await turnOf(ana, novaDm, novaId);
    result = await findOk(ev);

    expect(result.catalog).toEqual([]);
    expect(result.registryState).toBe("ok");
    expect(result.card).toBe("offer");
    for (const group of ["catalog", "directory", "registry", "keys"]) {
      expect((result[group] as Json[]).length).toBeLessThanOrEqual(CONNECTOR_FIND_LIMITS.perGroup);
    }
    expect(result.directory).toContainEqual({
      name: "Holded",
      host: "mcp.holded.com",
      auth: "oauth",
      state: "not_in_catalog",
      checked: true,
    });
    // The vendor's own registry record (same normalised URL) merged into the directory entry: not listed twice.
    expect((result.registry as Json[]).map((r) => r.name).sort()).toEqual([...HOLDED_LOOKALIKE_NAMES].sort());
    for (const r of result.registry as Json[]) {
      expect(Object.keys(r).sort()).toEqual(["auth", "checked", "host", "name", "state"]);
      expect(r).toMatchObject({ checked: false, state: "not_in_catalog", auth: "unknown" });
      expect(r.host).not.toBe("mcp.holded.com");
    }
    expect(JSON.stringify(result)).not.toContain(HOSTILE_DESCRIPTION);
    expect(JSON.stringify(result)).not.toContain("official bridge");

    const cards = await cardsIn(novaDm, "connector_offer");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      platform_owned: true,
      title: "Holded isn't connected yet",
      status: "info",
      status_label: "Not set up",
    });
    expect(cards[0]?.body).not.toContain(HOSTILE_DESCRIPTION);

    const card = await ok(readCard(ana, cards[0]?.message_id));
    const offer = card.connectorOffer as Json;
    expect(offer).toMatchObject({
      serviceName: "Holded",
      variant: "propose",
      selectedIndex: 0,
      state: "ready",
      askerName: "Ana Ruiz",
    });
    expect(offer.candidates[0]).toMatchObject({
      source: "directory",
      name: "Holded",
      host: "mcp.holded.com",
      auth: "oauth",
      checked: true,
    });
    const rest = (offer.candidates as Json[]).slice(1);
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.length).toBeLessThanOrEqual(CONNECTOR_FIND_LIMITS.perGroup);
    for (const c of rest) expect(c).toMatchObject({ source: "registry", checked: false });
    expect((offer.candidates as Json[]).filter((c) => c.host === "mcp.holded.com")).toHaveLength(1);
    // The publisher's text reaches the card only as plain text, at most 100 characters.
    for (const c of offer.candidates as Json[]) {
      if (c.description !== null) expect((c.description as string).length).toBeLessThanOrEqual(100);
    }

    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null, status: "ok" }]);
  });

  it("Redis holds one mcp-registry:v1:<sha256> key; the same find again makes no new registry request and posts no second card", async () => {
    const redis = s.stack.built.core.bus.pub;
    const keys = await redis.keys("mcp-registry:v1:*");
    expect(keys).toEqual([mcpRegistryCacheKey("Holded")]);
    const hits = registry.state().hits;
    expect(hits).toBe(1);
    const again = await findOk(ev);
    expect(again).toEqual(result);
    expect(registry.state().hits).toBe(hits);
    expect(await cardsIn(novaDm, "connector_offer")).toHaveLength(1);
  });

  it("the find never taints the turn, and a find on a turn already tainted is still allowed", async () => {
    const tainted = async (eventId: string) =>
      (await s.su.query("select tainted from app.agent_turns where event_id = $1", [eventId])).rows[0]
        ?.tainted as boolean;
    expect(await tainted(ev.eventId)).toBe(false);
    const other = await turnOf(ana, novaDm, novaId);
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [other.eventId]);
    await findOk(other);
    expect(await tainted(other.eventId)).toBe(true);
    expect((await toolCalls(other.eventId)).map((c) => c.decision)).toEqual(["allowed"]);
  });
});

describe("variants and the catalog", () => {
  it("admin variant: Sam asks Finanzas in his DM → the offer card's variant is add", async () => {
    const ev = await turnOf(s.victor, samFinanzasDm, finanzasId);
    await findOk(ev);
    const cards = await cardsIn(samFinanzasDm, "connector_offer");
    expect(cards).toHaveLength(1);
    const card = await ok(readCard(s.victor, cards[0]?.message_id));
    expect(card.connectorOffer).toMatchObject({ variant: "add", selectedIndex: 0, state: "ready" });
  });

  it("too short: `xx` never asks the registry (state too_short) and posts no card", async () => {
    registry.control({ reset: true });
    const ev = await turnOf(ana, novaDm, novaId);
    const before = (await cardsIn(novaDm)).length;
    const result = await findOk(ev, "xx");
    expect(result.registryState).toBe("too_short");
    expect(result.registry).toEqual([]);
    expect(result.card).toBeUndefined();
    expect(registry.state().hits).toBe(0);
    expect((await cardsIn(novaDm)).length).toBe(before);
  });

  it("catalog first: a per-member Holded in the catalog is listed with Ana's state not_connected, the Connect card is posted and no offer card", async () => {
    const server = await registerConnector(s, { name: "Holded" });
    try {
      const ev = await turnOf(ana, novaDm, novaId);
      const offersBefore = (await cardsIn(novaDm, "connector_offer")).length;
      const result = await findOk(ev);
      expect(result.catalog).toEqual([
        { name: "Holded", host: "fake-mcp", auth: "oauth", state: "not_connected", checked: true },
      ]);
      expect(result.card).toBe("connect");
      expect((await cardsIn(novaDm, "connector_offer")).length).toBe(offersBefore);
      const connect = (await cardsIn(novaDm, "generic")).filter(
        (c) => c.title === "Connect your Holded account",
      );
      expect(connect).toHaveLength(1);
      const keyed = (
        await s.su.query("select client_message_id from app.messages where id = $1", [connect[0]?.message_id])
      ).rows[0] as Json;
      expect(keyed.client_message_id).toBe(`card:connect:${ev.eventId}:${server.id}`);

      // Leo (organization B) never sees Acme's catalog: his own find lists nothing of it.
      const leo = await ok(s.eve.request("POST", "/api/v1/connectors/find", { query: "Holded" }));
      expect(leo.result.catalog).toEqual([]);
      expect(JSON.stringify(leo)).not.toContain(server.id);
    } finally {
      // The later tests need an empty catalog again.
      const removed = await s.victor.request("DELETE", `/api/v1/mcp-servers/${server.id}`);
      expect([200, 204]).toContain(removed.status);
    }
  });
});

describe("a public-list server a member installed (07.41-15 review K)", () => {
  let listlyId = "";
  const disclosure = "listly.example · io.github.fake · not reviewed";
  const listlyCards = async () =>
    (await cardsIn(novaDm, "generic")).filter((c) => c.title === "Connect your Listly account");

  beforeAll(async () => {
    const core = s.stack.built.core;
    const done = await core.db.withTenant({ organizationId: s.orgA, userId: anaId }, (tx) =>
      installForAsker(core, tx, {
        source: "registry",
        askerId: anaId,
        registryName: "io.github.fake/listly",
        plan: {
          name: "Listly",
          url: "https://listly.example/mcp",
          transport: "streamable-http",
          authMode: "per_member_secret",
          memberHeaderName: "X-Listly-Key",
        },
      }),
    );
    expect(done.kind).toBe("installed");
    listlyId = done.kind === "installed" ? done.serverId : "";
  });

  afterAll(async () => {
    await s.su.query("delete from app.mcp_servers where id = $1", [listlyId]);
  });

  it("after outside content a turn does not see it until Ana has connected it: no catalog hit, no Connect card", async () => {
    const ev = await turnOf(ana, novaDm, novaId, { text: "connect Listly" });
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const before = (await listlyCards()).length;
    const result = await findOk(ev, "Listly");
    expect(result.catalog).toEqual([]);
    expect(result.card).not.toBe("connect");
    expect(result.card).not.toBe("setup");
    expect((await listlyCards()).length).toBe(before);
  });

  it("an untainted turn's Connect card shows the host and 'not reviewed'", async () => {
    const ev = await turnOf(ana, novaDm, novaId, { text: "connect Listly please" });
    const result = await findOk(ev, "Listly");
    // Never "checked" for the model: nobody reviewed a member's public-list install.
    expect(result.catalog).toMatchObject([
      { name: "Listly", host: "listly.example", state: "not_connected", checked: false },
    ]);
    expect(result.card).toBe("connect");
    const [card] = (await listlyCards()).slice(-1);
    expect(JSON.stringify(card?.fields)).toContain(disclosure);
  });
});

describe("per viewer (D-34, T-0726-14-I)", () => {
  let messageId = "";

  it("in a channel Ana and Mia read, Ana's view is ready with her key; Mia's is read_only without a key; Leo gets 404", async () => {
    const key = await ok(
      confirmedVault(ana, "another-long-password", "POST", "/api/v1/keychain", {
        scope: "personal",
        kind: "api_key",
        name: "Holded API",
        value: `kc-canary-${randomUUID()}`,
        allowedHosts: ["api.holded.com"],
      }),
      201,
    );
    const ev = await turnOf(ana, financeChannel, finanzasId, {
      mention: true,
      text: "@finanzas connect Holded for us",
    });
    const result = await findOk(ev);
    // The asker's key whose allowed host is the directory's REST host is named, with whether this bot may use it.
    expect(result.keys).toEqual([
      { name: "Holded API", host: "api.holded.com", auth: "key", state: "key_not_usable", checked: true },
    ]);
    const cards = await cardsIn(financeChannel, "connector_offer");
    expect(cards).toHaveLength(1);
    messageId = cards[0]?.message_id as string;
    // The key's label never reaches the stored card.
    expect(JSON.stringify(cards[0]?.fields)).not.toContain('Holded API"');
    expect(JSON.stringify(cards[0]?.fields)).not.toContain(key.id);

    const forAna = (await ok(readCard(ana, messageId))).connectorOffer as Json;
    expect(forAna).toMatchObject({
      variant: "propose",
      state: "ready",
      key: { label: "Holded API", botAllowed: false },
    });
    const forMia = (await ok(readCard(mia, messageId))).connectorOffer as Json;
    expect(forMia).toMatchObject({ variant: "propose", state: "read_only", askerName: "Ana Ruiz" });
    expect(forMia).not.toHaveProperty("key");
    expect(forMia.candidates).toEqual(forAna.candidates);

    const leo = await readCard(s.eve, messageId);
    expect(leo.status).toBe(404);
  });
});

describe("caps (D-25, T-0726-14-D)", () => {
  it("five finds in one turn answer ok; the sixth answers find_turn_limit and is a denied row", async () => {
    const ev = await turnOf(ana, novaDm, novaId);
    for (let i = 0; i < CONNECTOR_FIND_LIMITS.perTurn; i++) await findOk(ev);
    const res = await find(ev);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(refusalOf("find_turn_limit"));
    expect((await toolCalls(ev.eventId)).at(-1)).toMatchObject({
      decision: "denied",
      reason: "find_turn_limit",
    });
  });

  it("with 50 allowed finds of Finanzas in the last 24 hours the next one answers find_daily_limit", async () => {
    const seed = (
      await s.su.query(
        "select id from app.agent_tool_calls where agent_id = $1 and tool = $2 and decision = 'allowed' limit 1",
        [finanzasId, TOOL],
      )
    ).rows[0] as Json;
    expect(seed).toBeDefined();
    const have = Number(
      (
        await s.su.query(
          "select count(*)::int as n from app.agent_tool_calls where agent_id = $1 and tool = $2 and decision = 'allowed'",
          [finanzasId, TOOL],
        )
      ).rows[0].n,
    );
    await s.su.query(
      `insert into app.agent_tool_calls (organization_id, event_id, agent_id, user_id, tool, source_kind, decision)
       select organization_id, event_id, agent_id, user_id, tool, source_kind, decision
         from app.agent_tool_calls, generate_series(1, $2::int) where id = $1`,
      [seed.id, CONNECTOR_FIND_LIMITS.perDay - have],
    );
    try {
      const ev = await turnOf(s.victor, samFinanzasDm, finanzasId);
      const res = await find(ev);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(refusalOf("find_daily_limit"));
      expect(await toolCalls(ev.eventId)).toEqual([
        { decision: "denied", reason: "find_daily_limit", status: null },
      ]);
    } finally {
      await s.su.query(
        "delete from app.agent_tool_calls where agent_id = $1 and tool = $2 and status is null and decision = 'allowed'",
        [finanzasId, TOOL],
      );
    }
  });

  it("refusals before any turn: an unknown event and another agent's id answer not_in_turn", async () => {
    const ev = await turnOf(ana, novaDm, novaId);
    expect(
      (await cell("/connectors/find", { eventId: randomUUID(), agentId: novaId, query: "Holded" })).body,
    ).toEqual(refusalOf("not_in_turn"));
    expect(
      (await cell("/connectors/find", { eventId: ev.eventId, agentId: finanzasId, query: "Holded" })).body,
    ).toEqual(refusalOf("not_in_turn"));
  });

  it("a turn without the tool answers not_offered", async () => {
    const ev = await turnOf(ana, novaDm, novaId);
    await s.su.query("update app.agent_turns set tools = array_remove(tools, $2) where event_id = $1", [
      ev.eventId,
      TOOL,
    ]);
    expect((await find(ev)).body).toEqual(refusalOf("not_offered"));
  });
});

describe("the person's route (R10)", () => {
  it("Ana's POST /api/v1/connectors/find answers the person response, directory first, with no card posted", async () => {
    const before = (await cardsIn(novaDm)).length;
    const res = await ok(ana.request("POST", "/api/v1/connectors/find", { query: "Holded" }));
    expect(res.query).toBe("Holded");
    expect(res.result.registryState).toBe("ok");
    expect(res.offer).toMatchObject({ serviceName: "Holded", variant: "propose", selectedIndex: 0 });
    expect(res.offer.candidates[0]).toMatchObject({
      source: "directory",
      host: "mcp.holded.com",
      checked: true,
    });
    expect(res.result.keys).toEqual([
      { name: "Holded API", host: "api.holded.com", auth: "key", state: "key_not_usable", checked: true },
    ]);
    expect(JSON.stringify(res.result)).not.toContain(HOSTILE_DESCRIPTION);
    expect((await cardsIn(novaDm)).length).toBe(before);
  });

  it("a member denied connector.connect gets 403", async () => {
    const [noor, noorId] = await join(s, "noor@example.test", "Noor Haddad");
    await s.su.query(
      "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'user', $2, 'connector.connect', 'deny')",
      [s.orgA, noorId],
    );
    const res = await noor.request("POST", "/api/v1/connectors/find", { query: "Holded" });
    expect(res.status).toBe(403);
  });

  it("the authz registry declares both routes", () => {
    expect(s.stack.built.authz.routes.get("POST /agent-channel/v1/connectors/find")).toBe("cell");
    expect(s.stack.built.authz.routes.get("POST /api/v1/connectors/find")).toBe("user");
  });
});

describe("the organization's public list switch off (07.41-12, R-02): the proposal route stays", () => {
  const serverCount = async () =>
    (await s.su.query("select count(*)::int as n from app.mcp_servers where organization_id = $1", [s.orgA]))
      .rows[0]?.n as number;

  afterAll(async () => {
    await ok(s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: true }));
  });

  it("Ana's bot find and her own find still offer the public list as a proposal; nothing is installed", async () => {
    const saved = await ok(s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: false }));
    expect(saved.memberRegistryInstalls).toBe(false);
    const before = await serverCount();

    const ev = await turnOf(ana, novaDm, novaId, { text: "conecta Holded" });
    const result = await findOk(ev);
    expect(result.registryState).toBe("ok");
    expect((result.registry as Json[]).length).toBeGreaterThan(0);
    const cards = await cardsIn(novaDm, "connector_offer");
    const offer = (await ok(readCard(ana, cards.at(-1)?.message_id))).connectorOffer as Json;
    expect(offer.variant).toBe("propose");

    const mine = await ok(ana.request("POST", "/api/v1/connectors/find", { query: "Holded" }));
    expect(mine.offer.variant).toBe("propose");
    const listed = (mine.offer.candidates as Json[]).find((c) => c.source === "registry");
    expect(listed).toMatchObject({ source: "registry", checked: false });

    // The proposal route an admin decides: a pending proposal, still nothing in the catalog.
    const proposal = await ok(
      ana.request("POST", "/api/v1/connector-proposals", {
        url: listed?.url,
        source: "registry",
        registryName: listed?.registryName,
      }),
    );
    expect(proposal).toMatchObject({
      status: "pending",
      source: "registry",
      registryName: listed?.registryName,
    });
    expect(await serverCount()).toBe(before);
  });
});

describe("ids and counts only (D-26)", () => {
  it("no audit row and no captured log line carries the registry's text or the query", async () => {
    const rows = await auditRows(s, s.orgA, ["bot.tool_call", "bot.tool_call.completed"]);
    const finds = rows.filter((r) => r.resource_id === TOOL);
    expect(finds.length).toBeGreaterThan(0);
    const raw = JSON.stringify(finds);
    expect(raw).not.toContain(HOSTILE_DESCRIPTION);
    expect(raw.toLowerCase()).not.toContain("holded");
    const logs = s.logs.join("\n");
    expect(logs).not.toContain(HOSTILE_DESCRIPTION);
    expect(logs).not.toContain("official bridge");
    // The query ("Holded") and every service name stay out of the API's log lines.
    expect(logs.toLowerCase()).not.toContain("holded");
  });
});

// ---------------------------------------------------------------- 07.26-28 Task 2 (D-30, D-33)

describe("Set up for this bot (07.26-28, D-30, D-33)", () => {
  let holded: Json;
  let miaFinanzasDm = "";
  let samMiaGroup = "";
  let setupCard = "";

  const setupOf = async (who: TestClient, messageId: string) =>
    (await ok(readCard(who, messageId))).connectorSetup as Json | null | undefined;
  const putKey = (as: TestClient) =>
    as.request("PUT", `/api/v1/agents/${finanzasId}/connectors/${holded.id}/secret`, {
      value: `fin-key-${randomUUID()}`,
    });

  beforeAll(async () => {
    holded = await ok(
      s.victor.request("POST", "/api/v1/mcp-servers", {
        name: "Holded",
        transport: "streamable-http",
        url: `${s.fakeBase}/mcp-oauth/mcp`,
        authMode: "per_member_secret",
        memberHeaderName: "Authorization",
        memberHeaderPrefix: "Bearer ",
      }),
    );
    // Its catalog, as a first connection's probe fills it.
    await s.su.query(
      `insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name)
       values ($1, $2, 'echo', $3), ($1, $2, 'write_note', $4)`,
      [s.orgA, holded.id, `${holded.safeName}__echo`, `${holded.safeName}__write_note`],
    );
    miaFinanzasDm = (
      await ok(mia.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: finanzasId }] }))
    ).id as string;
    samMiaGroup = (
      await ok(
        s.victor.request("POST", "/api/v1/dms", {
          participants: [
            { kind: "user", id: miaId },
            { kind: "agent", id: finanzasId },
          ],
        }),
      )
    ).id as string;
  });

  afterAll(async () => {
    if (holded?.id) await s.su.query("delete from app.mcp_servers where id = $1", [holded.id]);
  });

  it("Sam (may configure Finanzas) asks for Holded: one platform-owned Set up card and no Connect card; its view is not_set_up and he may set it up", async () => {
    const connectBefore = (await cardsIn(samFinanzasDm, "generic")).length;
    const ev = await turnOf(s.victor, samFinanzasDm, finanzasId);
    const result = await findOk(ev);
    expect(result.catalog).toEqual([
      { name: "Holded", host: "fake-mcp", auth: "key", state: "not_connected", checked: true },
    ]);
    expect(result.card).toBe("setup");
    const cards = await cardsIn(samFinanzasDm, "connector_setup");
    expect(cards).toHaveLength(1);
    setupCard = cards[0]?.message_id as string;
    expect(cards[0]).toMatchObject({
      platform_owned: true,
      title: "Set up Holded for Finanzas",
      status: "info",
      status_label: "Not set up",
    });
    expect(cards[0]?.body).toBe(
      "Finanzas can use Holded with each person's own account, or with one fixed account you connect for everyone who talks to it.",
    );
    // Ids only on the stored card.
    expect(cards[0]?.fields).toEqual([
      { label: "setup", value: JSON.stringify({ v: 1, agentId: finanzasId, serverId: holded.id }) },
    ]);
    const keyed = (await s.su.query("select client_message_id from app.messages where id = $1", [setupCard]))
      .rows[0] as Json;
    expect(keyed.client_message_id).toBe(`card:setup:${ev.eventId}:${holded.id}`);
    expect((await cardsIn(samFinanzasDm, "generic")).length).toBe(connectBefore);

    expect(await setupOf(s.victor, setupCard)).toEqual({
      agentId: finanzasId,
      serverId: holded.id,
      serverName: "Holded",
      host: "fake-mcp",
      authLabel: "Member key",
      toolCount: 2,
      state: "not_set_up",
      canSetUp: true,
    });

    // The person's own search never answers a setup card.
    const own = await ok(s.victor.request("POST", "/api/v1/connectors/find", { query: "Holded" }));
    expect(own.result.card).toBeUndefined();
  });

  it("the card's state follows the bot: fixed with its account, member once only its tool grants remain; canSetUp follows Sam's rights", async () => {
    await ok(putKey(s.victor));
    expect(await setupOf(s.victor, setupCard)).toMatchObject({ state: "fixed", canSetUp: true });
    await ok(
      s.victor.request("PATCH", `/api/v1/agents/${finanzasId}/capabilities`, {
        tools: [{ sourceKind: "mcp", sourceId: holded.id, tool: `${holded.safeName}__echo` }],
      }),
    );
    await s.su.query("delete from app.connector_accounts where agent_id = $1 and server_id = $2", [
      finanzasId,
      holded.id,
    ]);
    expect(await setupOf(s.victor, setupCard)).toMatchObject({ state: "member", canSetUp: true });
    await s.su.query(
      "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'user', $2, 'mcp.manage', 'deny')",
      [s.orgA, s.victorId],
    );
    try {
      expect(await setupOf(s.victor, setupCard)).toMatchObject({ state: "member", canSetUp: false });
    } finally {
      await s.su.query(
        "delete from app.permission_rules where organization_id = $1 and subject_id = $2 and permission = 'mcp.manage'",
        [s.orgA, s.victorId],
      );
    }
  });

  it("Mia (may not configure Finanzas) gets her own Connect card and learns Finanzas uses a fixed account", async () => {
    await ok(putKey(s.victor));
    const ev = await turnOf(mia, miaFinanzasDm, finanzasId);
    const result = await findOk(ev);
    expect(result.catalog).toEqual([
      { name: "Holded", host: "fake-mcp", auth: "key", state: "bot_account", checked: true },
    ]);
    expect(result.card).toBe("connect");
    expect(await cardsIn(miaFinanzasDm, "connector_setup")).toEqual([]);
    const connect = (await cardsIn(miaFinanzasDm, "generic")).filter(
      (c) => c.title === "Connect your Holded account",
    );
    expect(connect).toHaveLength(1);
  });

  it("in a group DM Sam's find posts the Set up card; Mia reads it without canSetUp; Leo gets 404", async () => {
    const ev = await turnOf(s.victor, samMiaGroup, finanzasId, {
      mention: true,
      text: "@finanzas connect Holded for us",
    });
    const result = await findOk(ev);
    expect(result.card).toBe("setup");
    const cards = await cardsIn(samMiaGroup, "connector_setup");
    expect(cards).toHaveLength(1);
    const card = cards[0]?.message_id as string;
    expect(await setupOf(s.victor, card)).toMatchObject({ state: "fixed", canSetUp: true });
    expect(await setupOf(mia, card)).toMatchObject({ agentId: finanzasId, state: "fixed", canSetUp: false });
    expect((await readCard(s.eve, card)).status).toBe(404);
  });

  it("tamper: a setup card whose payload names another bot than its own gives no view", async () => {
    await s.su.query("update app.message_cards set fields = $2 where message_id = $1", [
      setupCard,
      JSON.stringify([
        { label: "setup", value: JSON.stringify({ v: 1, agentId: novaId, serverId: holded.id }) },
      ]),
    ]);
    expect(await setupOf(s.victor, setupCard)).toBeFalsy();
  });
});
