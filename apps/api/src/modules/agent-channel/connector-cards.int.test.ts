import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BUILTIN_TOOLS, ConnectorOfferActionResponse } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createFakeMcpRegistry,
  type FakeMcpRegistryHandler,
} from "../../../../../infra/fake-model/fake-mcp-registry.mjs";
import type { TestClient } from "../../testing";
import {
  assertNoGlobalFetch,
  auditRows,
  type ConnectorsStack,
  fails,
  type Json,
  join,
  ok,
  type Res,
  registerConnector,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { confirmedVault } from "../../testing-vault";

/**
 * 07.26-28 (AGS4-04, AGS4-05; D-25, D-27, D-28, D-34, D-61): the connector offer card acts and stays true. Only its
 * asker acts on it (`POST /api/v1/cards/:messageId/connector-offer`), with nothing but the action, the candidate's index
 * and a note: the URL, the names and the directory id come from the card the server stored. The asker's view follows
 * the proposal live, and an approved proposal brings the unchanged Connect card back to the chat it came from. Real
 * PostgreSQL + Redis; the public MCP registry is the in-process fake reached only through the egress guard.
 *
 * Cast (organization A): Sam = `s.victor` (admin); Ana and Mia are standard members; Finanzas is a team bot Sam
 * creates; the group DM holds Ana, Mia and Finanzas (a personal agent never joins a group DM, so the plan's Nova is
 * Finanzas here). Leo = `s.eve` (organization B).
 */

const CELL_TOKEN = "ocw-test-cell-token-connector-cards-0123456789abcdef";
const TOOL = BUILTIN_TOOLS.connectorFind;
const HOLDED_MCP = "https://mcp.holded.com/mcp";

let s: ConnectorsStack;
let registry: FakeMcpRegistryHandler;
let registryServer: Server;
let ana: TestClient;
let anaId = "";
let mia: TestClient;
let miaId = "";
let finanzasId = "";
let group = "";
let samFinanzasDm = "";

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

/** `who` writes to Finanzas in `conversationId` (mentioning it); its one delivered turn, with the find tool. */
async function turnOf(who: TestClient, conversationId: string): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `@finanzas connect Holded ${randomUUID().slice(0, 6)}`,
      mentions: [{ kind: "agent", id: finanzasId }],
    }),
  );
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
      [`cell:${s.orgA}`, msg.id, finanzasId],
    )
  ).rows;
  expect(rows, "one delivered turn of Finanzas").toHaveLength(1);
  const ev = rows[0].payload as Json;
  await s.su.query(
    "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
    [ev.eventId, TOOL],
  );
  return ev;
}

/** The newest offer card in `conversationId` after a find of `who`'s turn there. */
async function offerCard(who: TestClient, conversationId: string): Promise<string> {
  const ev = await turnOf(who, conversationId);
  const res = await cell("/connectors/find", { eventId: ev.eventId, agentId: finanzasId, query: "Holded" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
  const [card] = (
    await s.su.query(
      `select c.message_id from app.message_cards c join app.messages m on m.id = c.message_id
        where m.conversation_id = $1 and c.kind = 'connector_offer' and m.turn_event_id = $2`,
      [conversationId, ev.eventId],
    )
  ).rows as Json[];
  expect(card, "an offer card for this turn").toBeDefined();
  return card?.message_id as string;
}

/** The stored candidates of an offer card (the server's own record). */
async function storedCandidates(messageId: string): Promise<Json[]> {
  const fields = (await s.su.query("select fields from app.message_cards where message_id = $1", [messageId]))
    .rows[0]?.fields as Array<{ label: string; value: string }>;
  return fields.filter((f) => f.label === "candidate").map((f) => JSON.parse(f.value) as Json);
}

const act = (who: TestClient, messageId: string, body: Json) =>
  who.request("POST", `/api/v1/cards/${messageId}/connector-offer`, body);

const viewOf = async (who: TestClient, messageId: string) =>
  (await ok(who.request("GET", `/api/v1/cards/${messageId}`))).connectorOffer as Json;

const proposalsOf = async (userId: string) =>
  (
    await s.su.query(
      "select * from app.connector_proposals where organization_id = $1 and proposer_user_id = $2 order by created_at",
      [s.orgA, userId],
    )
  ).rows as Json[];

const sendApproved = (proposalId: string) => {
  const { core } = s.stack.built;
  return core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
    core.jobs.sendInTx(tx, "connector_proposal.approved", { organizationId: s.orgA, proposalId }),
  );
};
const drainApproved = () => s.stack.built.core.jobs.drain("connector_proposal.approved");

const connectCards = async (conversationId: string) =>
  (
    await s.su.query(
      `select c.message_id, c.title, c.actions, c.platform_owned, c.agent_id, m.author_id, m.client_message_id
         from app.message_cards c join app.messages m on m.id = c.message_id
        where m.conversation_id = $1 and c.kind = 'generic' and c.title like 'Connect your %'
        order by m.created_at`,
      [conversationId],
    )
  ).rows as Json[];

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
  await s.su.query("update app.agents set status = 'ready' where id = $1", [finanzasId]);
  group = (
    await ok(
      ana.request("POST", "/api/v1/dms", {
        participants: [
          { kind: "user", id: miaId },
          { kind: "agent", id: finanzasId },
        ],
      }),
    )
  ).id as string;
  samFinanzasDm = (
    await ok(s.victor.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: finanzasId }] }))
  ).id as string;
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

// ---------------------------------------------------------------- Task 1

describe("propose uses the stored card (D-27, T-0726-28-T)", () => {
  let offer = "";

  beforeAll(async () => {
    offer = await offerCard(ana, group);
    expect(await viewOf(ana, offer)).toMatchObject({ variant: "propose", selectedIndex: 0, state: "ready" });
  });

  it("a body that names a URL is a 400 and writes nothing", async () => {
    await fails(
      act(ana, offer, {
        action: "propose",
        candidate: 0,
        note: "Invoices.",
        url: "https://evil.example/mcp",
      }),
      400,
    );
    await fails(act(ana, offer, { action: "propose", candidate: 0, name: "Evil" }), 400);
    expect(await proposalsOf(anaId)).toEqual([]);
  });

  it("Ana proposes the directory candidate: the proposal has the stored URL, source and directory id, the card's chat and bot", async () => {
    const body = await ok(act(ana, offer, { action: "propose", candidate: 0, note: "Invoices." }));
    const answer = ConnectorOfferActionResponse.parse(body);
    expect(answer.kind).toBe("proposed");
    const rows = await proposalsOf(anaId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      url: HOLDED_MCP,
      source: "directory",
      directory_id: "holded-mcp",
      registry_name: "com.holded/mcp",
      registry_version: "1.2.0",
      conversation_id: group,
      agent_id: finanzasId,
      note: "Invoices.",
      status: "pending",
    });
    if (answer.kind === "proposed") expect(answer.proposal.id).toBe(rows[0]?.id);
    // The card now links the proposal; a second propose on it is refused while it is pending.
    await fails(act(ana, offer, { action: "propose", candidate: 0 }), 409, "card_not_decidable");
  });

  it("a registry lookalike (candidate 1) proposes its stored URL, registry name and version", async () => {
    const other = await offerCard(ana, group);
    const [, lookalike] = await storedCandidates(other);
    expect(lookalike).toMatchObject({ source: "registry", checked: false });
    await ok(act(ana, other, { action: "propose", candidate: 1 }));
    const row = (await proposalsOf(anaId)).find((p) => p.url === lookalike?.url);
    expect(row).toMatchObject({
      source: "registry",
      registry_name: lookalike?.registryName,
      registry_version: lookalike?.registryVersion,
      directory_id: null,
      conversation_id: group,
      agent_id: finanzasId,
    });
  });

  it("a candidate index that is not on the card is a 409", async () => {
    const other = await offerCard(ana, group);
    await fails(act(ana, other, { action: "propose", candidate: 19 }), 409, "card_not_decidable");
  });

  describe("only the asker (D-34, T-0726-28-E)", () => {
    it("Mia (another reader) gets 403 not_card_asker for every action; Leo (organization B) gets 404", async () => {
      const before = (await proposalsOf(miaId)).length;
      for (const body of [
        { action: "propose", candidate: 0 },
        { action: "add", candidate: 0 },
        { action: "key" },
      ]) {
        const refused = await fails(act(mia, offer, body), 403, "not_card_asker");
        expect((refused.error as Json).message).toBe("Only the person who asked can act on this card.");
        await fails(act(s.eve, offer, body), 404, "card_not_found");
      }
      expect((await proposalsOf(miaId)).length).toBe(before);
      await fails(act(ana, randomUUID(), { action: "key" }), 404, "card_not_found");
    });
  });

  describe("live states (D-25, D-28, D-61)", () => {
    let proposalId = "";
    let serverId = "";

    beforeAll(async () => {
      proposalId = (await proposalsOf(anaId)).find((p) => p.url === HOLDED_MCP)?.id as string;
      serverId = (await registerConnector(s)).id as string;
    });

    const setStatus = (status: string, extra = "") =>
      s.su.query(`update app.connector_proposals set status = $2 ${extra} where id = $1`, [
        proposalId,
        status,
      ]);

    async function expectMiaReadOnly() {
      const view = await viewOf(mia, offer);
      expect(view).toMatchObject({ state: "read_only", askerName: "Ana Ruiz" });
      expect(view).not.toHaveProperty("proposalId");
      expect(view).not.toHaveProperty("reason");
      expect(view).not.toHaveProperty("key");
    }

    it("proposed, with the proposal id and the chosen candidate", async () => {
      expect(await viewOf(ana, offer)).toMatchObject({ state: "proposed", proposalId, selectedIndex: 0 });
      await expectMiaReadOnly();
    });

    it("approved", async () => {
      await s.su.query(
        "update app.connector_proposals set status = 'approved', server_id = $2, decided_at = now() where id = $1",
        [proposalId, serverId],
      );
      expect(await viewOf(ana, offer)).toMatchObject({ state: "approved", proposalId });
      await expectMiaReadOnly();
    });

    it("not approved, with the reason as plain text", async () => {
      await setStatus("rejected", ", server_id = null, reason = 'Not now.'");
      expect(await viewOf(ana, offer)).toMatchObject({ state: "not_approved", reason: "Not now." });
      await expectMiaReadOnly();
    });

    it("expired", async () => {
      await setStatus("expired", ", reason = null");
      const view = await viewOf(ana, offer);
      expect(view.state).toBe("expired");
      expect(view).not.toHaveProperty("reason");
      await expectMiaReadOnly();
    });

    it("withdrawn reads as ready again", async () => {
      await setStatus("withdrawn");
      expect(await viewOf(ana, offer)).toMatchObject({ state: "ready" });
      await expectMiaReadOnly();
    });
  });
});

describe("add (D-25, admin variant)", () => {
  it("Sam's add answers the MCP prefill from the stored candidate; once the URL is in the catalog the card reads added; Ana's add on her propose card is 409", async () => {
    const offer = await offerCard(s.victor, samFinanzasDm);
    expect(await viewOf(s.victor, offer)).toMatchObject({ variant: "add", state: "ready" });
    const answer = ConnectorOfferActionResponse.parse(
      await ok(act(s.victor, offer, { action: "add", candidate: 0 })),
    );
    expect(answer).toEqual({
      kind: "mcp_prefill",
      prefill: {
        name: "Holded",
        url: HOLDED_MCP,
        transport: "streamable-http",
        authMode: "per_member_oauth",
      },
    });
    // Sam adds it (the dialog's own path; inserted here so no probe leaves the stack).
    const [server] = (
      await s.su.query(
        `insert into app.mcp_servers (organization_id, name, safe_name, transport, url, auth_mode)
         values ($1, 'Holded', 'holded_added', 'streamable-http', 'https://MCP.holded.com/mcp/', 'per_member_oauth') returning id`,
        [s.orgA],
      )
    ).rows as Json[];
    try {
      expect(await viewOf(s.victor, offer)).toMatchObject({ state: "added" });
    } finally {
      await s.su.query("delete from app.mcp_servers where id = $1", [server?.id]);
    }
    const anaOffer = await offerCard(ana, group);
    await fails(act(ana, anaOffer, { action: "add", candidate: 0 }), 409, "card_not_decidable");
  });
});

describe("key (D-25 step 4, D-61)", () => {
  let offer = "";
  let keyId = "";

  beforeAll(async () => {
    // Ana may not propose: the find offers the service's REST API with a key instead.
    await s.su.query(
      "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'user', $2, 'connector.connect', 'deny')",
      [s.orgA, anaId],
    );
    try {
      offer = await offerCard(ana, group);
    } finally {
      await s.su.query(
        "delete from app.permission_rules where organization_id = $1 and subject_id = $2 and permission = 'connector.connect'",
        [s.orgA, anaId],
      );
    }
  });

  it("without a key Ana's key action answers the keychain prefill for the directory's host, granted to the card's bot", async () => {
    expect(await viewOf(ana, offer)).toMatchObject({ variant: "key", state: "ready", candidates: [] });
    expect(ConnectorOfferActionResponse.parse(await ok(act(ana, offer, { action: "key" })))).toEqual({
      kind: "vault_prefill",
      prefill: {
        name: "Holded API",
        hosts: ["api.holded.com"],
        header: "Authorization",
        scheme: "bearer",
        agentIds: [finanzasId],
      },
    });
    await fails(act(ana, offer, { action: "propose", candidate: 0 }), 409, "card_not_decidable");
  });

  it("with a key Finanzas may not use: ready with key.botAllowed false, and the action names the key", async () => {
    keyId = (
      await ok(
        confirmedVault(ana, "another-long-password", "POST", "/api/v1/keychain", {
          scope: "personal",
          kind: "api_key",
          name: "Holded API",
          value: `kc-canary-${randomUUID()}`,
          allowedHosts: ["api.holded.com"],
        }),
        201,
      )
    ).id as string;
    expect(await viewOf(ana, offer)).toMatchObject({
      state: "ready",
      key: { label: "Holded API", botAllowed: false },
    });
    expect(await ok(act(ana, offer, { action: "key" }))).toEqual({ kind: "vault_item", itemId: keyId });
  });

  it("once the key is granted to Finanzas the card reads key_added; Mia still reads it only", async () => {
    await ok(
      confirmedVault(ana, "another-long-password", "PUT", `/api/v1/keychain/${keyId}/agents`, {
        agentIds: [finanzasId],
      }),
    );
    expect(await viewOf(ana, offer)).toMatchObject({
      state: "key_added",
      key: { label: "Holded API", botAllowed: true },
    });
    const forMia = await viewOf(mia, offer);
    expect(forMia.state).toBe("read_only");
    expect(forMia).not.toHaveProperty("key");
  });
});

describe("an approved proposal comes back as a Connect card (D-28)", () => {
  let offer = "";
  let proposalId = "";
  let perMember: Json;

  beforeAll(async () => {
    perMember = await registerConnector(s);
    offer = await offerCard(ana, group);
    const [, , pick] = await storedCandidates(offer);
    expect(pick?.url).toBeTruthy();
    const answer = ConnectorOfferActionResponse.parse(
      await ok(act(ana, offer, { action: "propose", candidate: 2 })),
    );
    if (answer.kind !== "proposed") throw new Error("expected a proposal");
    proposalId = answer.proposal.id;
  });

  it("the approval job posts one platform-owned Connect card in the chat, by Finanzas, for Ana; a second job posts nothing", async () => {
    await s.su.query(
      "update app.connector_proposals set status = 'approved', server_id = $2, decided_at = now() where id = $1",
      [proposalId, perMember.id],
    );
    const before = (await connectCards(group)).length;
    await sendApproved(proposalId);
    expect(await drainApproved()).toBe(1);
    const cards = (await connectCards(group)).slice(before);
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(card).toMatchObject({
      title: `Connect your ${perMember.name} account`,
      platform_owned: true,
      agent_id: finanzasId,
      author_id: finanzasId,
      client_message_id: `card:connect:proposal:${proposalId}`,
    });
    const target = ((card?.actions ?? []) as Json[])[0]?.target as string;
    expect(target.startsWith(`/settings/connections?connector=${perMember.id}&return=`)).toBe(true);
    expect(decodeURIComponent(target.split("&return=")[1] ?? "")).toBe(`/chat/dm/${group}?m=${offer}`);
    // Ana reads it; the card's view for her is unchanged (approved).
    expect((await ok(ana.request("GET", `/api/v1/cards/${card?.message_id}`))).title).toBe(card?.title);
    expect(await viewOf(ana, offer)).toMatchObject({ state: "approved", proposalId });

    await sendApproved(proposalId);
    expect(await drainApproved()).toBe(1);
    expect((await connectCards(group)).length).toBe(before + 1);

    // A connector card action on a card that is not a connector offer is a 404.
    await fails(act(ana, card?.message_id, { action: "key" }), 404, "card_not_found");
  });

  it("an approval in an organization-credential mode posts no card", async () => {
    const org = await registerOrgConnector(s);
    const other = await offerCard(ana, group);
    const answer = ConnectorOfferActionResponse.parse(
      await ok(act(ana, other, { action: "propose", candidate: 3 })),
    );
    if (answer.kind !== "proposed") throw new Error("expected a proposal");
    await s.su.query(
      "update app.connector_proposals set status = 'approved', server_id = $2, decided_at = now() where id = $1",
      [answer.proposal.id, org.id],
    );
    const before = (await connectCards(group)).length;
    await sendApproved(answer.proposal.id);
    expect(await drainApproved()).toBe(1);
    expect((await connectCards(group)).length).toBe(before);
  });

  it("a proposal made in Settings (no chat) posts nothing", async () => {
    const made = await ok(
      ana.request("POST", "/api/v1/connector-proposals", { url: "https://settings-proposal.example/mcp" }),
    );
    expect(made.conversationId).toBeNull();
    await s.su.query(
      "update app.connector_proposals set status = 'approved', server_id = $2, decided_at = now() where id = $1",
      [made.id, perMember.id],
    );
    const cardsBefore = (await s.su.query("select count(*)::int as n from app.message_cards")).rows[0].n;
    await sendApproved(made.id as string);
    expect(await drainApproved()).toBe(1);
    expect((await s.su.query("select count(*)::int as n from app.message_cards")).rows[0].n).toBe(
      cardsBefore,
    );
  });

  it("ids only: the jobs, the audit rows and the log lines carry no URL, note or reason", async () => {
    const jobs = (await s.su.query("select data from pgboss.job where name = 'connector_proposal.approved'"))
      .rows as Json[];
    expect(jobs.length).toBeGreaterThan(0);
    for (const j of jobs)
      expect(Object.keys(j.data as Json).sort()).toEqual(["organizationId", "proposalId"]);
    const audit = JSON.stringify(
      await auditRows(s, s.orgA, ["connector.proposed", "agent.message.posted", "agent_card.posted"]),
    );
    expect(audit).not.toContain("holded");
    expect(audit).not.toContain("Invoices.");
    const logs = s.logs.join("\n");
    expect(logs).not.toContain(HOLDED_MCP);
    expect(logs).not.toContain("Invoices.");
    expect(logs).not.toContain("Not now.");
  });
});
