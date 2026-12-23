import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createFakeMcp } from "../../../../../infra/fake-model/fake-mcp.mjs";
import { finishFixtureTurns, TestClient } from "../../testing";
import {
  assertNoGlobalFetch,
  auditRows,
  authorize,
  type ConnectorsStack,
  callback,
  connectionRow,
  connectOAuth,
  fails,
  type Json,
  join,
  ok,
  type Res,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { botConnectionAad, connectionAad } from "./credentials";

/**
 * 07.26-16 (D-29, D-30, D-31, D-45, D-46; AGS4-06, AGS4-07): a bot's fixed account on a per-member connector. A person
 * D-30 allows gives the bot one key (or one OAuth sign-in), sealed for that bot and that server; every proxied call of
 * that bot then uses it, whoever asks, while every other bot keeps using the asker's own account. Real PostgreSQL +
 * Redis; the keyed fake MCP server (it answers only with Finanzas's key) runs in-process on loopback and is reached
 * only through the egress guard as the test host `fake-mcp`.
 *
 * Cast: Sam = `s.victor` (admin: `bot.configure` and `mcp.manage`), Ana and Mia (members; Ana is a developer so she may
 * have a personal agent), Leo = `s.eve` (another organization). Finanzas = a team bot Sam creates; Nova = Ana's
 * personal agent. Holded = `per_member_secret` on the keyed fake.
 */

const CELL_TOKEN = "ocw-test-cell-token-bot-accounts-0123456789abcdef";
/** Where a bot sign-in lands (`OCW_PUBLIC_WEB_URL` of the test stack). */
const BOT_WEB = "http://localhost:3999/bots";
const FINANZAS_KEY = "fin-key-CANARY-7f3a9c0e5b2d4186";

let s: ConnectorsStack;
let keyed: Server;
let keyedPort = 0;
const upstreamCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

let sam: TestClient;
let samId = "";
let ana: TestClient;
let anaId = "";
let mia: TestClient;
let miaId = "";
let leo: TestClient;

let holded: Json;
let finanzasId = "";
let novaId = "";
let novaDm = "";
let miaDm = "";
let anaDm = "";

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

/** `who` writes in `conversationId`; returns `agentId`'s delivered event (its turn). */
async function turnOf(
  who: TestClient,
  conversationId: string,
  agentId: string,
  text = "ping",
): Promise<Json> {
  await finishFixtureTurns(s.stack, s.su, conversationId);
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body: text }),
  );
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
      [`cell:${s.orgA}`, msg.id, agentId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0].payload as Json;
}

const callFrom = (ev: Json, agentId: string, tool = "echo", args: Json = { text: "hi" }) =>
  cell("/connectors/call", {
    eventId: ev.eventId,
    agentId,
    connector: holded.safeName,
    tool,
    arguments: args,
  });

const codeOf = (r: Res) => (r.body?.error as Json | undefined)?.code;
const messageOf = (r: Res) => (r.body?.error as Json | undefined)?.message;
const listedStatus = (r: Res, name: string) =>
  ((r.body?.connectors ?? []) as Json[]).find((c) => c.connector === name)?.status;

/** A bot's fixed account on a server, read from the account model (07.40, D-05): the custody bot row. */
const botRow = async (agentId: string, serverId: string) =>
  (
    await s.su.query(
      "select * from app.connector_accounts where custody = 'bot' and agent_id = $1 and server_id = $2",
      [agentId, serverId],
    )
  ).rows[0] as Json | undefined;

/** Every bot account's fixed shape (07.40, D-05): custody and audience bot, AAD form 5, bound to its bot only. */
const botAccount = (agentId: string, method: "secret" | "oauth") => ({
  custody: "bot",
  audience_kind: "bot",
  method,
  aad_form: 5,
  agent_id: agentId,
  owner_user_id: null,
  is_default: false,
});

/** How many member (owner) accounts a server holds. */
const memberAccounts = async (serverId: string) =>
  (
    await s.su.query(
      "select count(*)::int as n from app.connector_accounts where custody = 'member' and server_id = $1",
      [serverId],
    )
  ).rows[0].n as number;

/** The messages with a card a bot posted in a conversation. */
const cardsIn = async (conversationId: string, agentId: string) =>
  (
    await s.su.query(
      `select c.message_id, c.title from app.message_cards c join app.messages m on m.id = c.message_id
        where m.conversation_id = $1 and c.agent_id = $2 order by m.created_at`,
      [conversationId, agentId],
    )
  ).rows as Json[];

/** Opens a sealed secret with an AAD (test only: never printed); null when the seal does not open. */
async function reveal(secretId: string, aad: string): Promise<string | null> {
  const { core } = s.stack.built;
  return core.db
    .withTenant({ organizationId: s.orgA }, (tx) => core.secrets.revealSealed(tx, secretId, aad))
    .catch(() => null);
}

const putKey = (as: TestClient, agentId: string, serverId: string, value = FINANZAS_KEY) =>
  as.request("PUT", `/api/v1/agents/${agentId}/connectors/${serverId}/secret`, { value });

async function grant(as: TestClient, agentId: string, server: Json, tools: string[]): Promise<void> {
  await ok(
    as.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, {
      tools: tools.map((t) => ({ sourceKind: "mcp", sourceId: server.id, tool: `${server.safeName}__${t}` })),
    }),
  );
}

beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  const handle = createFakeMcp({ token: FINANZAS_KEY, onToolCall: (c) => void upstreamCalls.push(c) });
  keyed = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    if (!handle(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => keyed.listen(0, "127.0.0.1", resolve));
  keyedPort = (keyed.address() as AddressInfo).port;

  sam = s.victor;
  samId = s.victorId;
  leo = s.eve;
  [mia, miaId] = await join(s, "mia@example.test", "Mia Sol");
  // Ana is a developer: a personal agent of her own (Nova).
  const inv = await ok(
    sam.request("POST", "/api/v1/invitations", { email: "ana@example.test", role: "developer" }),
  );
  ana = new TestClient(s.stack.baseUrl);
  anaId = (
    await ok(
      ana.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
        name: "Ana Ruiz",
        password: "another-long-password",
      }),
    )
  ).user.id;

  holded = await ok(
    sam.request("POST", "/api/v1/mcp-servers", {
      name: "Holded",
      transport: "streamable-http",
      url: `http://fake-mcp:${keyedPort}/mcp`,
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
      // Personal agents may be given its tools (Nova).
      personalAllowed: true,
    }),
  );
  finanzasId = (
    await ok(
      sam.request("POST", "/api/v1/agents", {
        name: "Finanzas",
        username: "finanzas",
        instructions: "You are Finanzas.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id;
  const nova = await ok(ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
  novaId = nova.agent.id;
  novaDm = nova.dmId;
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(s);
});

afterAll(async () => {
  await s?.stop();
  if (keyed) {
    keyed.closeAllConnections();
    await new Promise<void>((resolve) => keyed.close(() => resolve()));
  }
});

// ---------------------------------------------------------------- Task 1 (tracer)

describe("tracer: Sam gives Finanzas a fixed Holded key and every asker's call uses it", () => {
  it("Sam connects a key for Finanzas: one connected row, sealed for the bot and this server, audited by ids", async () => {
    await ok(putKey(sam, finanzasId, holded.id));
    const row = await botRow(finanzasId, holded.id);
    expect(row).toMatchObject({
      ...botAccount(finanzasId, "secret"),
      organization_id: s.orgA,
      status: "connected",
      created_by: samId,
      account_label: null,
    });
    const secret = (
      await s.su.query("select kind, provider from app.secrets where id = $1", [row?.secret_id])
    ).rows[0];
    expect(secret).toEqual({ kind: "connector_credential", provider: holded.id });
    // Sealed for (organization, Finanzas, Holded): the bot's AAD opens it; Sam's member AAD and Nova's bot AAD do not.
    const opened = await reveal(row?.secret_id, botConnectionAad(s.orgA, finanzasId, holded.id));
    expect(JSON.parse(opened ?? "{}")).toMatchObject({ kind: "secret", value: FINANZAS_KEY });
    expect(await reveal(row?.secret_id, connectionAad(s.orgA, samId, holded.id))).toBeNull();
    expect(await reveal(row?.secret_id, botConnectionAad(s.orgA, novaId, holded.id))).toBeNull();
    // Nobody has a member connection: the probe ran with the bot's key and filled the catalog.
    expect(await memberAccounts(holded.id)).toBe(0);
    const tools = (
      await s.su.query("select name from app.mcp_server_tools where server_id = $1 order by name", [
        holded.id,
      ])
    ).rows.map((r) => r.name);
    expect(tools).toEqual(["echo", "write_note"]);
    const audit = await auditRows(s, s.orgA, ["connector.bot_account_connected"]);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({ agentId: finanzasId, serverId: holded.id });
    expect(audit[0]?.user_id).toBe(samId);
    const everything = JSON.stringify(
      await auditRows(s, s.orgA, ["connector.bot_account_connected", "mcp.server.probed"]),
    );
    expect(everything).not.toContain(FINANZAS_KEY);
    expect(s.logs.join("\n")).not.toContain(FINANZAS_KEY);
  });

  it("Mia and Ana each ask Finanzas: the call reaches Holded with Finanzas's key, audited credential bot", async () => {
    await grant(sam, finanzasId, holded, ["echo", "write_note"]);
    miaDm = (
      await ok(mia.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: finanzasId }] }))
    ).id;
    anaDm = (
      await ok(ana.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: finanzasId }] }))
    ).id;
    const before = upstreamCalls.length;
    for (const [who, dm, userId] of [
      [mia, miaDm, miaId],
      [ana, anaDm, anaId],
    ] as const) {
      const ev = await turnOf(who, dm, finanzasId);
      expect(ev.turn.tools).toEqual(
        expect.arrayContaining([`${holded.safeName}__echo`, "ocw_connector_call"]),
      );
      const res = await callFrom(ev, finanzasId);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ content: "echo: hi", isError: false });
      const listed = await cell("/connectors/list", { eventId: ev.eventId, agentId: finanzasId });
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      expect(listedStatus(listed, holded.safeName)).toBe("connected");
      const calls = (await auditRows(s, s.orgA, ["bot.tool_call"])).filter(
        (r) => r.metadata.eventId === ev.eventId && r.metadata.tool === `${holded.safeName}__echo`,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.user_id).toBe(userId);
      expect(calls[0]?.metadata).toMatchObject({ credential: "bot", sourceId: holded.id });
    }
    const done = (await auditRows(s, s.orgA, ["bot.tool_call.completed"])).filter(
      (r) => r.metadata.tool === `${holded.safeName}__echo`,
    );
    expect(done.map((r) => r.user_id)).toEqual([miaId, anaId]);
    for (const r of done) expect(r.metadata).toMatchObject({ credential: "bot", status: "ok" });
    expect(upstreamCalls.slice(before)).toEqual([
      { name: "echo", arguments: { text: "hi" } },
      { name: "echo", arguments: { text: "hi" } },
    ]);
    // Still nobody's own connection: the key was the bot's.
    expect(await memberAccounts(holded.id)).toBe(0);
    expect((await botRow(finanzasId, holded.id))?.last_used_at).not.toBeNull();
    expect(s.logs.join("\n")).not.toContain(FINANZAS_KEY);
  });

  it("other bots are unchanged: Nova (no fixed account) uses Ana's own account and, without one, refuses with her Connect card", async () => {
    await grant(ana, novaId, holded, ["echo"]);
    const ev = await turnOf(ana, novaDm, novaId);
    expect(ev.turn.tools).toEqual(expect.arrayContaining([`${holded.safeName}__echo`]));
    const before = upstreamCalls.length;
    const res = await callFrom(ev, novaId);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(codeOf(res)).toBe("not_connected");
    expect(upstreamCalls.length).toBe(before);
    const cards = await cardsIn(novaDm, novaId);
    expect(cards.map((c) => c.title)).toEqual(["Connect your Holded account"]);
    const calls = (await auditRows(s, s.orgA, ["bot.tool_call"])).filter(
      (r) => r.metadata.eventId === ev.eventId,
    );
    expect(calls[0]?.metadata).toMatchObject({ credential: "member" });
  });

  it("D-29/D-30 refusals: organization modes, non-member modes, people who may not, and other people's personal agents", async () => {
    const orgOAuth = await ok(
      sam.request("POST", "/api/v1/mcp-servers", {
        name: "Drive",
        transport: "streamable-http",
        url: `${s.fakeBase}/mcp-oauth/mcp`,
        authMode: "org_oauth",
      }),
    );
    const orgSecret = await ok(
      sam.request("POST", "/api/v1/mcp-servers", {
        name: "Wiki",
        transport: "streamable-http",
        url: `http://fake-mcp:${keyedPort}/mcp`,
        authMode: "org_secret",
      }),
    );
    await fails(putKey(sam, finanzasId, orgOAuth.id), 409, "org_credential_mode");
    await fails(putKey(sam, finanzasId, orgSecret.id), 409, "not_per_member");
    const refused = await fails(putKey(mia, finanzasId, holded.id), 403, "bot_account_not_allowed");
    expect(refused.error.message).toBe(
      "Only admins who manage MCP servers can give a team bot a fixed account.",
    );
    await fails(putKey(sam, novaId, holded.id), 404, "agent_not_found");
    await fails(putKey(leo, finanzasId, holded.id), 404, "agent_not_found");
    // None of the refusals wrote a row or touched Finanzas's key.
    expect(await botRow(finanzasId, orgOAuth.id)).toBeUndefined();
    expect(await botRow(finanzasId, orgSecret.id)).toBeUndefined();
    expect((await botRow(finanzasId, holded.id))?.created_by).toBe(samId);
    expect(await botRow(novaId, holded.id)).toBeUndefined();
    // The owner sets her own agent's account.
    await ok(putKey(ana, novaId, holded.id, "ana-nova-key-0001"));
    expect(await botRow(novaId, holded.id)).toMatchObject({
      ...botAccount(novaId, "secret"),
      status: "connected",
      created_by: anaId,
    });
    await fails(
      sam.request("PUT", `/api/v1/agents/${finanzasId}/connectors/${holded.id}/secret`, { value: "a\nb" }),
      400,
      "invalid_key",
    );
  });

  it("a fixed account that needs reconnecting refuses with who set it up, and posts no Connect card to the asker", async () => {
    const connected = await botRow(finanzasId, holded.id);
    expect(connected).toMatchObject({ ...botAccount(finanzasId, "secret"), status: "connected" });
    await s.su.query(
      "update app.connector_accounts set status = 'needs_reconnect' where agent_id = $1 and server_id = $2",
      [finanzasId, holded.id],
    );
    try {
      // The same account (id and sealed secret) now needs reconnecting on the account model.
      expect(await botRow(finanzasId, holded.id)).toMatchObject({
        ...botAccount(finanzasId, "secret"),
        id: connected?.id,
        secret_id: connected?.secret_id,
        status: "needs_reconnect",
      });
      const cardsBefore = await cardsIn(miaDm, finanzasId);
      const before = upstreamCalls.length;
      const ev = await turnOf(mia, miaDm, finanzasId);
      const res = await callFrom(ev, finanzasId);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(codeOf(res)).toBe("needs_reconnect");
      expect(messageOf(res)).toBe(
        "The fixed Holded account this bot uses needs to be reconnected. Ask Víctor Ruiz, who set it up.",
      );
      expect(upstreamCalls.length).toBe(before);
      expect(await cardsIn(miaDm, finanzasId)).toEqual(cardsBefore);
      // 07.40 review LO-04: the tool is not offered while the fixed account needs reconnecting; the turn says why.
      expect(ev.turn.withheld ?? []).toContainEqual(
        expect.objectContaining({
          reason: "needs_reconnect",
          tool: expect.stringMatching(`^${holded.safeName}__`),
        }),
      );
      const listed = await cell("/connectors/list", { eventId: ev.eventId, agentId: finanzasId });
      expect(listedStatus(listed, holded.safeName)).toBeUndefined();
    } finally {
      await s.su.query(
        "update app.connector_accounts set status = 'connected' where agent_id = $1 and server_id = $2",
        [finanzasId, holded.id],
      );
    }
  });
});

// ---------------------------------------------------------------- Task 2: the bot's OAuth sign-in

describe("bot sign-in: Sam signs Finanzas in to a per-member OAuth CRM, bound to the bot and re-checked at the callback", () => {
  let crm: Json;

  const startBot = (as: TestClient, agentId: string, serverId: string) =>
    as.request("POST", `/api/v1/agents/${agentId}/connectors/${serverId}/connect`);

  const landing = (serverId: string, error?: string) =>
    `${BOT_WEB}/${finanzasId}?connector=${serverId}${error ? `&error=${error}` : ""}`;

  it("start → a flow record for the bot → callback with Sam's session → Finanzas's row is connected as the grant's account", async () => {
    crm = await registerConnector(s, { name: "CRM" });
    const start = await ok(startBot(sam, finanzasId, crm.id));
    const state = new URL(start.authorizeUrl).searchParams.get("state") ?? "";
    const record = JSON.parse(
      (await s.stack.built.core.bus.pub.get(`ocw:conn:oauth:${state}`)) ?? "{}",
    ) as Json;
    expect(record).toMatchObject({
      principal: "bot",
      agentId: finanzasId,
      userId: samId,
      organizationId: s.orgA,
      serverId: crm.id,
    });
    const done = await callback(s, await authorize(s, start.authorizeUrl), sam);
    expect(done).toEqual({ status: 302, location: landing(crm.id) });
    const row = await botRow(finanzasId, crm.id);
    expect(row).toMatchObject({
      ...botAccount(finanzasId, "oauth"),
      status: "connected",
      created_by: samId,
      account_label: expect.stringMatching(/^sub_[A-Za-z0-9_-]+@fake-mcp\.test$/u),
      issuer: expect.any(String),
    });
    // Sealed for the bot: the bot's AAD opens an OAuth bundle; Sam has no member connection of his own.
    const opened = await reveal(row?.secret_id, botConnectionAad(s.orgA, finanzasId, crm.id));
    expect(JSON.parse(opened ?? "{}")).toMatchObject({ kind: "oauth" });
    expect(await connectionRow(s, samId, crm.id)).toBeUndefined();
    const audit = (await auditRows(s, s.orgA, ["connector.bot_account_connected"])).filter(
      (r) => r.metadata.serverId === crm.id,
    );
    expect(audit.map((r) => [r.user_id, r.metadata])).toEqual([
      [samId, { agentId: finanzasId, serverId: crm.id }],
    ]);
    // The first connection probed the catalog with the bot's token.
    const tools = (
      await s.su.query("select name from app.mcp_server_tools where server_id = $1 order by name", [crm.id])
    ).rows.map((r) => r.name);
    expect(tools).toContain("whoami");
  });

  it("the bot's grant, whoever asks: Mia has her own CRM account, yet her call through Finanzas answers as the bot's subject", async () => {
    expect((await connectOAuth(s, mia, crm.id)).status).toBe(302);
    const miaSubject = String((await connectionRow(s, miaId, crm.id))?.account_label ?? "").replace(
      /@fake-mcp\.test$/u,
      "",
    );
    const botSubject = String((await botRow(finanzasId, crm.id))?.account_label ?? "").replace(
      /@fake-mcp\.test$/u,
      "",
    );
    expect(miaSubject).toMatch(/^sub_/u);
    expect(botSubject).toMatch(/^sub_/u);
    expect(botSubject).not.toBe(miaSubject);
    await ok(
      sam.request("PATCH", `/api/v1/agents/${finanzasId}/capabilities`, {
        tools: [
          ...["echo", "write_note"].map((t) => ({
            sourceKind: "mcp",
            sourceId: holded.id,
            tool: `${holded.safeName}__${t}`,
          })),
          { sourceKind: "mcp", sourceId: crm.id, tool: `${crm.safeName}__whoami` },
        ],
      }),
    );
    const ev = await turnOf(mia, miaDm, finanzasId);
    expect(ev.turn.tools).toEqual(expect.arrayContaining([`${crm.safeName}__whoami`]));
    const res = await cell("/connectors/call", {
      eventId: ev.eventId,
      agentId: finanzasId,
      connector: crm.safeName,
      tool: "whoami",
      arguments: {},
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(JSON.parse(res.body?.content as string).subject).toBe(botSubject);
    const calls = (await auditRows(s, s.orgA, ["bot.tool_call"])).filter(
      (r) => r.metadata.eventId === ev.eventId,
    );
    expect(calls[0]?.metadata).toMatchObject({ credential: "bot", sourceId: crm.id });
  });

  it("the callback re-checks D-30: Sam loses mcp.manage mid-flow → an error code and no row; Mia's session → session_mismatch", async () => {
    const other = await registerConnector(s, { name: "CRM Two" });
    const started = await ok(startBot(sam, finanzasId, other.id));
    const location = await authorize(s, started.authorizeUrl);
    const rule = await ok(
      sam.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: samId,
        permission: "mcp.manage",
        effect: "deny",
      }),
    );
    try {
      expect(await callback(s, location, sam)).toEqual({
        status: 302,
        location: landing(other.id, "bot_account_not_allowed"),
      });
    } finally {
      await ok(sam.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
    }
    expect(await botRow(finanzasId, other.id)).toBeUndefined();

    const again = await ok(startBot(sam, finanzasId, other.id));
    expect(await callback(s, await authorize(s, again.authorizeUrl), mia)).toEqual({
      status: 302,
      location: landing(other.id, "session_mismatch"),
    });
    expect(await botRow(finanzasId, other.id)).toBeUndefined();
    const failed = (await auditRows(s, s.orgA, ["connector.connect_failed"])).filter(
      (r) => r.metadata.serverId === other.id,
    );
    expect(failed.map((r) => r.metadata.code)).toEqual(["bot_account_not_allowed", "session_mismatch"]);
    for (const r of failed) expect(r.metadata).toMatchObject({ principal: "bot", agentId: finanzasId });
  });

  it("start refused for others: Mia → 403, an organization sign-in server → 409, a key server → 409, another organization → 404", async () => {
    const refused = await fails(startBot(mia, finanzasId, crm.id), 403, "bot_account_not_allowed");
    expect(refused.error.message).toBe(
      "Only admins who manage MCP servers can give a team bot a fixed account.",
    );
    const drive = await registerConnector(s, { name: "Drive Two", authMode: "org_oauth" });
    await fails(startBot(sam, finanzasId, drive.id), 409, "org_credential_mode");
    await fails(startBot(sam, finanzasId, holded.id), 409, "wrong_auth_mode");
    await fails(startBot(leo, finanzasId, crm.id), 404, "agent_not_found");
  });
});
