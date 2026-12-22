import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createFakeMcp } from "../../../../../infra/fake-model/fake-mcp.mjs";
import { TestClient } from "../../testing";
import {
  assertNoGlobalFetch,
  auditRows,
  authorize,
  type ConnectorsStack,
  callback,
  fails,
  fakeStats,
  type Json,
  join,
  ok,
  type Res,
  registerConnector,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";

/**
 * 07.26-30 (D-30, D-32, D-45; AGS4-06): a bot's fixed account, managed end to end. The guided sheet reads everything
 * it shows from one endpoint (`GET …/setup`); the account choice is set and changed (`PUT …/account`); the account the
 * bot will use is tested (`POST …/test`) and removed (`DELETE …/connection`, revoked at the provider); and no fixed
 * account or its sealed secret outlives its bot, its server, or a change of the server's URL or mode. Real PostgreSQL +
 * Redis; the keyed fake MCP server (it answers only with `KEY`) runs in-process on loopback and is reached only through
 * the egress guard as the test host `fake-mcp`; the OAuth fake is the stack's.
 *
 * Cast: Sam = `s.victor` (admin: `bot.configure` and `mcp.manage`), Ana (developer: her personal agent Nova), Mia
 * (member of Finance: neither grain), Lia (member, lead of Finance: `bot.configure` on Finance's bots, no `mcp.manage`), Leo =
 * `s.eve` (another organization). Finanzas = a Finance team bot; Caja = a team bot outside any unit. Holded =
 * `per_member_secret` on the keyed fake; CRM = `per_member_oauth` on the OAuth fake.
 */

const CELL_TOKEN = "ocw-test-cell-token-bot-accounts-lifecycle-0123456789";
const KEY = "life-key-CANARY-0c4e9a71b3d25f86";

let s: ConnectorsStack;
let keyed: Server;
let keyedPort = 0;

let sam: TestClient;
let samId = "";
let ana: TestClient;
let mia: TestClient;
let miaId = "";
let lia: TestClient;
let leo: TestClient;

let financeUnit = "";
let holded: Json;
let finanzasId = "";
let cajaId = "";
let novaId = "";
let miaDm = "";

const keyedUrl = (suffix = "") => `http://fake-mcp:${keyedPort}/mcp${suffix}`;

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
async function turnOf(who: TestClient, conversationId: string, agentId: string): Promise<Json> {
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body: "ping" }),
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

const base = (agentId: string, serverId: string) => `/api/v1/agents/${agentId}/connectors/${serverId}`;
const setupOf = (as: TestClient, agentId: string, serverId: string) =>
  as.request("GET", `${base(agentId, serverId)}/setup`);
const chooseMode = (as: TestClient, agentId: string, serverId: string, mode: "member" | "fixed") =>
  as.request("PUT", `${base(agentId, serverId)}/account`, { mode });
const disconnectBot = (as: TestClient, agentId: string, serverId: string) =>
  as.request("DELETE", `${base(agentId, serverId)}/connection`);
const testBot = (as: TestClient, agentId: string, serverId: string) =>
  as.request("POST", `${base(agentId, serverId)}/test`);
const putKey = (as: TestClient, agentId: string, serverId: string, value = KEY) =>
  as.request("PUT", `${base(agentId, serverId)}/secret`, { value });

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

const secretExists = async (id: string | null | undefined) =>
  id ? (await s.su.query("select 1 from app.secrets where id = $1", [id])).rowCount === 1 : false;

/** Forgets this file's per-person rate-limit buckets (many sheet calls from one person in one minute). */
async function resetLimits(): Promise<void> {
  const redis = s.stack.built.core.bus.pub;
  const keys = await redis.keys("ocw:rl:*bot-account-*");
  if (keys.length > 0) await redis.del(keys);
}

/** A fresh `per_member_secret` server on the keyed fake (one per lifecycle case). */
const keyServer = (name: string, extra: Json = {}) =>
  ok(
    sam.request("POST", "/api/v1/mcp-servers", {
      name,
      transport: "streamable-http",
      url: keyedUrl(),
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
      personalAllowed: true,
      ...extra,
    }),
  );

/**
 * Every sealed connector credential of `orgId` that no account (member, organization or bot custody) references: must
 * stay empty (T-0726-30-I).
 */
const orphans = async (orgId: string) =>
  (
    await s.su.query(
      `select s.id from app.secrets s
        where s.organization_id = $1 and s.kind = 'connector_credential'
          and not exists (select 1 from app.connector_accounts a where a.secret_id = s.id)`,
      [orgId],
    )
  ).rows;

const disconnectAudits = async (serverId: string) =>
  (await auditRows(s, s.orgA, ["connector.bot_account_disconnected"])).filter(
    (r) => r.metadata.serverId === serverId,
  );

let leoBot = "";
let leoServer = "";

beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  const handle = createFakeMcp({ token: KEY });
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
  const invite = async (email: string, name: string, role: "developer" | "lead") => {
    const inv = await ok(sam.request("POST", "/api/v1/invitations", { email, role }));
    const c = new TestClient(s.stack.baseUrl);
    const acc = await ok(
      c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
    );
    return [c, acc.user.id as string] as const;
  };
  // Lia's role is Lead (only Leads and Admins lead a unit); Ana is a developer (a personal agent of her own).
  const [liaClient, liaId] = await invite("lia@example.test", "Lia Paz", "lead");
  lia = liaClient;
  [ana] = await invite("ana@example.test", "Ana Ruiz", "developer");

  financeUnit = (
    await ok(sam.request("POST", "/api/v1/units", { kind: "department", name: "Finance", parentId: null }))
  ).id;
  await ok(sam.request("POST", `/api/v1/units/${financeUnit}/members`, { userId: liaId, role: "lead" }));
  // Mia works in Finance (she reads and talks to its bot) without configuring it.
  await ok(sam.request("POST", `/api/v1/units/${financeUnit}/members`, { userId: miaId }));

  holded = await keyServer("Holded");
  const bot = (name: string, username: string, extra: Json = {}) =>
    ok(
      sam.request("POST", "/api/v1/agents", {
        name,
        username,
        instructions: `You are ${name}.`,
        modelProvider: "mock",
        modelId: "mock-1",
        ...extra,
      }),
    );
  finanzasId = (await bot("Finanzas", "finanzas", { unitId: financeUnit })).id;
  cajaId = (await bot("Caja", "caja")).id;
  novaId = (await ok(ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }))).agent.id;

  // Sam's own Holded key: the first connection probes the catalog (two tools).
  await ok(sam.request("PUT", `/api/v1/connectors/${holded.id}/secret`, { value: KEY }));
  // One approval rule: Holded's write tool always asks the person who asked.
  await ok(
    sam.request("POST", "/api/v1/tool-approval-policies", {
      scopeUnitId: null,
      toolPattern: `${holded.safeName}__write_note`,
      mode: "always",
      approverKind: "requester",
    }),
    201,
  );

  // Leo's organization holds a fixed account of its own: no clearing in organization A may ever touch it.
  leoServer = (
    await ok(
      leo.request("POST", "/api/v1/mcp-servers", {
        name: "Holded",
        transport: "streamable-http",
        url: keyedUrl(),
        authMode: "per_member_secret",
        memberHeaderName: "Authorization",
        memberHeaderPrefix: "Bearer ",
      }),
    )
  ).id;
  leoBot = (
    await ok(
      leo.request("POST", "/api/v1/agents", {
        name: "Ledger",
        username: "ledger",
        instructions: "You are Ledger.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id;
  await ok(putKey(leo, leoBot, leoServer));
}, 240_000);

afterEach(async () => {
  assertNoGlobalFetch(s);
  await resetLimits();
});

afterAll(async () => {
  await s?.stop();
  if (keyed) {
    keyed.closeAllConnections();
    await new Promise<void>((resolve) => keyed.close(() => resolve()));
  }
});

// ---------------------------------------------------------------- Task 1: the sheet's endpoint

describe("the sheet reads everything from one endpoint (D-32)", () => {
  it("Sam's setup: server data, the rules that apply, the account choice, no connection, may configure", async () => {
    const setup = await ok(setupOf(sam, finanzasId, holded.id));
    expect(setup).toEqual({
      agentId: finanzasId,
      agentName: "Finanzas",
      server: {
        id: holded.id,
        name: "Holded",
        host: "fake-mcp",
        transport: "streamable-http",
        authMode: "per_member_secret",
        scopes: [],
        status: "ready",
        lastProbeAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
        toolCount: 2,
      },
      rules: { always: [`${holded.safeName}__write_note`], afterOutside: [], approver: "asker" },
      account: { mode: "member", fixedAllowed: true, blockedReason: null },
      connection: null,
      canConfigure: true,
    });
    const json = JSON.stringify(setup);
    for (const key of ['"url"', '"secretId"', '"value"']) expect(json).not.toContain(key);
    expect(json).not.toContain(KEY);
  });

  it("who sees what: Mia, the lead, an organization server, other people's personal agents, another organization", async () => {
    const miaSees = await ok(setupOf(mia, finanzasId, holded.id));
    expect(miaSees.account).toEqual({
      mode: "member",
      fixedAllowed: false,
      blockedReason: "needs_bot_configure",
    });
    expect(miaSees.canConfigure).toBe(false);

    const liaSees = await ok(setupOf(lia, finanzasId, holded.id));
    expect(liaSees.account).toEqual({
      mode: "member",
      fixedAllowed: false,
      blockedReason: "needs_mcp_manage",
    });
    expect(liaSees.canConfigure).toBe(true);

    const drive = await registerOrgConnector(s);
    const orgSees = await ok(setupOf(sam, finanzasId, drive.id));
    expect(orgSees.account).toEqual({
      mode: "organization",
      fixedAllowed: false,
      blockedReason: "org_credential_mode",
    });
    expect(orgSees.server).toMatchObject({ authMode: "org_oauth", host: "fake-mcp" });

    await fails(setupOf(sam, novaId, holded.id), 404, "agent_not_found");
    const anaSees = await ok(setupOf(ana, novaId, holded.id));
    expect(anaSees.account).toEqual({ mode: "member", fixedAllowed: true, blockedReason: null });
    expect(anaSees.canConfigure).toBe(true);
    await fails(setupOf(leo, finanzasId, holded.id), 404, "agent_not_found");
    await fails(setupOf(leo, leoBot, holded.id), 404, "connector_not_found");
  });
});

describe("the account choice (D-30)", () => {
  it("fixed records a pending choice that is no credential; member removes only a pending choice", async () => {
    const chosen = await ok(chooseMode(sam, finanzasId, holded.id, "fixed"));
    expect(chosen.account).toMatchObject({ mode: "fixed" });
    expect(chosen.connection).toEqual({
      status: "pending",
      connectedAs: null,
      connectedAt: expect.any(String),
    });
    expect(await botRow(finanzasId, holded.id)).toMatchObject({
      ...botAccount(finanzasId, "secret"),
      status: "pending",
      secret_id: null,
      created_by: samId,
    });
    expect((await ok(setupOf(sam, finanzasId, holded.id))).connection?.status).toBe("pending");

    // A pending choice holds no credential: Mia's call through Finanzas still uses her own (missing) account.
    await ok(
      sam.request("PATCH", `/api/v1/agents/${finanzasId}/capabilities`, {
        tools: [{ sourceKind: "mcp", sourceId: holded.id, tool: `${holded.safeName}__echo` }],
      }),
    );
    miaDm = (
      await ok(mia.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: finanzasId }] }))
    ).id;
    const ev = await turnOf(mia, miaDm, finanzasId);
    const call = await cell("/connectors/call", {
      eventId: ev.eventId,
      agentId: finanzasId,
      connector: holded.safeName,
      tool: "echo",
      arguments: { text: "hi" },
    });
    expect(call.status, JSON.stringify(call.body)).toBe(409);
    expect((call.body?.error as Json | undefined)?.code).toBe("not_connected");
    const audited = (await auditRows(s, s.orgA, ["bot.tool_call"])).filter(
      (r) => r.metadata.eventId === ev.eventId,
    );
    expect(audited[0]?.metadata).toMatchObject({ credential: "member" });

    const back = await ok(chooseMode(sam, finanzasId, holded.id, "member"));
    expect(back.account).toMatchObject({ mode: "member" });
    expect(back.connection).toBeNull();
    expect(await botRow(finanzasId, holded.id)).toBeUndefined();

    // A connected account is never removed by choosing "each person's own account".
    await ok(chooseMode(sam, finanzasId, holded.id, "fixed"));
    const pendingAccount = await botRow(finanzasId, holded.id);
    expect(pendingAccount).toMatchObject({
      ...botAccount(finanzasId, "secret"),
      status: "pending",
      secret_id: null,
    });
    await ok(putKey(sam, finanzasId, holded.id));
    const connected = await botRow(finanzasId, holded.id);
    // The key fills the pending account in place: the same account id, now connected with a sealed secret.
    expect(connected).toMatchObject({
      ...botAccount(finanzasId, "secret"),
      id: pendingAccount?.id,
      status: "connected",
      secret_id: expect.any(String),
    });
    const kept = await ok(chooseMode(sam, finanzasId, holded.id, "member"));
    expect(kept.account).toMatchObject({ mode: "fixed" });
    expect(kept.connection).toMatchObject({ status: "connected" });
    expect(await botRow(finanzasId, holded.id)).toEqual(connected);
  });

  it("refusals: Mia and the lead may not write, an organization key server is not per-member", async () => {
    const refused = await fails(
      chooseMode(mia, finanzasId, holded.id, "fixed"),
      403,
      "bot_account_not_allowed",
    );
    expect(refused.error.message).toBe(
      "Only admins who manage MCP servers can give a team bot a fixed account.",
    );
    await fails(chooseMode(lia, finanzasId, holded.id, "fixed"), 403, "bot_account_not_allowed");
    await fails(chooseMode(leo, finanzasId, holded.id, "fixed"), 404, "agent_not_found");
    const wiki = await ok(
      sam.request("POST", "/api/v1/mcp-servers", {
        name: "Wiki",
        transport: "streamable-http",
        url: keyedUrl(),
        authMode: "org_secret",
      }),
    );
    await fails(chooseMode(sam, cajaId, wiki.id, "fixed"), 409, "not_per_member");
    expect(await botRow(cajaId, wiki.id)).toBeUndefined();
    // Nothing of Finanzas's connected account moved.
    expect(await botRow(finanzasId, holded.id)).toMatchObject({ status: "connected" });
  });
});

describe("Test: tools/list with the account the bot will use (D-32)", () => {
  it("the fixed account, else the tester's own; without either, own_account_missing; never a key in logs or audit", async () => {
    const fixed = await ok(testBot(sam, finanzasId, holded.id));
    expect(fixed).toEqual({
      ok: true,
      account: "fixed",
      accountLabel: null,
      toolCount: 2,
      tools: [
        { name: "echo", readOnly: expect.any(Boolean), destructive: expect.any(Boolean) },
        { name: "write_note", readOnly: expect.any(Boolean), destructive: expect.any(Boolean) },
      ],
    });
    // The lead may test (bot.configure) even though she may not set the account.
    expect((await ok(testBot(lia, finanzasId, holded.id))).account).toBe("fixed");

    // Caja has no fixed account: Sam's own key is used.
    const member = await ok(testBot(sam, cajaId, holded.id));
    expect(member).toMatchObject({ ok: true, account: "member", accountLabel: null, toolCount: 2 });
    // Ana tests her own Nova: no fixed account and no key of her own.
    expect(await ok(testBot(ana, novaId, holded.id))).toEqual({ ok: false, code: "own_account_missing" });

    await fails(testBot(mia, finanzasId, holded.id), 403, "bot_account_not_allowed");
    await fails(testBot(sam, novaId, holded.id), 404, "agent_not_found");
    await fails(testBot(leo, finanzasId, holded.id), 404, "agent_not_found");

    expect(s.logs.join("\n")).not.toContain(KEY);
    const audit = await s.su.query("select metadata from app.audit_events where organization_id = $1", [
      s.orgA,
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(KEY);
  });
});

describe("Disconnect: revoked at the provider, the row and its secret gone, audited by ids (D-30)", () => {
  it("Finanzas's CRM grant: revoked, deleted, audited; a second disconnect is a 404; Mia may not", async () => {
    const crm = await registerConnector(s, { name: "CRM" });
    const start = await ok(sam.request("POST", `${base(finanzasId, crm.id)}/connect`));
    expect((await callback(s, await authorize(s, start.authorizeUrl), sam)).status).toBe(302);
    const row = await botRow(finanzasId, crm.id);
    expect(row).toMatchObject({ ...botAccount(finanzasId, "oauth"), status: "connected" });
    expect(await secretExists(row?.secret_id)).toBe(true);
    const setup = await ok(setupOf(sam, finanzasId, crm.id));
    expect(setup.connection).toMatchObject({ status: "connected", connectedAs: row?.account_label });
    expect((await ok(testBot(sam, finanzasId, crm.id))).accountLabel).toBe(row?.account_label);

    await fails(disconnectBot(mia, finanzasId, crm.id), 403, "bot_account_not_allowed");
    await fails(disconnectBot(lia, finanzasId, crm.id), 403, "bot_account_not_allowed");
    expect(await botRow(finanzasId, crm.id)).toBeDefined();

    const before = (await fakeStats(s)).revocations;
    expect(await ok(disconnectBot(sam, finanzasId, crm.id))).toEqual({ revoked: true });
    expect((await fakeStats(s)).revocations).toBe(before + 1);
    expect(await botRow(finanzasId, crm.id)).toBeUndefined();
    expect(await secretExists(row?.secret_id)).toBe(false);
    const audit = await disconnectAudits(crm.id);
    expect(audit.map((r) => [r.user_id, r.metadata])).toEqual([
      [samId, { agentId: finanzasId, serverId: crm.id }],
    ]);

    await fails(disconnectBot(sam, finanzasId, crm.id), 404, "connection_not_found");
    expect((await ok(setupOf(sam, finanzasId, crm.id))).account.mode).toBe("member");
    expect(await orphans(s.orgA)).toEqual([]);
  });
});

// ---------------------------------------------------------------- Task 2: no fixed account outlives what it belongs to

describe("lifecycle: no fixed account or its secret outlives its bot, its server, or a URL or mode change (D-45)", () => {
  const fixedSecrets = async (agentIds: string[], serverId: string) => {
    const out: string[] = [];
    for (const agentId of agentIds) {
      const row = await botRow(agentId, serverId);
      expect(row, `${agentId} has a fixed account`).toMatchObject({ status: "connected" });
      expect(await secretExists(row?.secret_id)).toBe(true);
      out.push(row?.secret_id as string);
    }
    return out;
  };

  const goneWith = async (agentIds: string[], serverId: string, secretIds: string[]) => {
    for (const agentId of agentIds) expect(await botRow(agentId, serverId)).toBeUndefined();
    for (const id of secretIds) expect(await secretExists(id)).toBe(false);
  };

  /** Leo's organization is never touched by organization A's clearing. */
  const leoUntouched = async () => {
    const row = await botRow(leoBot, leoServer);
    expect(row).toMatchObject({
      ...botAccount(leoBot, "secret"),
      organization_id: s.orgB,
      status: "connected",
    });
    expect(await secretExists(row?.secret_id)).toBe(true);
    expect(await orphans(s.orgB)).toEqual([]);
  };

  it("server deleted: both bots' accounts and secrets go without a confirmation; with a member too, the confirmation still asks first", async () => {
    const server = await keyServer("Holded S");
    await ok(putKey(sam, cajaId, server.id));
    await ok(putKey(ana, novaId, server.id));
    const secrets = await fixedSecrets([cajaId, novaId], server.id);
    await ok(sam.request("DELETE", `/api/v1/mcp-servers/${server.id}`));
    await goneWith([cajaId, novaId], server.id, secrets);
    const audit = await disconnectAudits(server.id);
    expect(audit.map((r) => r.metadata).sort((a, b) => a.agentId.localeCompare(b.agentId))).toEqual(
      [
        { agentId: cajaId, serverId: server.id },
        { agentId: novaId, serverId: server.id },
      ].sort((a, b) => a.agentId.localeCompare(b.agentId)),
    );
    expect(await orphans(s.orgA)).toEqual([]);

    const shared = await keyServer("Holded S2");
    await ok(sam.request("PUT", `/api/v1/connectors/${shared.id}/secret`, { value: KEY }));
    await ok(putKey(sam, cajaId, shared.id));
    const [cajaSecret] = await fixedSecrets([cajaId], shared.id);
    const memberSecret = (
      await s.su.query(
        "select secret_id from app.connector_accounts where custody = 'member' and owner_user_id = $1 and server_id = $2",
        [samId, shared.id],
      )
    ).rows[0]?.secret_id as string;
    expect(memberSecret).toEqual(expect.any(String));
    await fails(sam.request("DELETE", `/api/v1/mcp-servers/${shared.id}`), 409, "connections_exist");
    expect(await botRow(cajaId, shared.id)).toBeDefined();
    expect(await disconnectAudits(shared.id)).toEqual([]);
    await ok(sam.request("DELETE", `/api/v1/mcp-servers/${shared.id}?clearConnections=true`));
    await goneWith([cajaId], shared.id, [cajaSecret as string, memberSecret]);
    expect((await disconnectAudits(shared.id)).map((r) => r.metadata)).toEqual([
      { agentId: cajaId, serverId: shared.id },
    ]);
    expect(await orphans(s.orgA)).toEqual([]);
    await leoUntouched();
  });

  it("a URL change or a mode switch clears every fixed account of the server; a rename or a flag clears nothing", async () => {
    const server = await keyServer("Holded U");
    await ok(putKey(sam, cajaId, server.id));
    await ok(putKey(ana, novaId, server.id));
    const before = await botRow(cajaId, server.id);

    await ok(sam.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { name: "Holded U2" }));
    await ok(sam.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { trustedChaining: true }));
    expect(await botRow(cajaId, server.id)).toEqual(before);
    expect(await disconnectAudits(server.id)).toEqual([]);

    const secrets = await fixedSecrets([cajaId, novaId], server.id);
    await ok(sam.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { url: keyedUrl("?v=2") }));
    await goneWith([cajaId, novaId], server.id, secrets);
    expect((await disconnectAudits(server.id)).map((r) => r.metadata.agentId).sort()).toEqual(
      [cajaId, novaId].sort(),
    );
    expect(await orphans(s.orgA)).toEqual([]);

    // Set again on the new URL, then a switch to the per-member sign-in mode clears it too.
    await ok(putKey(sam, cajaId, server.id));
    const [again] = await fixedSecrets([cajaId], server.id);
    await ok(sam.request("PATCH", `/api/v1/mcp-servers/${server.id}`, { authMode: "per_member_oauth" }));
    await goneWith([cajaId], server.id, [again as string]);
    expect(await disconnectAudits(server.id)).toHaveLength(3);
    expect(await orphans(s.orgA)).toEqual([]);
    await leoUntouched();
  });

  it("bot deleted: its fixed accounts and their secrets go in the delete's transaction; another bot's stay", async () => {
    await ok(putKey(ana, novaId, holded.id));
    const [finanzasSecret] = await fixedSecrets([finanzasId], holded.id);
    const [novaSecret] = await fixedSecrets([novaId], holded.id);
    const auditsOf = async (agentId: string) =>
      (await disconnectAudits(holded.id)).filter((r) => r.metadata.agentId === agentId);
    expect(await auditsOf(finanzasId)).toEqual([]);

    await ok(sam.request("DELETE", `/api/v1/agents/${finanzasId}`));
    await goneWith([finanzasId], holded.id, [finanzasSecret as string]);
    expect((await auditsOf(finanzasId)).map((r) => [r.user_id, r.metadata])).toEqual([
      [samId, { agentId: finanzasId, serverId: holded.id }],
    ]);
    expect(await botRow(novaId, holded.id)).toMatchObject({ status: "connected", secret_id: novaSecret });
    expect(await secretExists(novaSecret)).toBe(true);

    await ok(ana.request("DELETE", `/api/v1/agents/${novaId}`));
    await goneWith([novaId], holded.id, [novaSecret as string]);
    expect((await auditsOf(novaId)).map((r) => r.metadata)).toEqual([
      { agentId: novaId, serverId: holded.id },
    ]);
    expect(await orphans(s.orgA)).toEqual([]);
    await leoUntouched();
  });
});
