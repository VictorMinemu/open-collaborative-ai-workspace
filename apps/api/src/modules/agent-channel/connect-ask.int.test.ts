import { randomUUID } from "node:crypto";
import { CONNECT_LIMITS, type ConnectRefusal, connectModelSentence, connectText } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CONNECT_TOOL, type ConnectFixture, startConnectFixture } from "../../testing-connect";
import {
  assertNoGlobalFetch,
  auditRows,
  insertConnectorAccount,
  type Json,
  ok,
} from "../../testing-connectors";

/**
 * 07.41-02 (D-01, D-02, D-03, D-05; CC-10 … CC-12; T-07.41-02-01 … -06): the ask half of "conecta mi Notion". A member's
 * bot calls `ocw_connect` (`POST /agent-channel/v1/connect`); the API, not the model, runs the first stations (rights,
 * the company catalog, the way in through the egress-bound discovery) and posts ONE platform-owned `connect` card whose
 * sign-in widget only the asker can act on. The model reads one closed code plus the service name: never a URL, a host,
 * registry text, a key or a token. Every refusal is decided before any card or request row exists.
 *
 * Real PostgreSQL + Redis; the fake OAuth-protected MCP server in-process, reached only through the egress guard.
 */

let f: ConnectFixture;
let notion: Json;

const refusalOf = (code: ConnectRefusal, language: "es" | "en" = "en", service = "Notion") => ({
  ok: false,
  code,
  sentence: connectModelSentence(language, code, { service }),
});

/** The world a refusal must leave as it found it: connect cards and request rows of the organization. */
async function world(): Promise<{ cards: number; requests: number }> {
  const cards = (
    await f.s.su.query("select count(*)::int as n from app.message_cards where kind = 'connect'")
  ).rows[0]?.n as number;
  return { cards, requests: (await f.requests()).length };
}

const toolCalls = async (eventId: string) =>
  (
    await f.s.su.query(
      "select decision, reason, status from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
      [eventId, CONNECT_TOOL],
    )
  ).rows as Json[];

/** No key of the answer names a URL, a host or a token, and no value holds an address. */
function assertNothingTechnical(body: Json | null) {
  const text = JSON.stringify(body);
  expect(text).not.toMatch(/https?:|:\/\/|fake-mcp|127\.0\.0\.1|localhost/iu);
  const keys = (v: unknown): string[] =>
    v && typeof v === "object"
      ? Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => [k, ...keys(x)])
      : [];
  for (const k of keys(body)) expect(k).not.toMatch(/url|host|token|secret|key|id$/iu);
}

/** Runs with another public API URL (read per request by the connector code); restored afterwards. */
async function withPublicApiUrl(url: string, fn: () => Promise<void>) {
  const env = f.s.stack.built.core.env as { OCW_PUBLIC_API_URL: string };
  const previous = env.OCW_PUBLIC_API_URL;
  env.OCW_PUBLIC_API_URL = url;
  try {
    await fn();
  } finally {
    env.OCW_PUBLIC_API_URL = previous;
  }
}

beforeAll(async () => {
  f = await startConnectFixture();
  notion = await f.registerService("Notion");
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
});

afterAll(async () => {
  await f?.stop();
});

describe("tracer: Ana asks Nova to connect her Notion and gets one sign-in card only she can use", () => {
  let messageId = "";

  it("answers exactly card_posted with the service name; one platform-owned connect card; one request row", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Notion" });
    const res = await f.connect(ev, { service: "Notion", for: { kind: "me" }, language: "es" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Notion", card: "sign_in" });
    assertNothingTechnical(res.body);

    const cards = await f.cardsIn(f.novaDm, "connect");
    expect(cards).toHaveLength(1);
    messageId = cards[0]?.message_id as string;
    expect(cards[0]).toMatchObject({
      platform_owned: true,
      status: "pending",
      body: connectText("es", "summary_sign_in", { service: "Notion" }),
    });

    const rows = await f.requests();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      asker_user_id: f.anaId,
      agent_id: f.novaId,
      turn_event_id: ev.eventId,
      conversation_id: f.novaDm,
      card_message_id: messageId,
      intent: "connect",
      station: 6,
      widget: "sign_in",
      state: "idle",
      service: "Notion",
      server_id: notion.id,
      label: null,
      audience: { kind: "owner" },
      way_in: "company_app",
      language: "es",
      tainted: false,
    });
    expect(rows[0]?.action_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(new Date(rows[0]?.expires_at).getTime()).toBeGreaterThan(Date.now());
    // The stored card carries the request's id and the asker, never the server, a URL or the audience.
    const stored = JSON.stringify(cards[0]?.fields);
    expect(stored).toContain(rows[0]?.id);
    expect(stored).not.toContain(notion.id);
    expect(stored).not.toMatch(/https?:|fake-mcp/u);

    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null, status: "ok" }]);
    const audit = (await auditRows(f.s, f.s.orgA, ["connector.connect_requested"])).at(-1);
    expect(audit?.metadata).toMatchObject({
      requestId: rows[0]?.id,
      serverId: notion.id,
      outcome: "card_posted",
      station: 6,
    });
    expect(JSON.stringify(audit)).not.toMatch(/Notion|https?:|fake-mcp/u);
  });

  it("Ana's view is the sign-in widget, idle, for her alone, with the action hash", async () => {
    const [row] = await f.requests();
    const card = await ok(f.readCard(f.ana, messageId));
    expect(card.connect).toMatchObject({
      viewerIsAsker: true,
      widget: "sign_in",
      state: "idle",
      requestId: row?.id,
      service: "Notion",
      language: "es",
      label: null,
      audience: { kind: "me", names: [], more: 0 },
      actionHash: row?.action_hash,
      previousLabel: null,
    });
  });

  it("a second turn in a channel thread: the asker reads the widget, Ben reads only who connects what, Eve nothing", async () => {
    const ev = await f.turnOf(f.ana, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte conecta mi Notion",
    });
    const res = await f.connect(ev, { service: "Notion" });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Notion", card: "sign_in" });
    const cards = await f.cardsIn(f.supportChannel, "connect");
    expect(cards).toHaveLength(1);
    const id = cards[0]?.message_id as string;

    const forAna = (await ok(f.readCard(f.ana, id))).connect as Json;
    expect(forAna).toMatchObject({ viewerIsAsker: true, widget: "sign_in", state: "idle", language: "en" });
    expect(forAna.actionHash).toMatch(/^[0-9a-f]{64}$/u);

    const forBen = (await ok(f.readCard(f.ben, id))).connect as Json;
    expect(forBen).toEqual({
      viewerIsAsker: false,
      widget: "sign_in",
      state: "idle",
      askerName: "Ana Ruiz",
      service: "Notion",
    });

    expect((await f.readCard(f.s.eve, id)).status).toBe(404);
  });
});

describe("refusals leave no card and no request row", () => {
  it("an unknown event and another agent's id answer not_in_turn", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    const before = await world();
    expect(
      (await f.cell("/connect", { eventId: randomUUID(), agentId: f.novaId, service: "Notion" })).body,
    ).toEqual(refusalOf("not_in_turn"));
    expect(
      (await f.cell("/connect", { eventId: ev.eventId, agentId: f.soporteId, service: "Notion" })).body,
    ).toEqual(refusalOf("not_in_turn"));
    expect(await world()).toEqual(before);
  });

  it("a turn without the tool answers tool_not_offered and is a denied row", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { withTool: false });
    const before = await world();
    expect((await f.connect(ev, { service: "Notion" })).body).toEqual(refusalOf("tool_not_offered"));
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "denied", reason: "tool_not_offered", status: null },
    ]);
    expect(await world()).toEqual(before);
  });

  it("a stopped turn answers turn_stopped", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    await f.s.su.query("update app.agent_turns set stopped_at = now() where event_id = $1", [ev.eventId]);
    const before = await world();
    expect((await f.connect(ev, { service: "Notion", language: "es" })).body).toEqual(
      refusalOf("turn_stopped", "es"),
    );
    expect(await toolCalls(ev.eventId)).toEqual([]);
    expect(await world()).toEqual(before);
  });

  it(`a call past ${CONNECT_LIMITS.connectPerTurn} in one turn answers limit_reached; the turn posted one card`, async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    const before = await world();
    for (let i = 0; i < CONNECT_LIMITS.connectPerTurn; i++) {
      expect((await f.connect(ev, { service: "Notion" })).body).toMatchObject({ outcome: "card_posted" });
    }
    const after = await world();
    expect(after).toEqual({ cards: before.cards + 1, requests: before.requests + 1 });
    expect((await f.connect(ev, { service: "Notion" })).body).toEqual(refusalOf("limit_reached"));
    expect((await toolCalls(ev.eventId)).at(-1)).toMatchObject({
      decision: "denied",
      reason: "limit_reached",
    });
    expect(await world()).toEqual(after);
  });

  it(`with ${CONNECT_LIMITS.connectPerDay} allowed calls of the asker in the last 24 hours the next answers limit_reached`, async () => {
    const seed = (
      await f.s.su.query(
        "select id from app.agent_tool_calls where user_id = $1 and tool = $2 and decision = 'allowed' limit 1",
        [f.anaId, CONNECT_TOOL],
      )
    ).rows[0] as Json;
    const have = Number(
      (
        await f.s.su.query(
          "select count(*)::int as n from app.agent_tool_calls where user_id = $1 and tool = $2 and decision = 'allowed'",
          [f.anaId, CONNECT_TOOL],
        )
      ).rows[0]?.n,
    );
    await f.s.su.query(
      `insert into app.agent_tool_calls (organization_id, event_id, agent_id, user_id, tool, source_kind, decision)
       select organization_id, event_id, agent_id, user_id, tool, source_kind, decision
         from app.agent_tool_calls, generate_series(1, $2::int) where id = $1`,
      [seed.id, CONNECT_LIMITS.connectPerDay - have],
    );
    try {
      const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
      const before = await world();
      expect((await f.connect(ev, { service: "Notion" })).body).toEqual(refusalOf("limit_reached"));
      expect(await toolCalls(ev.eventId)).toEqual([
        { decision: "denied", reason: "limit_reached", status: null },
      ]);
      expect(await world()).toEqual(before);
    } finally {
      await f.s.su.query(
        "delete from app.agent_tool_calls where user_id = $1 and tool = $2 and status is null and decision = 'allowed'",
        [f.anaId, CONNECT_TOOL],
      );
    }
  });

  it("after outside content, connecting for anyone but the asker answers outside_content; for herself it posts", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const before = await world();
    expect((await f.connect(ev, { service: "Notion", for: { kind: "company" } })).body).toEqual(
      refusalOf("outside_content"),
    );
    expect(await world()).toEqual(before);
    expect((await f.connect(ev, { service: "Notion" })).body).toMatchObject({ outcome: "card_posted" });
    expect((await f.requests()).at(-1)).toMatchObject({ turn_event_id: ev.eventId, tainted: true });
  });
});

describe("stops: closed outcomes, no card, no row", () => {
  const expectNothing = async (before: { cards: number; requests: number }) =>
    expect(await world()).toEqual(before);

  it("a service with no catalog match offers a draft without posting a card", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    const before = await world();
    const res = await f.connect(ev, { service: "Nonexistent Service" });
    expect(res.body).toMatchObject({ ok: true, outcome: "has_api", requestId: expect.any(String) });
    expect(await world()).toEqual({ ...before, requests: before.requests + 1 });
  });

  it("an owner account already connected on that server (same or no label) answers already_connected", async () => {
    const trello = await f.registerService("Trello");
    await insertConnectorAccount(f.s.su, {
      organization_id: f.s.orgA,
      server_id: trello.id,
      custody: "member",
      owner_user_id: f.anaId,
      label: "Personal",
    });
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    const before = await world();
    expect((await f.connect(ev, { service: "trello" })).body).toEqual({
      ok: true,
      outcome: "already_connected",
      service: "Trello",
    });
    expect((await f.connect(ev, { service: "Trello", account: "personal" })).body).toEqual({
      ok: true,
      outcome: "already_connected",
      service: "Trello",
      label: "personal",
    });
    await expectNothing(before);
    // Another label is another account: its sign-in card.
    expect((await f.connect(ev, { service: "Trello", account: "ventas@" })).body).toEqual({
      ok: true,
      outcome: "card_posted",
      service: "Trello",
      label: "ventas@",
      card: "sign_in",
    });
    const card = (await f.cardsIn(f.novaDm, "connect")).at(-1);
    expect((await ok(f.readCard(f.ana, card?.message_id))).connect).toMatchObject({
      widget: "sign_in",
      label: "ventas@",
      labelKind: "mailbox",
    });
  });

  it("a server whose way in needs a client answers advanced_not_yet", async () => {
    const linear = await f.registerService("Linear", { oauthClient: undefined });
    f.s.fake.setScenario({ no_registration: true });
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    const before = await world();
    expect((await f.connect(ev, { service: "Linear" })).body).toEqual({
      ok: true,
      outcome: "advanced_not_yet",
      service: "Linear",
    });
    await expectNothing(before);
    expect(linear.id).toBeTruthy();
  });

  it("a direct way in (dynamic registration) posts the sign-in card", async () => {
    await f.registerService("Asana", { oauthClient: undefined });
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    expect((await f.connect(ev, { service: "Asana" })).body).toMatchObject({ outcome: "card_posted" });
    expect((await f.requests()).at(-1)).toMatchObject({ service: "Asana", way_in: "direct" });
  });

  it("a workspace without HTTPS answers not_available_here", async () => {
    await f.registerService("Miro", { oauthClient: undefined });
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    const before = await world();
    await withPublicApiUrl("http://ocw.lan", async () => {
      expect((await f.connect(ev, { service: "Miro" })).body).toEqual({
        ok: true,
        outcome: "not_available_here",
        service: "Miro",
      });
    });
    await expectNothing(before);
  });
});
