import { randomBytes, randomUUID } from "node:crypto";
import { CONNECT_LIMITS, type ConnectRefusal, connectModelSentence, connectText } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { canonicalHash } from "../../lib/canonical-json";
import { sha256Hex } from "../../lib/crypto";
import {
  CONNECTIONS_TOOL,
  type ConnectFixture,
  seedSharedZendesk,
  startConnectFixture,
} from "../../testing-connect";
import {
  assertNoGlobalFetch,
  auditRows,
  insertConnectorAccount,
  type Json,
  ok,
} from "../../testing-connectors";
import { createPermissionService } from "../organization";
import { resolveAudienceWords } from "./connect-audience";

/**
 * 07.41-13 (D-01, D-03, R-03, R-05, R-06; CC-10, CC-12; T-07.41-13-01 … -05): `ocw_connections`, the cell route `POST
 * /agent-channel/v1/connections`. A bot says who can use a connection (labels and audience names only, decided by 07.40's
 * `whoCanUse`), and turns every access change it is asked for into ONE confirm card that states the change before and
 * after; nothing changes until the person confirms (plan 16). After outside content only narrowing is posted. Team and
 * person names resolve to stable ids among the units and members the asker can read, in the asker's tenant only.
 *
 * Cast (organization A): Víctor (admin) creates the shared "soporte@" Zendesk account for Soporte. Ana leads Ops (so she
 * may share with Soporte and Ventas, both under Ops); Ben and Alex are in Soporte, Sam in Ventas. Two units are named
 * "Calidad" (one under Ops, one under Ventas). Eve's bot Watcher lives in organization B.
 *
 * Real PostgreSQL + Redis; no provider is reached (the accounts are key accounts sealed as given).
 */

let f: ConnectFixture;
const unit = { ops: "", soporte: "", ventas: "", calidadOps: "", calidadVentas: "" };
let zendesk: Json;
let soporteAt: Json;
let eveToken = "";
let watcherId = "";
let eveDm = "";

const core = () => f.s.stack.built.core;
const perms = () => createPermissionService(core());
const tenantTx = <T>(
  organizationId: string,
  userId: string,
  fn: Parameters<ReturnType<typeof core>["db"]["withTenant"]>[1],
) => core().db.withTenant({ organizationId, userId }, fn) as Promise<T>;

const refusalOf = (code: ConnectRefusal, language: "es" | "en" = "en", service = "Zendesk") => ({
  ok: false,
  code,
  sentence: connectModelSentence(language, code, { service }),
});

/** Connect cards, request rows and audience rows of both organizations: a refusal or a card leaves accounts alone. */
async function world(): Promise<{ cards: number; requests: number; audiences: string[]; accounts: number }> {
  const one = async (q: string) => Number((await f.s.su.query(q)).rows[0]?.n);
  return {
    cards: await one("select count(*)::int as n from app.message_cards where kind = 'connect'"),
    requests: await one("select count(*)::int as n from app.connect_requests"),
    audiences: (
      await f.s.su.query(
        "select account_id || ':' || kind || ':' || target_id as k from app.connector_account_audiences order by 1",
      )
    ).rows.map((r) => r.k as string),
    accounts: await one("select count(*)::int as n from app.connector_accounts"),
  };
}

const toolCalls = async (eventId: string) =>
  (
    await f.s.su.query(
      "select decision, reason, status from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
      [eventId, CONNECTIONS_TOOL],
    )
  ).rows as Json[];

/** No value names a stable id of `ids`, a URL, a host, an email or a secret. */
function assertNoIds(body: unknown, ids: readonly string[] = []) {
  const text = JSON.stringify(body);
  expect(text).not.toMatch(/https?:|:\/\/|fake-mcp|127\.0\.0\.1|localhost|CANARY/iu);
  expect(text).not.toMatch(/example\.test/iu);
  for (const id of ids) expect(text).not.toContain(id);
}

/** A model answer: no stable id, URL, host, email or secret, and no key that could carry one. */
function assertNothingTechnical(body: unknown, ids: readonly string[] = []) {
  assertNoIds(body, ids);
  const keys = (v: unknown): string[] =>
    v && typeof v === "object"
      ? Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => [k, ...keys(x)])
      : [];
  for (const k of keys(body)) expect(k).not.toMatch(/url|host|token|secret|email|id$/iu);
}

const anaTurn = (opts: { withTool?: boolean } = {}) =>
  f.turnOf(f.ana, f.novaDm, f.novaId, {
    ...opts,
    ...(opts.withTool === false ? { tool: CONNECTIONS_TOOL } : {}),
  });
const benTurn = () =>
  f.turnOf(f.ben, f.supportChannel, f.soporteId, { mention: true, text: "@soporte quién usa Zendesk" });

/** Eve's turn in organization B, delivered to her own cell. */
async function eveTurn(): Promise<Json> {
  await f.s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    f.s.eve.request("POST", `/api/v1/conversations/${eveDm}/messages`, {
      body: `who uses Zendesk ${randomUUID().slice(0, 6)}`,
    }),
  );
  for (let i = 0; i < 50; i++) {
    const rows = (
      await f.s.su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
        [`cell:${f.s.orgB}`, msg.id, watcherId],
      )
    ).rows;
    if (rows.length === 1) {
      const ev = rows[0]?.payload as Json;
      await f.s.su.query(
        "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
        [ev.eventId, CONNECTIONS_TOOL],
      );
      return ev;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("no delivered turn in organization B");
}

const eveConnections = async (ev: Json, body: Json) => {
  const res = await fetch(`${f.s.stack.baseUrl}/agent-channel/v1/connections`, {
    method: "POST",
    headers: { authorization: `Bearer ${eveToken}`, "content-type": "application/json" },
    body: JSON.stringify({ eventId: ev.eventId, agentId: ev.agent.id, ...body }),
  });
  return { status: res.status, body: (await res.json()) as Json };
};

/** The newest request row (superuser read). */
const lastRequest = async () => (await f.requests()).at(-1) as Json;

beforeAll(async () => {
  f = await startConnectFixture();
  await f.registerService("Notion");
  const mk = async (kind: string, name: string, parentId: string | null) =>
    (await ok(f.s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  unit.ops = await mk("department", "Ops", null);
  unit.soporte = await mk("team", "Soporte", unit.ops);
  unit.ventas = await mk("team", "Ventas", unit.ops);
  unit.calidadOps = await mk("team", "Calidad", unit.ops);
  unit.calidadVentas = await mk("team", "Calidad", unit.ventas);
  // Only a member whose role is Lead (or Admin) can lead a unit.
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
  const seeded = await seedSharedZendesk(f, {
    label: "soporte@",
    audience: { kind: "units", unitIds: [unit.soporte] },
  });
  zendesk = seeded.server;
  soporteAt = seeded.account;

  // Organization B: Eve's own cell and her bot Watcher.
  eveToken = `ocw_cell_${randomUUID()}${randomUUID()}`;
  await f.s.su.query(
    "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
    [f.s.orgB, sha256Hex(eveToken)],
  );
  watcherId = (
    await ok(
      f.s.eve.request("POST", "/api/v1/agents", {
        name: "Watcher",
        username: "watcher",
        instructions: "You are Watcher.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id as string;
  await f.s.su.query("update app.agents set status = 'ready' where id = $1", [watcherId]);
  eveDm = (
    await ok(f.s.eve.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: watcherId }] }))
  ).id as string;
  await ok(f.s.eve.request("POST", "/api/v1/units", { kind: "department", name: "Soporte", parentId: null }));
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(f.s);
});

afterAll(async () => {
  await f?.stop();
});

describe("resolveAudienceWords: names to stable ids among what the asker can read", () => {
  const asAna = (words: Parameters<typeof resolveAudienceWords>[2]) =>
    tenantTx(f.s.orgA, f.anaId, (tx) => resolveAudienceWords(tx, f.anaId, words, { perms: perms() }));

  it("no words or me is the asker alone; company is the company", async () => {
    expect(await asAna(undefined)).toEqual({ audience: { kind: "owner" } });
    expect(await asAna({ kind: "me" })).toEqual({ audience: { kind: "owner" } });
    expect(await asAna({ kind: "company" })).toEqual({ audience: { kind: "company" } });
  });

  it("a team name resolves to its unit by stable id, NFKC and case-insensitive, exact only", async () => {
    expect(await asAna({ kind: "teams", names: ["Soporte"] })).toEqual({
      audience: { kind: "units", unitIds: [unit.soporte] },
    });
    expect(await asAna({ kind: "teams", names: ["  SOPORTE ", "ventas"] })).toEqual({
      audience: { kind: "units", unitIds: [unit.soporte, unit.ventas].sort() },
    });
    // Fullwidth letters are the same name after NFKC.
    expect(await asAna({ kind: "teams", names: ["Ｓｏｐｏｒｔｅ"] })).toEqual({
      audience: { kind: "units", unitIds: [unit.soporte] },
    });
    expect(await asAna({ kind: "teams", names: ["Sopor"] })).toEqual({
      unknown: { kind: "teams", word: "Sopor" },
    });
  });

  it("two units with the same name are ambiguous, with their parents as detail; an unknown name is unknown", async () => {
    const r = (await asAna({ kind: "teams", names: ["Calidad"] })) as Json;
    expect(Object.keys(r)).toEqual(["ambiguous"]);
    expect(r.ambiguous.kind).toBe("teams");
    expect(r.ambiguous.word).toBe("Calidad");
    expect(
      [...r.ambiguous.candidates].sort((a: Json, b: Json) => String(a.detail).localeCompare(b.detail)),
    ).toEqual([
      { id: unit.calidadOps, name: "Calidad", detail: "Ops" },
      { id: unit.calidadVentas, name: "Calidad", detail: "Ventas" },
    ]);
    expect(await asAna({ kind: "teams", names: ["Soporte", "Nadie"] })).toEqual({
      unknown: { kind: "teams", word: "Nadie" },
    });
  });

  it("people resolve by display name among the organization's active members only", async () => {
    expect(await asAna({ kind: "people", names: ["ben ortega", "Sam Lee"] })).toEqual({
      audience: { kind: "people", userIds: [f.benId, f.s.samId].sort() },
    });
    expect(await asAna({ kind: "people", names: ["Eve"] })).toEqual({
      unknown: { kind: "people", word: "Eve" },
    });
    await f.s.su.query(
      "update app.org_members set deactivated_at = now() where organization_id = $1 and user_id = $2",
      [f.s.orgA, f.s.alexId],
    );
    try {
      expect(await asAna({ kind: "people", names: ["Alex Kim"] })).toEqual({
        unknown: { kind: "people", word: "Alex Kim" },
      });
    } finally {
      await f.s.su.query(
        "update app.org_members set deactivated_at = null where organization_id = $1 and user_id = $2",
        [f.s.orgA, f.s.alexId],
      );
    }
  });

  it("a team name of organization B never resolves in A, nor A's in B (T-07.41-13-02)", async () => {
    // B has its own "Soporte": from A, Ana gets A's; from B, Eve gets B's, never A's.
    const inB = (await tenantTx(f.s.orgB, f.s.eveId, (tx) =>
      resolveAudienceWords(tx, f.s.eveId, { kind: "teams", names: ["Soporte"] }, { perms: perms() }),
    )) as Json;
    expect(inB.audience.unitIds).toHaveLength(1);
    expect(inB.audience.unitIds[0]).not.toBe(unit.soporte);
    expect(
      await tenantTx(f.s.orgB, f.s.eveId, (tx) =>
        resolveAudienceWords(tx, f.s.eveId, { kind: "teams", names: ["Ventas"] }, { perms: perms() }),
      ),
    ).toEqual({ unknown: { kind: "teams", word: "Ventas" } });
    expect(
      await tenantTx(f.s.orgB, f.s.eveId, (tx) =>
        resolveAudienceWords(tx, f.s.eveId, { kind: "people", names: ["Ana Ruiz"] }, { perms: perms() }),
      ),
    ).toEqual({ unknown: { kind: "people", word: "Ana Ruiz" } });
  });
});

describe("list: who can use a connection, by name only", () => {
  it("Ana (who manages soporte@) reads its label and the teams by name; no card, no request, one audit", async () => {
    const ev = await anaTurn();
    const before = await world();
    const res = await f.connections(ev, { action: "list", service: "zendesk", language: "es" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      outcome: "listed",
      service: "Zendesk",
      accounts: [
        { label: "soporte@", audience: { kind: "teams", names: ["Soporte"], more: 0 }, canUse: false },
      ],
    });
    assertNothingTechnical(res.body, [zendesk.id, soporteAt.id, unit.soporte]);
    expect(await world()).toEqual(before);
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null, status: "ok" }]);
    const audit = (await auditRows(f.s, f.s.orgA, ["connector.connections_requested"])).at(-1);
    expect(audit?.metadata).toMatchObject({
      eventId: ev.eventId,
      action: "list",
      serverId: zendesk.id,
      outcome: "listed",
    });
    expect(JSON.stringify(audit)).not.toMatch(/Zendesk|soporte@|Soporte/u);
  });

  it("in a channel whose readers may not all use it, Ben's list names no account and never says there is one", async () => {
    const ev = await benTurn();
    const res = await f.connections(ev, { action: "list", service: "Zendesk" });
    expect(res.body).toEqual({
      ok: true,
      outcome: "listed",
      service: "Zendesk",
      accounts: [],
      onlyShared: true,
    });
  });

  it("a service with no account Ana can see answers nothing_to_change; an unknown service not_found", async () => {
    const ev = await anaTurn();
    expect((await f.connections(ev, { action: "list", service: "Notion" })).body).toEqual({
      ok: true,
      outcome: "nothing_to_change",
      service: "Notion",
    });
    expect((await f.connections(ev, { action: "list", service: "Holded" })).body).toEqual({
      ok: true,
      outcome: "not_found",
      service: "Holded",
    });
  });

  it("organization B asking about A's Zendesk answers not_found", async () => {
    const ev = await eveTurn();
    const before = await world();
    const res = await eveConnections(ev, { action: "list", service: "Zendesk" });
    expect(res.body).toEqual({ ok: true, outcome: "not_found", service: "Zendesk" });
    const grant = await eveConnections(ev, {
      action: "grant",
      service: "Zendesk",
      for: { kind: "teams", names: ["Soporte"] },
    });
    expect(grant.body).toEqual({ ok: true, outcome: "not_found", service: "Zendesk" });
    expect(await world()).toEqual(before);
  });
});

describe("refusals before the claim", () => {
  it("a turn without the tool answers tool_not_offered and is a denied row", async () => {
    const ev = await anaTurn({ withTool: false });
    expect((await f.connections(ev, { action: "list", service: "Zendesk" })).body).toEqual(
      refusalOf("tool_not_offered"),
    );
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "denied", reason: "tool_not_offered", status: null },
    ]);
  });

  it("a stopped turn answers turn_stopped and records nothing", async () => {
    const ev = await anaTurn();
    await f.s.su.query("update app.agent_turns set stopped_at = now() where event_id = $1", [ev.eventId]);
    const before = await world();
    expect((await f.connections(ev, { action: "list", service: "Zendesk", language: "es" })).body).toEqual(
      refusalOf("turn_stopped", "es"),
    );
    expect(await toolCalls(ev.eventId)).toEqual([]);
    expect(await world()).toEqual(before);
  });

  it("another agent's turn answers not_in_turn", async () => {
    const ev = await anaTurn();
    const res = await f.cell("/connections", {
      eventId: ev.eventId,
      agentId: f.soporteId,
      action: "list",
      service: "Zendesk",
    });
    expect(res.body).toEqual(refusalOf("not_in_turn"));
  });

  it(`a call past ${CONNECT_LIMITS.connectionsPerTurn} in one turn answers limit_reached`, async () => {
    const ev = await anaTurn();
    for (let i = 0; i < CONNECT_LIMITS.connectionsPerTurn; i++) {
      expect((await f.connections(ev, { action: "list", service: "Zendesk" })).body).toMatchObject({
        outcome: "listed",
      });
    }
    expect((await f.connections(ev, { action: "list", service: "Zendesk" })).body).toEqual(
      refusalOf("limit_reached"),
    );
    expect((await toolCalls(ev.eventId)).at(-1)).toMatchObject({
      decision: "denied",
      reason: "limit_reached",
    });
  });

  it(`with ${CONNECT_LIMITS.connectionsPerDay} allowed calls of the asker in 24 hours the next answers limit_reached`, async () => {
    const seed = (
      await f.s.su.query(
        "select id from app.agent_tool_calls where user_id = $1 and tool = $2 and decision = 'allowed' limit 1",
        [f.anaId, CONNECTIONS_TOOL],
      )
    ).rows[0] as Json;
    const have = Number(
      (
        await f.s.su.query(
          "select count(*)::int as n from app.agent_tool_calls where user_id = $1 and tool = $2 and decision = 'allowed'",
          [f.anaId, CONNECTIONS_TOOL],
        )
      ).rows[0]?.n,
    );
    await f.s.su.query(
      `insert into app.agent_tool_calls (organization_id, event_id, agent_id, user_id, tool, source_kind, decision)
       select organization_id, event_id, agent_id, user_id, tool, source_kind, decision
         from app.agent_tool_calls, generate_series(1, $2::int) where id = $1`,
      [seed.id, CONNECT_LIMITS.connectionsPerDay - have],
    );
    try {
      const ev = await anaTurn();
      expect((await f.connections(ev, { action: "list", service: "Zendesk" })).body).toEqual(
        refusalOf("limit_reached"),
      );
      expect(await toolCalls(ev.eventId)).toEqual([
        { decision: "denied", reason: "limit_reached", status: null },
      ]);
    } finally {
      await f.s.su.query(
        "delete from app.agent_tool_calls where user_id = $1 and tool = $2 and status is null and decision = 'allowed'",
        [f.anaId, CONNECTIONS_TOOL],
      );
    }
  });

  it("after outside content, a list still answers (it changes nothing)", async () => {
    const ev = await anaTurn();
    await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    expect((await f.connections(ev, { action: "list", service: "Zendesk" })).body).toMatchObject({
      ok: true,
      outcome: "listed",
    });
  });
});

describe("grant, revoke and disconnect post one confirm card; nothing changes before the tap", () => {
  const anaView = async (messageId: string) => (await ok(f.readCard(f.ana, messageId))).connect as Json;
  const expectCard = async (ev: Json, body: Json, change: string) => {
    const before = await world();
    const res = await f.connections(ev, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      outcome: "card_posted",
      service: "Zendesk",
      label: body.account ?? "soporte@",
      card: "confirm",
    });
    const after = await world();
    expect(after).toEqual({ ...before, cards: before.cards + 1, requests: before.requests + 1 });
    const row = await lastRequest();
    expect(row).toMatchObject({
      asker_user_id: f.anaId,
      turn_event_id: ev.eventId,
      intent: "connections",
      widget: "confirm",
      state: "idle",
      service: "Zendesk",
      server_id: zendesk.id,
    });
    expect(row.change.kind).toBe(change);
    // The hash binds the request, the account and the change (ids sorted), and nothing else.
    const sorted = (a: Json | null) =>
      a === null
        ? null
        : a.kind === "units"
          ? { kind: "units", unitIds: [...a.unitIds].sort() }
          : a.kind === "people"
            ? { kind: "people", userIds: [...a.userIds].sort() }
            : a;
    expect(row.action_hash).toBe(
      canonicalHash({
        v: 1,
        requestId: row.id,
        accountId: row.account_id,
        change: {
          kind: row.change.kind,
          target: sorted(row.change.target),
          before: sorted(row.change.before),
          after: sorted(row.change.after),
        },
      }),
    );
    // A confirmation waits 30 minutes.
    const ttl = new Date(row.expires_at).getTime() - new Date(row.created_at).getTime();
    expect(ttl).toBeGreaterThan(29 * 60_000);
    expect(ttl).toBeLessThanOrEqual(30 * 60_000 + 5_000);
    const card = (await f.cardsIn(f.novaDm, "connect")).at(-1) as Json;
    expect(card.message_id).toBe(row.card_message_id);
    // The body every reader gets names the service, never the account (07.41 review LO-02).
    expect(card.body).toBe(connectText("en", "summary_confirm", { service: row.service }));
    expect(card.body).not.toContain(row.label);
    return { row, view: await anaView(row.card_message_id) };
  };

  it("Ana grants Ventas on soporte@: one confirm card with the exact before and after; no audience row moves", async () => {
    const ev = await anaTurn();
    const { row, view } = await expectCard(
      ev,
      { action: "grant", service: "Zendesk", for: { kind: "teams", names: ["Ventas"] } },
      "grant",
    );
    expect(row).toMatchObject({
      account_id: soporteAt.id,
      label: "soporte@",
      tainted: false,
      change: {
        kind: "grant",
        target: { kind: "units", unitIds: [unit.ventas] },
        before: { kind: "units", unitIds: [unit.soporte] },
        after: { kind: "units", unitIds: [unit.soporte, unit.ventas].sort() },
      },
    });
    expect(view).toMatchObject({
      viewerIsAsker: true,
      widget: "confirm",
      state: "idle",
      change: "grant",
      label: "soporte@",
      target: { kind: "teams", names: ["Ventas"], more: 0, people: 1 },
      before: { kind: "teams", names: ["Soporte"], more: 0, people: 2 },
      after: { kind: "teams", names: ["Soporte", "Ventas"], more: 0, people: 3 },
    });
    // The view carries no stable id of a unit, a person or the account.
    assertNoIds(view, [unit.soporte, unit.ventas, soporteAt.id, zendesk.id]);
    // Ben is not in Ana's DM: he cannot read the card at all.
    expect((await f.readCard(f.ben, row.card_message_id)).status).toBe(404);
    const audit = (await auditRows(f.s, f.s.orgA, ["connector.connections_requested"])).at(-1);
    expect(audit?.metadata).toMatchObject({
      action: "grant",
      requestId: row.id,
      serverId: zendesk.id,
      outcome: "card_posted",
    });
  });

  it("Ben, who may not share it, is refused not_allowed and no card is posted", async () => {
    const ev = await benTurn();
    const before = await world();
    const res = await f.connections(ev, {
      action: "grant",
      service: "Zendesk",
      for: { kind: "teams", names: ["Ventas"] },
    });
    expect(res.body).toEqual(refusalOf("not_allowed"));
    expect(await world()).toEqual(before);
  });

  it("a grant after outside content is refused outside_content before anything is read", async () => {
    const ev = await anaTurn();
    await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const before = await world();
    expect(
      (
        await f.connections(ev, {
          action: "grant",
          service: "Zendesk",
          for: { kind: "teams", names: ["Ventas"] },
        })
      ).body,
    ).toEqual(refusalOf("outside_content"));
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "denied", reason: "outside_content", status: null },
    ]);
    expect(await world()).toEqual(before);
  });

  it("a grant that changes nothing answers nothing_to_change with no card", async () => {
    const ev = await anaTurn();
    const before = await world();
    expect(
      (
        await f.connections(ev, {
          action: "grant",
          service: "Zendesk",
          for: { kind: "teams", names: ["Soporte"] },
        })
      ).body,
    ).toEqual({ ok: true, outcome: "nothing_to_change", service: "Zendesk", label: "soporte@" });
    expect(
      (
        await f.connections(ev, {
          action: "revoke",
          service: "Zendesk",
          for: { kind: "teams", names: ["Ventas"] },
        })
      ).body,
    ).toEqual({ ok: true, outcome: "nothing_to_change", service: "Zendesk", label: "soporte@" });
    expect(await world()).toEqual(before);
  });

  it("an unknown team name answers the name_not_found sentence and posts nothing", async () => {
    const ev = await anaTurn();
    const before = await world();
    const res = await f.connections(ev, {
      action: "grant",
      service: "Zendesk",
      for: { kind: "teams", names: ["Marketing"] },
      language: "es",
    });
    expect(res.body).toEqual({
      ok: false,
      code: "not_allowed",
      sentence: connectText("es", "model_name_not_found", { name: "Marketing" }),
    });
    expect(await world()).toEqual(before);
  });

  it("07.41 review LO-07: without the right to see teams or people, a real name answers exactly as an unknown one", async () => {
    const denied: string[] = [];
    for (const permission of ["unit.read", "member.read"]) {
      const res = await f.s.su.query(
        `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
         values ($1, null, 'user', $2, $3, 'deny') returning id`,
        [f.s.orgA, f.anaId, permission],
      );
      denied.push(res.rows[0].id as string);
    }
    try {
      const before = await world();
      for (const [kind, name] of [
        ["teams", "Ventas"],
        ["teams", "Calidad"],
        ["people", "Sam Lee"],
      ] as const) {
        const res = await f.connections(await anaTurn(), {
          action: "grant",
          service: "Zendesk",
          for: { kind, names: [name] },
          language: "es",
        });
        expect(res.body, `${kind} ${name}`).toEqual({
          ok: false,
          code: "not_allowed",
          sentence: connectText("es", "model_name_not_found", { name }),
        });
      }
      expect(await world()).toEqual(before);
    } finally {
      await f.s.su.query("delete from app.permission_rules where id = any($1::uuid[])", [denied]);
    }
  });

  it("an ambiguous team name posts a choice card of the candidate units (plan 20 resumes it)", async () => {
    const ev = await anaTurn();
    const before = await world();
    const res = await f.connections(ev, {
      action: "grant",
      service: "Zendesk",
      for: { kind: "teams", names: ["Calidad"] },
    });
    expect(res.body).toEqual({
      ok: true,
      outcome: "card_posted",
      service: "Zendesk",
      label: "soporte@",
      card: "choice",
    });
    expect(await world()).toEqual({ ...before, cards: before.cards + 1, requests: before.requests + 1 });
    const row = await lastRequest();
    expect(row).toMatchObject({
      intent: "connections",
      widget: "choice",
      state: "idle",
      account_id: soporteAt.id,
      change: { kind: "choice", question: "which_team", multi: false },
    });
    expect(
      row.options.map((o: Json) => o.value).sort((a: Json, b: Json) => a.id.localeCompare(b.id)),
    ).toEqual(
      [
        { kind: "unit", id: unit.calidadOps },
        { kind: "unit", id: unit.calidadVentas },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    const view = await anaView(row.card_message_id);
    expect(view).toMatchObject({ widget: "choice", question: "which_team", multi: false, total: 2 });
    expect(view.options.map((o: Json) => `${o.label} · ${o.detail}`).sort()).toEqual([
      "Calidad · Ops",
      "Calidad · Ventas",
    ]);
    assertNoIds(view, [unit.calidadOps, unit.calidadVentas]);
  });

  it("disconnect posts one confirm card whose after line is no one", async () => {
    const ev = await anaTurn();
    const { row, view } = await expectCard(
      ev,
      { action: "disconnect", service: "Zendesk", account: "soporte@" },
      "disconnect",
    );
    expect(row.change).toEqual({
      kind: "disconnect",
      target: { kind: "units", unitIds: [unit.soporte] },
      before: { kind: "units", unitIds: [unit.soporte] },
      after: null,
    });
    expect(view).toMatchObject({
      change: "disconnect",
      label: "soporte@",
      before: { kind: "teams", names: ["Soporte"], people: 2 },
      after: null,
    });
  });

  describe("two accounts of the service", () => {
    let infoAt: Json;

    beforeAll(async () => {
      infoAt = (
        await seedSharedZendesk(f, {
          label: "info@",
          audience: { kind: "units", unitIds: [unit.soporte, unit.ventas] },
        })
      ).account;
    });

    it("without an account label, a change posts a choice card of the accounts (R-06)", async () => {
      const ev = await anaTurn();
      const before = await world();
      const res = await f.connections(ev, {
        action: "revoke",
        service: "Zendesk",
        for: { kind: "teams", names: ["Ventas"] },
      });
      expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Zendesk", card: "choice" });
      expect(await world()).toEqual({ ...before, cards: before.cards + 1, requests: before.requests + 1 });
      const row = await lastRequest();
      expect(row).toMatchObject({
        intent: "connections",
        widget: "choice",
        account_id: null,
        change: { kind: "choice", question: "which_account", multi: false },
      });
      expect(row.options.map((o: Json) => o.label).sort()).toEqual(["info@", "soporte@"]);
      expect(row.options.map((o: Json) => o.value.accountId).sort()).toEqual(
        [infoAt.id, soporteAt.id].sort(),
      );
      const view = await anaView(row.card_message_id);
      expect(view.options.map((o: Json) => o.label).sort()).toEqual(["info@", "soporte@"]);
      assertNoIds(view, [infoAt.id, soporteAt.id]);
    });

    it("the list shows both accounts, ordered by label", async () => {
      const ev = await anaTurn();
      expect((await f.connections(ev, { action: "list", service: "Zendesk" })).body).toEqual({
        ok: true,
        outcome: "listed",
        service: "Zendesk",
        accounts: [
          {
            label: "info@",
            audience: { kind: "teams", names: ["Soporte", "Ventas"], more: 0 },
            canUse: false,
          },
          { label: "soporte@", audience: { kind: "teams", names: ["Soporte"], more: 0 }, canUse: false },
        ],
      });
    });

    it("revoke Ventas on info@ posts a confirm card that narrows to Soporte", async () => {
      const ev = await anaTurn();
      const { row, view } = await expectCard(
        ev,
        { action: "revoke", service: "Zendesk", account: "info@", for: { kind: "teams", names: ["Ventas"] } },
        "revoke",
      );
      expect(row.change).toEqual({
        kind: "revoke",
        target: { kind: "units", unitIds: [unit.ventas] },
        before: { kind: "units", unitIds: [unit.soporte, unit.ventas].sort() },
        after: { kind: "units", unitIds: [unit.soporte] },
      });
      expect(view).toMatchObject({
        change: "revoke",
        label: "info@",
        target: { names: ["Ventas"], people: 1 },
        before: { names: ["Soporte", "Ventas"], people: 3 },
        after: { names: ["Soporte"], people: 2 },
      });
    });

    it("after outside content, revoke and disconnect still post their card (R-05: narrowing)", async () => {
      const ev = await anaTurn();
      await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
      const revoke = await expectCard(
        ev,
        { action: "revoke", service: "Zendesk", account: "info@", for: { kind: "teams", names: ["Ventas"] } },
        "revoke",
      );
      expect(revoke.row.tainted).toBe(true);
      const disconnect = await expectCard(
        ev,
        { action: "disconnect", service: "Zendesk", account: "info@" },
        "disconnect",
      );
      expect(disconnect.row.tainted).toBe(true);
      expect((await toolCalls(ev.eventId)).map((c) => c.decision)).toEqual(["allowed", "allowed"]);
    });

    it("revoking the last team is refused with the disconnect hint", async () => {
      const ev = await anaTurn();
      const before = await world();
      expect(
        (
          await f.connections(ev, {
            action: "revoke",
            service: "Zendesk",
            account: "soporte@",
            for: { kind: "teams", names: ["Soporte"] },
          })
        ).body,
      ).toEqual({
        ok: false,
        code: "not_allowed",
        sentence: connectText("en", "model_audience_empty", { label: "soporte@" }),
      });
      expect(await world()).toEqual(before);
    });
  });
});

describe("a personal account keeps its audience; its owner may still disconnect it", () => {
  let mine: Json;

  beforeAll(async () => {
    mine = await insertConnectorAccount(f.s.su, {
      organization_id: f.s.orgA,
      server_id: zendesk.id,
      custody: "member",
      owner_user_id: f.anaId,
      label: "mine",
    });
  });

  it("granting it to a team is refused with the fixed-audience sentence and posts nothing", async () => {
    const ev = await anaTurn();
    const before = await world();
    expect(
      (
        await f.connections(ev, {
          action: "grant",
          service: "Zendesk",
          account: "mine",
          for: { kind: "teams", names: ["Ventas"] },
        })
      ).body,
    ).toEqual({
      ok: false,
      code: "not_allowed",
      sentence: connectText("en", "model_audience_fixed", { label: "mine" }),
    });
    expect(await world()).toEqual(before);
  });

  it("disconnecting it posts one confirm card for the asker alone, after: no one", async () => {
    const ev = await anaTurn();
    const before = await world();
    const res = await f.connections(ev, { action: "disconnect", service: "Zendesk", account: "mine" });
    expect(res.body).toEqual({
      ok: true,
      outcome: "card_posted",
      service: "Zendesk",
      label: "mine",
      card: "confirm",
    });
    expect(await world()).toEqual({ ...before, cards: before.cards + 1, requests: before.requests + 1 });
    const row = await lastRequest();
    expect(row).toMatchObject({
      account_id: mine.id,
      change: { kind: "disconnect", target: { kind: "owner" }, before: { kind: "owner" }, after: null },
    });
    const view = (await ok(f.readCard(f.ana, row.card_message_id))).connect as Json;
    expect(view).toMatchObject({
      change: "disconnect",
      label: "mine",
      before: { kind: "me", names: [] },
      after: null,
    });
  });
});

describe("a key typed in chat as any name is refused key_in_chat before the claim (07.41-21 follow-up, Pitfall 5)", () => {
  // Built at runtime, so no literal in this file looks like a key to a secret scanner.
  const stripe = () => ["sk", "live", randomBytes(12).toString("hex")].join("_");
  const github = () => ["ghp", randomBytes(18).toString("hex")].join("_");
  // Fullwidth forms (U+FF01..U+FF5E) fold to ASCII under NFKC, as a stored name does.
  const fullwidth = (text: string) =>
    Array.from(text, (ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x21 && code <= 0x7e ? String.fromCodePoint(code + 0xfee0) : ch;
    }).join("");
  const used: string[] = [];
  const key = (make: () => string) => {
    const k = make();
    used.push(k);
    return k;
  };

  /** Rows of the tables a call could write (and the cell and realtime events), as text, that hold `value`. */
  async function rowsHolding(value: string): Promise<number> {
    let n = 0;
    for (const table of [
      "app.audit_events",
      "app.agent_tool_calls",
      "app.connect_requests",
      "app.messages",
      "app.message_cards",
      "app.stream_events",
    ]) {
      const r = await f.s.su.query(`select count(*)::int as n from ${table} t where t::text like $1`, [
        `%${value}%`,
      ]);
      n += Number(r.rows[0]?.n);
    }
    return n;
  }

  it("the service, the account and every team or person name: the fixed sentence, a denied row, nothing kept", async () => {
    const cases: Array<[Json, "en" | "es"]> = [
      [{ action: "list", service: key(stripe) }, "en"],
      [{ action: "list", service: `Zendesk ${key(github)}` }, "en"],
      [{ action: "list", service: fullwidth(key(stripe)) }, "en"],
      [
        {
          action: "grant",
          service: "Zendesk",
          account: key(stripe),
          for: { kind: "teams", names: ["Soporte"] },
          language: "es",
        },
        "es",
      ],
      [{ action: "revoke", service: "Zendesk", account: `${key(github)}@empresa.es` }, "en"],
      [
        {
          action: "grant",
          service: "Zendesk",
          account: "soporte@",
          for: { kind: "teams", names: ["Ventas", key(stripe)] },
        },
        "en",
      ],
      [
        {
          action: "revoke",
          service: "Zendesk",
          account: "soporte@",
          for: { kind: "people", names: [key(github)] },
          language: "es",
        },
        "es",
      ],
      [{ action: "disconnect", service: "Zendesk", account: `soporte@${key(stripe)}.com` }, "en"],
    ];
    for (const [body, language] of cases) {
      const ev = await anaTurn();
      const before = await world();
      const res = await f.connections(ev, body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(res.body, JSON.stringify(body)).toEqual({
        ok: false,
        code: "key_in_chat",
        sentence: connectText(language, "model_key_in_chat"),
      });
      expect(await toolCalls(ev.eventId)).toEqual([
        { decision: "denied", reason: "key_in_chat", status: null },
      ]);
      expect(await world()).toEqual(before);
    }
    for (const k of used) expect(await rowsHolding(k)).toBe(0);
  });

  it("refused before the taint and the caps: a key in a grant after outside content is still key_in_chat", async () => {
    const ev = await anaTurn();
    await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const k = key(stripe);
    const res = await f.connections(ev, {
      action: "grant",
      service: "Zendesk",
      account: "soporte@",
      for: { kind: "people", names: [k] },
    });
    expect(res.body).toEqual({
      ok: false,
      code: "key_in_chat",
      sentence: connectText("en", "model_key_in_chat"),
    });
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "denied", reason: "key_in_chat", status: null },
    ]);
    expect(await rowsHolding(k)).toBe(0);
  });

  it("plain names and addresses still pass: no key_in_chat for a label, an email, a team or a person", async () => {
    for (const body of [
      { action: "list", service: "Zendesk", account: "facturas@empresa.es" },
      { action: "list", service: "Zendesk", account: "soporte@" },
      { action: "list", service: "Microsoft365BusinessPremium" },
      {
        action: "grant",
        service: "Zendesk",
        account: "soporte@",
        for: { kind: "teams", names: ["Soporte"] },
      },
      {
        action: "revoke",
        service: "Zendesk",
        account: "soporte@",
        for: { kind: "people", names: ["Ben Ortega", "ana.ruiz@autofy.ing"] },
      },
    ] as Json[]) {
      const ev = await anaTurn();
      const res = await f.connections(ev, body);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(res.body?.code, JSON.stringify(body)).not.toBe("key_in_chat");
      expect((await toolCalls(ev.eventId))[0], JSON.stringify(body)).toMatchObject({ decision: "allowed" });
    }
    expect(
      (
        await f.connections(await anaTurn(), {
          action: "grant",
          service: "Zendesk",
          account: "soporte@",
          for: { kind: "teams", names: ["Soporte"] },
        })
      ).body,
    ).toEqual({ ok: true, outcome: "nothing_to_change", service: "Zendesk", label: "soporte@" });
  });

  it("a workspace (not a field of this tool) is a 400 that echoes nothing", async () => {
    const ev = await anaTurn();
    const k = key(stripe);
    const res = await f.connections(ev, { action: "list", service: "Zendesk", workspace: k });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(k);
    expect(await toolCalls(ev.eventId)).toEqual([]);
    expect(await rowsHolding(k)).toBe(0);
  });
});

describe("the service a name means: one the asker may use, the company's first (07.41 review MD-07)", () => {
  /** Three more "Zendesk" servers whose ids sort before the company's, so a first-by-id pick would take them. */
  const decoy = {
    bens: "00000000-0000-4000-8000-0000000000d1",
    disabled: "00000000-0000-4000-8000-0000000000d2",
    anas: "00000000-0000-4000-8000-0000000000d3",
  };
  let atlas = "";
  let atlasDm = "";

  async function decoyServer(id: string, p: { createdBy: string | null; origin: string; enabled: boolean }) {
    await f.s.su.query(
      `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, auth_mode, member_header_name,
                                    created_by, install_origin, org_enabled, status)
       values ($1, $2, 'Zendesk', $3, 'streamable-http', $4, 'per_member_secret', 'Authorization', $5, $6, $7, 'ready')`,
      [id, f.s.orgA, `m${id.slice(-8)}`, `${f.s.fakeBase}/zendesk/mcp`, p.createdBy, p.origin, p.enabled],
    );
    if (p.createdBy)
      await f.s.su.query(
        `insert into app.mcp_server_audiences (organization_id, server_id, kind, target_id, created_by)
         values ($1, $2, 'user', $3, $3)`,
        [f.s.orgA, id, p.createdBy],
      );
  }

  beforeAll(async () => {
    await decoyServer(decoy.bens, { createdBy: f.benId, origin: "member", enabled: true });
    await decoyServer(decoy.disabled, { createdBy: null, origin: "admin", enabled: false });
    await decoyServer(decoy.anas, { createdBy: f.anaId, origin: "member", enabled: true });
    const made = await ok(f.s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
    atlas = made.agent.id as string;
    atlasDm = made.dmId as string;
    await f.s.su.query("update app.agents set status = 'ready' where id = $1", [atlas]);
  });

  afterAll(async () => {
    await f.s.su.query("delete from app.mcp_servers where id = any($1::uuid[])", [Object.values(decoy)]);
  });

  /** The company's Zendesk answers with its accounts (the cases above added more than soporte@). */
  const listed = { ok: true, outcome: "listed", service: "Zendesk" };
  const lastAuditServer = async () =>
    (await auditRows(f.s, f.s.orgA, ["connector.connections_requested"])).at(-1)?.metadata?.serverId;

  it("an admin never lands on another member's personal install of the same name", async () => {
    const ev = await f.turnOf(f.s.victor, atlasDm, atlas, { text: "quién usa Zendesk" });
    const res = await f.connections(ev, { action: "list", service: "Zendesk" });
    expect(res.body).toMatchObject(listed);
    expect(await lastAuditServer()).toBe(zendesk.id);
  });

  it("a member never lands on a disabled server, and the company's server comes before her own install", async () => {
    const ev = await anaTurn();
    expect((await f.connections(ev, { action: "list", service: "Zendesk" })).body).toMatchObject(listed);
    expect(await lastAuditServer()).toBe(zendesk.id);
  });

  it("with the company's server off, her own install is the one: never Ben's, never the disabled one", async () => {
    await f.s.su.query("update app.mcp_servers set org_enabled = false where id = $1", [zendesk.id]);
    try {
      const ev = await anaTurn();
      expect((await f.connections(ev, { action: "list", service: "Zendesk" })).body).toMatchObject({
        ok: true,
        outcome: "nothing_to_change",
      });
      expect(await lastAuditServer()).toBe(decoy.anas);
    } finally {
      await f.s.su.query("update app.mcp_servers set org_enabled = true where id = $1", [zendesk.id]);
    }
  });
});
