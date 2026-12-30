import { mcpServers, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import {
  accountBundleOf,
  assertNoGlobalFetch,
  auditRows,
  authorize,
  CC_SECRET,
  type ConnectorsStack,
  callback,
  connectOAuth,
  connectOrgOAuth,
  fakeStats,
  type Json,
  ok,
  orgConnectionRow,
  PRE_REGISTERED_CC,
  type Res,
  registerConnector,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { actionHash } from "../approval/hash";
import {
  type AccountOffer,
  accountCandidates,
  accountCovers,
  accountInAudience,
  accountOffers,
  accountPeople,
  clearAccounts,
  storeSharedAccount,
} from "../connectors";
import { connectorAuthorities, consentAccount } from "../tool-approval/eligibility";
import { toolCallHashTuple } from "../tool-approval/kind";
import { callWith } from "../watched";
import { storeBotConnection } from "./credentials";

/**
 * 07.40-01 (D-01, D-03, D-04, D-05; CC-01, CC-03, CC-04, CC-05), the tracer: one `org_oauth` server holds the company
 * account the organization signed in with (info@, the legacy organization row mirrored into `connector_accounts`, AAD
 * form 3) and a Soporte-only account (soporte@, sealed with AAD form 4). Through the real connector proxy a Soporte
 * member's bot call uses soporte@ and every other member's uses the company account; two equally specific team
 * accounts refuse with `account_choice_required` and their labels; a team account never answers in a conversation that
 * someone outside its audience reads (fail closed until the reader rule lands). Every completed call is audited with
 * the account id, its audience and the surface. Real PostgreSQL + Redis; the fake OAuth-protected MCP server in-process,
 * reached only through the egress guard.
 */

const CELL_TOKEN = "ocw-test-cell-token-account-resolution-0123456789";

let s: ConnectorsStack;
let server: Json;
let safe = "";
let scoutId = "";
let soporte = "";
let ventas = "";
let samDm = "";
let alexDm = "";
let opsId = "";
let companyAccountId = "";
let soporteAccountId = "";
const SOPORTE_SUBJECT = `sub_cc_${PRE_REGISTERED_CC}`;

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

async function turnOf(
  who: { request: ConnectorsStack["victor"]["request"] },
  conversationId: string,
  mention = false,
): Promise<Json> {
  await finishFixtureTurns(s.stack, s.su, conversationId);
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: mention ? "@scout who are we on the mailbox?" : "who are we on the mailbox?",
      ...(mention ? { mentions: [{ kind: "agent", id: scoutId }] } : {}),
    }),
  );
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
      [`cell:${s.orgA}`, msg.id, scoutId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0].payload as Json;
}

const call = (ev: Json) =>
  cell("/connectors/call", {
    eventId: ev.eventId,
    agentId: scoutId,
    connector: safe,
    tool: "whoami",
    arguments: {},
  });

const subjectOf = (r: Res) => JSON.parse(String(r.body?.content)).subject as string;

/** The last `bot.tool_call.completed` (and its claim) of `userId`'s whoami calls on `connector` (the first server by default). */
async function lastAudit(
  userId: string,
  connector = safe,
  tool = "whoami",
): Promise<{ claim: Json; done: Json }> {
  const mine = (rows: Json[]) =>
    rows.filter((r) => r.user_id === userId && r.metadata.tool === `${connector}__${tool}`);
  const claims = mine(await auditRows(s, s.orgA, ["bot.tool_call"]));
  const done = mine(await auditRows(s, s.orgA, ["bot.tool_call.completed"]));
  return { claim: claims.at(-1) as Json, done: done.at(-1) as Json };
}

/** A client-credentials token for the fake's confidential client, obtained the way the API would. */
async function ccBundle(): Promise<Json> {
  const issuer = `${s.fakeBase}/mcp-oauth`;
  const resource = `${s.fakeBase}/mcp-oauth/mcp`;
  const res = await s.browser.fetch(
    `${issuer}/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: PRE_REGISTERED_CC,
        client_secret: CC_SECRET,
        resource,
      }).toString(),
    },
    { privateAllow: [`fake-mcp:${s.fakePort}`] },
  );
  const token = (await res.json()) as Json;
  expect(res.status, JSON.stringify(token)).toBe(200);
  return {
    kind: "client_credentials",
    clientId: PRE_REGISTERED_CC,
    clientSecret: CC_SECRET,
    tokenEndpoint: `${issuer}/token`,
    issuer,
    resource,
    revocationEndpoint: `${issuer}/revoke`,
    authMethod: "client_secret_post",
    scopes: [],
    accessToken: token.access_token,
    expiresAt: Date.now() + Number(token.expires_in) * 1000,
    issuedAt: Date.now(),
  };
}

async function storeTeamAccount(label: string, unitId: string): Promise<string> {
  const { core } = s.stack.built;
  const bundle = await ccBundle();
  const row = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
    storeSharedAccount(tx, core, {
      serverId: server.id,
      label,
      audience: { kind: "units", unitIds: [unitId] },
      method: "client_credentials",
      // biome-ignore lint/suspicious/noExplicitAny: the test builds the sealed bundle literally
      bundle: bundle as any,
      createdBy: s.victorId,
    }),
  );
  return row.id;
}

const candidatesFor = (organizationId: string, userId: string, asUser: string = userId) => {
  const { core } = s.stack.built;
  return core.db.withTenant({ organizationId, userId: asUser }, (tx) =>
    accountCandidates(tx, { serverId: server.id, userId, agentId: scoutId }),
  );
};

beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  scoutId = (
    await ok(
      s.victor.request("POST", "/api/v1/agents", {
        name: "Scout",
        username: "scout",
        instructions: "You are Scout.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id;
  server = await registerOrgConnector(s, { name: "Acme Mail" });
  safe = server.safeName;
  // The company account: the organization's sign-in (info@), mirrored into connector_accounts with the same id.
  expect((await connectOrgOAuth(s, s.victor, server.id)).status).toBe(302);
  companyAccountId = String((await orgConnectionRow(s, s.orgA, server.id))?.id);
  const caps = await ok(s.victor.request("GET", `/api/v1/agents/${scoutId}/capabilities`));
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
      tools: [
        ...caps.tools
          .filter((t: Json) => t.granted)
          .map((t: Json) => ({ sourceKind: t.sourceKind, sourceId: t.sourceId, tool: t.tool })),
        { sourceKind: "mcp", sourceId: server.id, tool: `${safe}__whoami` },
      ],
    }),
  );
  const unit = async (name: string) =>
    (await ok(s.victor.request("POST", "/api/v1/units", { kind: "department", name, parentId: null }))).id;
  soporte = await unit("Soporte");
  ventas = await unit("Ventas");
  await ok(s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.samId }));
  samDm = (await ok(s.sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: scoutId }] })))
    .id;
  alexDm = (
    await ok(s.alex.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: scoutId }] }))
  ).id;
  opsId = (await ok(s.victor.request("POST", "/api/v1/channels", { name: "ops", visibility: "private" }))).id;
  for (const id of [s.samId, s.alexId])
    await ok(s.victor.request("POST", `/api/v1/channels/${opsId}/members`, { kind: "user", id }));
  await ok(s.victor.request("POST", `/api/v1/channels/${opsId}/members`, { kind: "agent", id: scoutId }));
  soporteAccountId = await storeTeamAccount("soporte@", soporte);
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(s);
});

afterAll(async () => {
  await s?.stop();
});

describe("the most specific shared account answers (success criterion 1, organization custody)", () => {
  it("backfills the company account with the legacy id and seals the team account with AAD form 4", async () => {
    const rows = (
      await s.su.query(
        "select id, custody, audience_kind, aad_form, label, secret_id from app.connector_accounts where server_id = $1 order by aad_form",
        [server.id],
      )
    ).rows as Json[];
    const legacy = await orgConnectionRow(s, s.orgA, server.id);
    expect(rows).toEqual([
      expect.objectContaining({
        id: companyAccountId,
        custody: "org",
        audience_kind: "company",
        aad_form: 3,
        secret_id: legacy?.secret_id,
      }),
      expect.objectContaining({
        id: soporteAccountId,
        custody: "org",
        audience_kind: "units",
        aad_form: 4,
        label: "soporte@",
      }),
    ]);
    const created = (await auditRows(s, s.orgA, ["connector.account_created"])).at(-1);
    expect(created?.resource_id).toBe(soporteAccountId);
    expect(created?.metadata).toMatchObject({ serverId: server.id, audience: "units", targetCount: 1 });
    expect(JSON.stringify(created)).not.toMatch(/fakeat_|CANARY/u);
  });

  it("a Soporte member's call uses soporte@ and is audited with its account id, audience and surface", async () => {
    const answer = await call(await turnOf(s.sam, samDm));
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(subjectOf(answer)).toBe(SOPORTE_SUBJECT);
    const { claim, done } = await lastAudit(s.samId);
    for (const row of [claim, done]) {
      expect(row.metadata).toMatchObject({
        credential: "organization",
        accountId: soporteAccountId,
        audience: "units",
        surface: "bot_turn",
      });
    }
    expect(done.metadata.status).toBe("ok");
    expect(JSON.stringify([claim, done])).not.toMatch(/fakeat_|CANARY|Bearer/u);
  });

  it("any other member's call uses the company account", async () => {
    const answer = await call(await turnOf(s.alex, alexDm));
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(subjectOf(answer)).not.toBe(SOPORTE_SUBJECT);
    const company = String((await orgConnectionRow(s, s.orgA, server.id))?.account_label).replace(
      /@fake-mcp\.test$/u,
      "",
    );
    expect(subjectOf(answer)).toBe(company);
    const { claim, done } = await lastAudit(s.alexId);
    for (const row of [claim, done]) {
      expect(row.metadata).toMatchObject({
        credential: "organization",
        accountId: companyAccountId,
        audience: "company",
        surface: "bot_turn",
      });
    }
  });

  it("a team account never answers where someone outside its audience reads (fails closed to the company account)", async () => {
    const answer = await call(await turnOf(s.sam, opsId, true));
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(subjectOf(answer)).not.toBe(SOPORTE_SUBJECT);
    expect((await lastAudit(s.samId)).done.metadata).toMatchObject({
      accountId: companyAccountId,
      audience: "company",
    });
  });

  it("a member outside every audience, another member's lens and another tenant never list soporte@", async () => {
    const alex = await candidatesFor(s.orgA, s.alexId);
    expect(alex.map((c) => c.label)).not.toContain("soporte@");
    expect(alex.map((c) => c.accountId)).toEqual([companyAccountId]);
    const sam = await candidatesFor(s.orgA, s.samId);
    expect(sam.map((c) => c.accountId).sort()).toEqual([companyAccountId, soporteAccountId].sort());
    // Víctor's session cannot enumerate Sam's candidates; Eve's organization sees nothing of org A.
    expect(await candidatesFor(s.orgA, s.samId, s.victorId)).toEqual([]);
    expect(await candidatesFor(s.orgB, s.eveId)).toEqual([]);
    // The candidates never carry a secret reference or an issuer.
    expect(JSON.stringify(sam)).not.toMatch(/secret|issuer/iu);
  });

  it("two equally specific team accounts refuse with account_choice_required and both labels", async () => {
    await storeTeamAccount("ventas@", ventas);
    await ok(s.victor.request("POST", `/api/v1/units/${ventas}/members`, { userId: s.samId }));
    const refused = await call(await turnOf(s.sam, samDm));
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body?.error).toMatchObject({
      code: "account_choice_required",
      details: { accounts: expect.arrayContaining(["soporte@", "ventas@"]) },
    });
    // Alex, in neither team, still uses the company account.
    const alex = await call(await turnOf(s.alex, alexDm));
    expect(alex.status, JSON.stringify(alex.body)).toBe(200);
    expect((await lastAudit(s.alexId)).done.metadata.accountId).toBe(companyAccountId);
  });
});

describe("approvals and consents bind the exact organization account (07.40-14, D-04, T-07.40-14-03)", () => {
  // `create_record`: a tool name a reusable consent may cover (`eligibleToolName`), marked non-destructive here (the
  // fake declares it destructive, which no consent covers). The tokens lack its scope, so the service refuses the call;
  // what is proven is which account each call ran on and which approval answered it.
  const TOOL = () => `${safe}__create_record`;
  const done = async () => (await lastAudit(s.samId, safe, "create_record")).done.metadata;
  let policyId = "";
  let companyLabel = "";

  /** Sam asks in his DM, naming `account` (or none), with `detail` as the arguments; the raw answer. */
  async function ask(detail: string, account?: string, eventId?: string) {
    const ev = eventId ? { eventId } : await turnOf(s.sam, samDm);
    return cell("/connectors/call", {
      eventId: ev.eventId,
      agentId: scoutId,
      connector: safe,
      tool: "create_record",
      arguments: { text: detail },
      ...(account === undefined ? {} : { account }),
      toolCallId: `client-${detail}`,
    });
  }

  /** The waiting request of a 409 `approval_required` and its stored call row. */
  async function pending(r: Res): Promise<Json> {
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body?.error.code, JSON.stringify(r.body)).toBe("approval_required");
    const id = r.body?.error.details.approval.id as string;
    const [row] = (
      await s.su.query(
        `select a.id, a.action_hash, a.card_message_id, t.id as call_id, t.connection_id, t.consent_binding,
                t.agent_id, t.requested_for_user_id, t.conversation_id, t.tool, t.arguments_sha256, t.requester_decides
           from app.approval_requests a join app.tool_call_approvals t on t.id = a.resource_id where a.id = $1`,
        [id],
      )
    ).rows;
    return row as Json;
  }

  /** Sam approves (optionally for a reusable scope); the event id of the re-entered turn. */
  async function approve(row: Json, scope?: string): Promise<string> {
    await ok(
      s.sam.request("POST", `/api/v1/approvals/${row.id}/decision`, {
        outcome: "approved",
        actionHash: row.action_hash,
        ...(scope ? { scope } : {}),
      }),
    );
    const [delivery] = (
      await s.su.query(
        "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2",
        [`cell:${s.orgA}`, row.card_message_id],
      )
    ).rows;
    return String(delivery.payload.eventId);
  }

  beforeAll(async () => {
    const caps = await ok(s.victor.request("GET", `/api/v1/agents/${scoutId}/capabilities`));
    await ok(
      s.victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
        tools: [
          ...caps.tools
            .filter((t: Json) => t.granted)
            .map((t: Json) => ({ sourceKind: t.sourceKind, sourceId: t.sourceId, tool: t.tool })),
          { sourceKind: "mcp", sourceId: server.id, tool: TOOL() },
        ],
      }),
    );
    await s.su.query(
      "update app.mcp_server_tools set destructive=false where server_id=$1 and name='create_record'",
      [server.id],
    );
    // An organization rule the requester decides, whose approvals may be remembered (a person's own rule may not).
    policyId = String(
      (
        await s.su.query(
          `insert into app.tool_approval_policies
             (organization_id, tool_pattern, mode, approver_kind, approver_user_ids, reusable_scopes, created_by, updated_by)
           values ($1, $2, 'always', 'requester', '{}', ARRAY['task','hour','always'], $3, $3) returning id`,
          [s.orgA, TOOL(), s.victorId],
        )
      ).rows[0].id,
    );
    companyLabel = String(
      (await s.su.query("select label from app.connector_accounts where id=$1", [companyAccountId])).rows[0]
        .label,
    );
  });

  afterAll(async () => {
    await s.su.query("delete from app.tool_approval_policies where id=$1", [policyId]);
    await s.su.query(
      "update app.mcp_server_tools set destructive=true where server_id=$1 and name='create_record'",
      [server.id],
    );
  });

  it("a consent given on soporte@ never applies to a call that runs on the company account", async () => {
    const first = await pending(await ask("consent", "soporte@"));
    expect(first.connection_id).toBe(soporteAccountId);
    expect((await ok(s.sam.request("GET", `/api/v1/approvals/${first.id}`))).reusableScopes).toEqual(
      expect.arrayContaining(["hour"]),
    );
    const rerun = await approve(first, "hour");
    const ran = await ask("consent", undefined, rerun);
    expect(ran.status, JSON.stringify(ran.body)).not.toBe(409);
    expect(await done()).toMatchObject({ accountId: soporteAccountId, audience: "units" });

    // The same call on soporte@ again: the consent answers.
    const again = await ask("consent", "soporte@");
    expect(again.status, JSON.stringify(again.body)).not.toBe(409);
    expect(await done()).toMatchObject({ accountId: soporteAccountId, audience: "units" });

    // The same arguments on the company account: a new request bound to that account, never the consent.
    const other = await pending(await ask("consent", companyLabel));
    expect(other.connection_id).toBe(companyAccountId);
    expect(other.id).not.toBe(first.id);
  });

  it("a legacy grant bound to no account runs only with the company account sealed before 07.40", async () => {
    const row = await pending(await ask("legacy", "soporte@"));
    const rerun = await approve(row);
    // Rewrite the grant as one signed before the account atom existed (no account, no consent binding).
    const legacy = actionHash(
      "tool.call",
      toolCallHashTuple({
        agentId: row.agent_id,
        requestedForUserId: row.requested_for_user_id,
        conversationId: row.conversation_id,
        tool: row.tool,
        argumentsSha256: row.arguments_sha256,
        requesterDecides: row.requester_decides,
        botAccount: false,
      }),
    );
    // The stored request rows are immutable (a trigger): rewritten here with triggers off for this session only, as a
    // row written before 07.40 would read.
    await s.su.query("set session_replication_role = replica");
    try {
      await s.su.query(
        "update app.tool_call_approvals set connection_id=null, consent_binding=null, action_hash=$2 where id=$1",
        [row.call_id, legacy],
      );
      await s.su.query("update app.approval_requests set action_hash=$2 where id=$1", [row.id, legacy]);
    } finally {
      await s.su.query("set session_replication_role = origin");
    }
    // Sam's own default pick is a tie (soporte@ / ventas@): the legacy grant still runs, on the company account.
    const ran = await ask("legacy", undefined, rerun);
    expect(ran.status, JSON.stringify(ran.body)).not.toBe(409);
    expect(await done()).toMatchObject({
      accountId: companyAccountId,
      audience: "company",
      credential: "organization",
    });
  });
});

describe("every account kind answers through one resolver (07.40-14, D-03, D-04)", () => {
  let tickets: Json;
  let tsafe = "";
  let desk = "";
  let infoId = "";
  let helpId = "";
  let samOwn: Json;
  const subject: Record<string, string> = {};
  const bundles: Record<string, Json> = {};

  const subjectOfLabel = (label: unknown) => String(label ?? "").replace(/@fake-mcp\.test$/u, "");
  const callT = (ev: Json, extra: Json = {}) =>
    cell("/connectors/call", {
      eventId: ev.eventId,
      agentId: scoutId,
      connector: tsafe,
      tool: "whoami",
      arguments: {},
      ...extra,
    });
  const httpT = (ev: Json, account?: string) =>
    cell("/http-requests", {
      eventId: ev.eventId,
      agentId: scoutId,
      handle: tsafe,
      method: "POST",
      url: `${s.fakeBase}/mcp-oauth/mcp`,
      ...(account ? { account } : {}),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      }),
    });
  const listT = async (ev: Json): Promise<Json> => {
    const { connectors } = await ok(cell("/connectors/list", { eventId: ev.eventId, agentId: scoutId }));
    return (connectors as Json[]).find((c) => c.connector === tsafe) as Json;
  };
  const cardsIn = async (conversationId: string) =>
    (
      await s.su.query(
        `select c.message_id from app.message_cards c join app.messages m on m.id = c.message_id
          where m.conversation_id = $1 and c.agent_id = $2`,
        [conversationId, scoutId],
      )
    ).rows.length;
  /** Every claim and completion of the last whoami call carries the account, its audience, the surface and the custody. */
  async function audited(userId: string, expected: Json): Promise<void> {
    const { claim, done } = await lastAudit(userId, tsafe);
    for (const row of [claim, done]) expect(row.metadata).toMatchObject({ ...expected, surface: "bot_turn" });
    expect(JSON.stringify([claim, done])).not.toMatch(/fakeat_|Bearer/u);
  }
  async function shared(label: string, audience: Json, bundle: Json): Promise<string> {
    const { core } = s.stack.built;
    const row = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeSharedAccount(tx, core, {
        serverId: tickets.id,
        label,
        // biome-ignore lint/suspicious/noExplicitAny: the audience literal is one of SharedAccountAudience's
        audience: audience as any,
        method: "oauth",
        // biome-ignore lint/suspicious/noExplicitAny: the test reuses a sealed bundle the fake issued
        bundle: bundle as any,
        createdBy: s.victorId,
      }),
    );
    return row.id;
  }
  const drop = (ids: string[]) => s.su.query("delete from app.connector_accounts where id = any($1)", [ids]);

  beforeAll(async () => {
    // A per-member sign-in server (D-01: only a catalog entry) holding a company account (info@) and a Soporte account
    // (soporte@), each a grant of its own at the fake (distinct subjects), sealed with AAD form 4.
    tickets = await registerConnector(s, { name: "Tickets" });
    tsafe = tickets.safeName;
    expect((await connectOAuth(s, s.victor, tickets.id)).status).toBe(302);
    for (const label of ["Info", "Help"]) {
      const add = await ok(s.victor.request("POST", `/api/v1/connectors/${tickets.id}/accounts`, { label }));
      expect((await callback(s, await authorize(s, add.authorizeUrl), s.victor)).status).toBe(302);
    }
    const own = (
      await s.su.query(
        "select * from app.connector_accounts where server_id=$1 and custody='member' and owner_user_id=$2",
        [tickets.id, s.victorId],
      )
    ).rows as Json[];
    for (const [key, row] of [
      ["victor", own.find((r) => r.is_default)],
      ["info", own.find((r) => r.label === "Info")],
      ["soporte", own.find((r) => r.label === "Help")],
    ] as const) {
      subject[key] = subjectOfLabel(row?.account_label);
      bundles[key] = (await accountBundleOf(s, row)) as Json;
    }
    expect(new Set(Object.values(subject)).size).toBe(3);
    infoId = await shared("info@", { kind: "company" }, bundles.info as Json);
    helpId = await shared("soporte@", { kind: "units", unitIds: [soporte] }, bundles.soporte as Json);

    const caps = await ok(s.victor.request("GET", `/api/v1/agents/${scoutId}/capabilities`));
    await ok(
      s.victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
        tools: [
          ...caps.tools
            .filter((t: Json) => t.granted)
            .map((t: Json) => ({ sourceKind: t.sourceKind, sourceId: t.sourceId, tool: t.tool })),
          { sourceKind: "mcp", sourceId: tickets.id, tool: `${tsafe}__whoami` },
        ],
      }),
    );
    // `desk`: a private channel every reader of which (Víctor and Sam) is in Soporte.
    await ok(s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.victorId }));
    desk = (await ok(s.victor.request("POST", "/api/v1/channels", { name: "desk", visibility: "private" })))
      .id;
    await ok(s.victor.request("POST", `/api/v1/channels/${desk}/members`, { kind: "user", id: s.samId }));
    await ok(s.victor.request("POST", `/api/v1/channels/${desk}/members`, { kind: "agent", id: scoutId }));
  }, 120_000);

  it("Sam (Soporte) gets soporte@, Alex info@, a named account wins; each call audited with account and audience", async () => {
    const sam = await callT(await turnOf(s.sam, samDm));
    expect(sam.status, JSON.stringify(sam.body)).toBe(200);
    expect(subjectOf(sam)).toBe(subject.soporte);
    await audited(s.samId, { accountId: helpId, audience: "units", credential: "organization" });

    const alex = await callT(await turnOf(s.alex, alexDm));
    expect(alex.status, JSON.stringify(alex.body)).toBe(200);
    expect(subjectOf(alex)).toBe(subject.info);
    await audited(s.alexId, { accountId: infoId, audience: "company", credential: "organization" });

    const named = await callT(await turnOf(s.sam, samDm), { account: "INFO@" });
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect(subjectOf(named)).toBe(subject.info);
    await audited(s.samId, { accountId: infoId, audience: "company" });

    // A label nobody may use here, or another person's own account: not found, with the usable labels only.
    for (const label of ["nobody@", "Info"]) {
      const missing = await callT(await turnOf(s.sam, samDm), { account: label });
      expect(missing.body?.error).toMatchObject({ code: "account_not_found" });
      expect(missing.body?.error.details.accounts).toEqual(["soporte@", "info@"]);
    }
  });

  it("a consent on a per-member server is bound to the exact shared account it was given on (07.40-17)", async () => {
    const { core } = s.stack.built;
    const asUser = <T>(userId: string, fn: (tx: Tx) => Promise<T>) =>
      core.db.withTenant({ organizationId: s.orgA, userId }, fn);
    const identity = (userId: string, connectionId: string | null) =>
      asUser(userId, (tx) =>
        consentAccount(
          tx,
          { agentId: scoutId, userId, serverId: tickets.id, connectionId },
          tickets.authMode,
        ),
      );
    const epoch = async (id: string) => {
      const row = (
        await s.su.query("select id, secret_id, connected_at from app.connector_accounts where id = $1", [id])
      ).rows[0] as Json;
      return [row.id, row.secret_id, new Date(row.connected_at).toISOString()];
    };
    // Each organization-held account counts as itself: soporte@ and info@ never share an identity.
    expect(await identity(s.samId, helpId)).toEqual(await epoch(helpId));
    expect(await identity(s.samId, infoId)).toEqual(await epoch(infoId));
    // Unbound, the account the resolver picks for Sam (soporte@, his team's).
    expect(await identity(s.samId, null)).toEqual(await epoch(helpId));
    // An account outside the asker's audience never binds.
    expect(await identity(s.alexId, helpId)).toBeNull();
    // Only a shared account (form 4) the server's mode can still use counts, as the credential module opens it.
    const help = (
      await s.su.query("select method, aad_form from app.connector_accounts where id = $1", [helpId])
    ).rows[0] as Json;
    try {
      await s.su.query("update app.connector_accounts set method = 'secret' where id = $1", [helpId]);
      expect(await identity(s.samId, helpId)).toBeNull();
      await s.su.query("update app.connector_accounts set method = $2, aad_form = 3 where id = $1", [
        helpId,
        help.method,
      ]);
      expect(await identity(s.samId, helpId)).toBeNull();
    } finally {
      await s.su.query("update app.connector_accounts set method = $2, aad_form = $3 where id = $1", [
        helpId,
        help.method,
        help.aad_form,
      ]);
    }
    // The offer's binding differs per account, so a reusable consent on one never covers the other.
    const binding = (connectionId: string) =>
      asUser(s.samId, (tx) =>
        connectorAuthorities(
          tx,
          { agentId: scoutId, userId: s.samId },
          [`${tsafe}__whoami`],
          new Map(),
          tickets.id,
          connectionId,
        ),
      );
    const [helpOffer] = await binding(helpId);
    const [infoOffer] = await binding(infoId);
    expect(helpOffer?.authority.binding).toMatch(/^[0-9a-f]{64}$/u);
    expect(infoOffer?.authority.binding).toMatch(/^[0-9a-f]{64}$/u);
    expect(helpOffer?.authority.binding).not.toBe(infoOffer?.authority.binding);
  });

  it("two equally specific team accounts: account_choice_required with both labels", async () => {
    const ventasId = await shared("ventas@", { kind: "units", unitIds: [ventas] }, bundles.soporte as Json);
    try {
      const before = await fakeStats(s);
      const tie = await callT(await turnOf(s.sam, samDm));
      expect(tie.status, JSON.stringify(tie.body)).toBe(409);
      expect(tie.body?.error).toMatchObject({ code: "account_choice_required" });
      expect([...((tie.body?.error.details.accounts ?? []) as string[])].sort()).toEqual([
        "soporte@",
        "ventas@",
      ]);
      expect((await fakeStats(s)).mcpRequests).toBe(before.mcpRequests);
    } finally {
      await drop([ventasId]);
    }
  });

  // 07.40 review MD-01: the re-run of an approved call is delivered inside the approver's decision transaction. Sam has
  // no account of his own here; soporte@ (every reader of `desk` is in Soporte) is the bound account, so the re-run
  // offers the tool and the call runs on exactly that account.
  it("an admin's approval of a call on soporte@ re-runs with the tool offered and the bound account", async () => {
    const [policy] = (
      await s.su.query(
        `insert into app.tool_approval_policies
           (organization_id, tool_pattern, mode, approver_kind, approver_user_ids, created_by, updated_by)
         values ($1, $2, 'always', 'admins', '{}', $3, $3) returning id`,
        [s.orgA, `${tsafe}__whoami`, s.victorId],
      )
    ).rows;
    try {
      const exec = (eventId: string) =>
        cell("/connectors/call", {
          eventId,
          agentId: scoutId,
          connector: tsafe,
          tool: "whoami",
          arguments: { detail: "reviewed" },
          toolCallId: "client-reviewed",
        });
      const asked = await exec((await turnOf(s.sam, desk, true)).eventId);
      expect(asked.body?.error?.code, JSON.stringify(asked.body)).toBe("approval_required");
      const id = asked.body?.error.details.approval.id as string;
      const [row] = (
        await s.su.query(
          "select a.action_hash, a.card_message_id, t.connection_id from app.approval_requests a join app.tool_call_approvals t on t.id=a.resource_id where a.id=$1",
          [id],
        )
      ).rows;
      expect(row.connection_id).toBe(helpId);
      await ok(
        s.victor.request("POST", `/api/v1/approvals/${id}/decision`, {
          outcome: "approved",
          actionHash: row.action_hash,
        }),
      );
      const [delivery] = (
        await s.su.query(
          "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2",
          [`cell:${s.orgA}`, row.card_message_id],
        )
      ).rows;
      expect(delivery.payload.turn.tools).toContain(`${tsafe}__whoami`);
      const ran = await exec(delivery.payload.eventId);
      expect(ran.status, JSON.stringify(ran.body)).toBe(200);
      expect(subjectOf(ran)).toBe(subject.soporte);
      await audited(s.samId, { accountId: helpId, audience: "units", credential: "organization" });
      // The approver's transaction never offers the team account for anything else, nor outside its audience.
      expect(delivery.payload.turn.withheld ?? []).not.toContainEqual(
        expect.objectContaining({ tool: `${tsafe}__whoami` }),
      );
    } finally {
      await s.su.query("delete from app.tool_approval_policies where id=$1", [policy.id]);
    }
  });

  // 07.40 review MD-03 (D-04): the connector paths outside the bot proxy resolve accounts the way the proxy does.
  it("a watched-record read on an organization server uses soporte@ only where every reader is in Soporte, audited", async () => {
    const { core } = s.stack.built;
    const row = await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, async (tx) => {
      const [r] = await tx.select().from(mcpServers).where(eq(mcpServers.id, server.id)).limit(1);
      return r;
    });
    if (!row) throw new Error("server row");
    const read = (conversationId: string) =>
      callWith(core, {
        organizationId: s.orgA,
        userId: s.samId,
        conversationId,
        connectionId: null,
        server: row,
        tool: "whoami",
        arguments: {},
      });
    const subjectIn = (out: Awaited<ReturnType<typeof read>>) => {
      expect(out.ok, JSON.stringify(out)).toBe(true);
      return out.ok ? (JSON.parse(out.result.content).subject as string) : "";
    };
    // `desk`: Víctor and Sam, both in Soporte.
    const covered = await read(desk);
    expect(subjectIn(covered)).toBe(SOPORTE_SUBJECT);
    expect(covered.account).toEqual({
      accountId: soporteAccountId,
      audience: "units",
      surface: "watched_record",
    });
    // `ops`: Alex reads too, so the company account answers, as the bot's own call does there.
    const open = await read(opsId);
    expect(subjectIn(open)).not.toBe(SOPORTE_SUBJECT);
    expect(open.account).toEqual({
      accountId: companyAccountId,
      audience: "company",
      surface: "watched_record",
    });
  });

  it("Re-probe uses the company account Settings shows when there is no per-server account, audited", async () => {
    const wiki = await registerOrgConnector(s, { name: "Acme Wiki" });
    const { core } = s.stack.built;
    const bundle = await ccBundle();
    const ops = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeSharedAccount(tx, core, {
        serverId: wiki.id,
        label: "ops@",
        audience: { kind: "company" },
        method: "client_credentials",
        // biome-ignore lint/suspicious/noExplicitAny: the test builds the sealed bundle literally
        bundle: bundle as any,
        createdBy: s.victorId,
      }),
    );
    const probed = await ok(s.victor.request("POST", `/api/v1/connectors/${wiki.id}/probe`));
    expect(probed.status).toBe("ready");
    const audit = (await auditRows(s, s.orgA, ["connector.probed"])).at(-1);
    expect(audit?.metadata).toMatchObject({
      serverId: wiki.id,
      accountId: ops.id,
      audience: "company",
      surface: "settings_probe",
    });
    expect(JSON.stringify(audit)).not.toMatch(/fakeat_|Bearer/u);
  });

  it("ocw_connector_find reports a shared account in the asker's audience as connected (W-3)", async () => {
    const catalog = async (who: { request: ConnectorsStack["victor"]["request"] }) =>
      (
        (await ok(who.request("POST", "/api/v1/connectors/find", { query: "Tickets" }))).result
          .catalog as Json[]
      ).find((c) => c.name === "Tickets");
    // Alex has no own Tickets account; info@ is the company's.
    expect(await catalog(s.alex)).toMatchObject({ state: "connected" });
  });

  it("Sam's own default answers in his DM; in a channel only Soporte reads, soporte@", async () => {
    expect((await connectOAuth(s, s.sam, tickets.id)).status).toBe(302);
    samOwn = (
      await s.su.query(
        "select * from app.connector_accounts where server_id=$1 and owner_user_id=$2 and is_default",
        [tickets.id, s.samId],
      )
    ).rows[0] as Json;
    const dm = await callT(await turnOf(s.sam, samDm));
    expect(dm.status, JSON.stringify(dm.body)).toBe(200);
    expect(subjectOf(dm)).toBe(subjectOfLabel(samOwn.account_label));
    await audited(s.samId, { accountId: samOwn.id, audience: "owner", credential: "member" });

    const channel = await callT(await turnOf(s.sam, desk, true));
    expect(channel.status, JSON.stringify(channel.body)).toBe(200);
    expect(subjectOf(channel)).toBe(subject.soporte);
    await audited(s.samId, { accountId: helpId, audience: "units", credential: "organization" });
  });

  it("ocw_connector_list names the usable accounts (own first, then shared by rank, whose each is), never another person's", async () => {
    const dm = await listT(await turnOf(s.sam, samDm));
    expect(dm.status).toBe("connected");
    expect(dm.accounts).toEqual([
      { name: samOwn.label, whose: "own", default: true },
      { name: "soporte@", whose: "teams", teams: ["Soporte"], default: false },
      { name: "info@", whose: "company", default: false },
    ]);
    const channel = await listT(await turnOf(s.sam, desk, true));
    expect(channel.accounts).toEqual([
      { name: "soporte@", whose: "teams", default: false },
      { name: "info@", whose: "company", default: false },
    ]);
    const extra: string[] = [];
    for (const label of ["x1@", "x2@", "x3@", "x4@"])
      extra.push(await shared(label, { kind: "company" }, bundles.info as Json));
    try {
      const capped = await listT(await turnOf(s.sam, samDm));
      expect(capped.accounts.map((a: Json) => a.name)).toEqual([
        samOwn.label,
        "soporte@",
        "info@",
        "x1@",
        "x2@",
      ]);
      // ADR-0191: five where every plugin reads them, the rest beside them.
      expect(capped.moreAccounts.map((a: Json) => a.name)).toEqual(["x3@", "x4@"]);
      expect(JSON.stringify(capped)).not.toMatch(/"(Info|Help)"/u);
    } finally {
      await drop(extra);
    }
  });

  it("ocw_http_request to the connector's URL resolves and audits exactly like ocw_connector_call", async () => {
    const ev = await turnOf(s.sam, desk, true);
    const plain = await httpT(ev);
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    expect(JSON.parse(String(plain.body?.body)).subject).toBe(subject.soporte);
    await audited(s.samId, { accountId: helpId, audience: "units", credential: "organization" });
    const named = await httpT(await turnOf(s.sam, desk, true), "info@");
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect(JSON.parse(String(named.body?.body)).subject).toBe(subject.info);
    await audited(s.samId, { accountId: infoId, audience: "company" });
  });

  it("an approval bound to info@ re-enters and runs with info@ although Sam's own default would win", async () => {
    const saved = await ok(
      s.sam.request("POST", "/api/v1/tool-approval-policies", {
        scope: "me",
        mode: "always",
        toolPattern: `${tsafe}__whoami`,
      }),
      201,
    );
    try {
      const exec = (eventId: string, account?: string) =>
        cell("/connectors/call", {
          eventId,
          agentId: scoutId,
          connector: tsafe,
          tool: "whoami",
          arguments: { detail: "bound" },
          ...(account ? { account } : {}),
          toolCallId: "client-bound",
        });
      const r = await exec((await turnOf(s.sam, samDm)).eventId, "info@");
      expect(r.body?.error?.code, JSON.stringify(r.body)).toBe("approval_required");
      const id = r.body?.error.details.approval.id as string;
      const [row] = (
        await s.su.query(
          "select a.action_hash, a.card_message_id, t.connection_id from app.approval_requests a join app.tool_call_approvals t on t.id=a.resource_id where a.id=$1",
          [id],
        )
      ).rows;
      expect(row.connection_id).toBe(infoId);
      await ok(
        s.sam.request("POST", `/api/v1/approvals/${id}/decision`, {
          outcome: "approved",
          actionHash: row.action_hash,
        }),
      );
      const [delivery] = (
        await s.su.query(
          "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2",
          [`cell:${s.orgA}`, row.card_message_id],
        )
      ).rows;
      const ran = await exec(delivery.payload.eventId);
      expect(ran.status, JSON.stringify(ran.body)).toBe(200);
      expect(subjectOf(ran)).toBe(subject.info);
      await audited(s.samId, { accountId: infoId, audience: "company" });
    } finally {
      await ok(s.sam.request("DELETE", `/api/v1/tool-approval-policies/${saved.id}?expectedVersion=1`), 204);
    }
  });

  it("an account that needs reconnecting refuses and never falls back: shared → the organization's sentence, own → the card", async () => {
    await s.su.query("update app.connector_accounts set status='needs_reconnect' where id=$1", [helpId]);
    try {
      const ev = await turnOf(s.sam, desk, true);
      const cards = await cardsIn(desk);
      const before = await fakeStats(s);
      const r = await callT(ev);
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body?.error).toMatchObject({
        code: "needs_reconnect",
        message: "The organization's connection to Tickets needs to be reconnected by an admin.",
      });
      expect((await fakeStats(s)).mcpRequests).toBe(before.mcpRequests);
      expect(await cardsIn(desk)).toBe(cards);
      const refused = (await auditRows(s, s.orgA, ["bot.tool_call"])).at(-1);
      expect(refused?.metadata).toMatchObject({ accountId: helpId, reason: "needs_reconnect" });
    } finally {
      await s.su.query("update app.connector_accounts set status='connected' where id=$1", [helpId]);
    }

    await s.su.query("update app.connector_accounts set status='needs_reconnect' where id=$1", [samOwn.id]);
    try {
      const ev = await turnOf(s.sam, samDm);
      const cards = await cardsIn(samDm);
      const r = await callT(ev);
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body?.error.code).toBe("needs_reconnect");
      expect(await cardsIn(samDm)).toBe(cards + 1);
    } finally {
      await s.su.query("update app.connector_accounts set status='connected' where id=$1", [samOwn.id]);
    }
  });

  it("the bot's fixed account answers whoever asks, a label on it is not applicable, and it never falls back", async () => {
    const { core } = s.stack.built;
    const bot = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeBotConnection(tx, core, {
        agentId: scoutId,
        serverId: tickets.id,
        // biome-ignore lint/suspicious/noExplicitAny: the test reuses a sealed bundle the fake issued
        bundle: bundles.victor as any,
        connectedBy: s.victorId,
        connectedAs: null,
      }),
    );
    try {
      for (const [who, dm, userId] of [
        [s.alex, alexDm, s.alexId],
        [s.sam, samDm, s.samId],
      ] as const) {
        const r = await callT(await turnOf(who, dm));
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(subjectOf(r)).toBe(subject.victor);
        await audited(userId, { accountId: bot.id, audience: "bot", credential: "bot" });
      }
      const named = await callT(await turnOf(s.alex, alexDm), { account: "info@" });
      expect(named.body?.error).toMatchObject({ code: "account_not_applicable" });

      await s.su.query("update app.connector_accounts set status='needs_reconnect' where id=$1", [bot.id]);
      const before = await fakeStats(s);
      const dead = await callT(await turnOf(s.alex, alexDm));
      expect(dead.status, JSON.stringify(dead.body)).toBe(409);
      expect(dead.body?.error.code).toBe("needs_reconnect");
      expect(dead.body?.error.message).toMatch(
        /^The fixed Tickets account this bot uses needs to be reconnected\./u,
      );
      expect((await fakeStats(s)).mcpRequests).toBe(before.mcpRequests);
    } finally {
      await s.su.query("delete from app.connector_accounts where id=$1", [bot.id]);
    }
  });

  // 07.40 review LO-04: the offer and the call keep the same accounts for a bot's fixed account that needs reconnecting.
  it("a bot's fixed account that needs reconnecting is withheld at offer time and refused at call time alike", async () => {
    const { core } = s.stack.built;
    const bot = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeBotConnection(tx, core, {
        agentId: scoutId,
        serverId: tickets.id,
        // biome-ignore lint/suspicious/noExplicitAny: the test reuses a sealed bundle the fake issued
        bundle: bundles.victor as any,
        connectedBy: s.victorId,
        connectedAs: null,
      }),
    );
    try {
      await s.su.query("update app.connector_accounts set status='needs_reconnect' where id=$1", [bot.id]);
      // Alex could use info@ (the company account), but the bot's fixed account excludes every other account: the
      // tool is not offered, and the turn says why.
      const ev = await turnOf(s.alex, alexDm);
      const tool = `${tsafe}__whoami`;
      expect(ev.turn.tools).not.toContain(tool);
      expect(ev.turn.withheld ?? []).toContainEqual({ tool, reason: "needs_reconnect" });
      // A call anyway (a forged one) answers exactly as the call path does: the fixed account needs reconnecting.
      const before = await fakeStats(s);
      const dead = await callT(ev);
      expect(dead.status, JSON.stringify(dead.body)).toBe(409);
      expect(dead.body?.error.code).toBe("needs_reconnect");
      expect(dead.body?.error.message).toMatch(
        /^The fixed Tickets account this bot uses needs to be reconnected\./u,
      );
      expect((await fakeStats(s)).mcpRequests).toBe(before.mcpRequests);
      // Reconnected: offered again.
      await s.su.query("update app.connector_accounts set status='connected' where id=$1", [bot.id]);
      expect((await turnOf(s.alex, alexDm)).turn.tools).toContain(tool);
    } finally {
      await s.su.query("delete from app.connector_accounts where id=$1", [bot.id]);
    }
  });
});

describe("one typed wrapper per audience question (07.40-02, D-04, R-02, R-04)", () => {
  const asUser = <T>(organizationId: string, userId: string | null, fn: (tx: Tx) => Promise<T>) =>
    s.stack.built.core.db.withTenant(userId ? { organizationId, userId } : { organizationId }, fn);

  it("a Soporte-only reader list is covered; adding an outsider is not; no readers is not", async () => {
    expect(
      await asUser(s.orgA, s.samId, (tx) =>
        accountCovers(tx, { accountId: soporteAccountId, readerIds: [s.samId] }),
      ),
    ).toBe(true);
    expect(
      await asUser(s.orgA, s.samId, (tx) =>
        accountCovers(tx, { accountId: soporteAccountId, readerIds: [s.samId, s.alexId] }),
      ),
    ).toBe(false);
    expect(
      await asUser(s.orgA, s.samId, (tx) =>
        accountCovers(tx, { accountId: soporteAccountId, readerIds: [] }),
      ),
    ).toBe(false);
    // The company account covers both.
    expect(
      await asUser(s.orgA, s.samId, (tx) =>
        accountCovers(tx, { accountId: companyAccountId, readerIds: [s.samId, s.alexId] }),
      ),
    ).toBe(true);
    // Another organization's transaction is never covered, even for Sam alone.
    expect(
      await asUser(s.orgB, s.eveId, (tx) =>
        accountCovers(tx, { accountId: soporteAccountId, readerIds: [s.samId] }),
      ),
    ).toBe(false);
  });

  it("membership, offers and the people count answer from the one SQL rule", async () => {
    expect(
      await asUser(s.orgA, s.victorId, (tx) =>
        accountInAudience(tx, { accountId: soporteAccountId, userId: s.samId }),
      ),
    ).toBe(true);
    expect(
      await asUser(s.orgA, s.victorId, (tx) =>
        accountInAudience(tx, { accountId: soporteAccountId, userId: s.alexId }),
      ),
    ).toBe(false);
    expect(
      await asUser(s.orgB, s.eveId, (tx) =>
        accountInAudience(tx, { accountId: soporteAccountId, userId: s.samId }),
      ),
    ).toBe(false);

    const onServer = (offers: AccountOffer[]) =>
      offers
        .filter((o) => o.serverId === server.id)
        .map((o) => o.accountId)
        .sort();
    const sam = await asUser(s.orgA, s.samId, (tx) =>
      accountOffers(tx, { userId: s.samId, agentId: scoutId }),
    );
    expect(onServer(sam)).toContain(soporteAccountId);
    expect(onServer(sam)).toContain(companyAccountId);
    expect(sam.find((o) => o.accountId === soporteAccountId)).toEqual({
      serverId: server.id,
      accountId: soporteAccountId,
      custody: "org",
      audienceKind: "units",
    });
    const alex = await asUser(s.orgA, s.alexId, (tx) =>
      accountOffers(tx, { userId: s.alexId, agentId: scoutId }),
    );
    expect(onServer(alex)).toEqual([companyAccountId]);
    // An actorless delivery answers for the person; another person's lens answers nothing.
    expect(
      onServer(await asUser(s.orgA, null, (tx) => accountOffers(tx, { userId: s.samId, agentId: scoutId }))),
    ).toEqual(onServer(sam));
    expect(
      await asUser(s.orgA, s.alexId, (tx) => accountOffers(tx, { userId: s.samId, agentId: scoutId })),
    ).toEqual([]);

    const soporteMembers = (
      await s.su.query(
        `select count(distinct um.user_id)::int as n from app.unit_memberships um
           join app.org_units u on u.organization_id = um.organization_id and u.id = um.unit_id
           join app.org_members m on m.organization_id = um.organization_id and m.user_id = um.user_id
          where um.organization_id = $1 and $2 = any(u.path) and m.deactivated_at is null`,
        [s.orgA, soporte],
      )
    ).rows[0].n as number;
    expect(soporteMembers).toBeGreaterThan(0);
    expect(await asUser(s.orgA, s.victorId, (tx) => accountPeople(tx, { accountId: soporteAccountId }))).toBe(
      soporteMembers,
    );
    expect(await asUser(s.orgB, s.eveId, (tx) => accountPeople(tx, { accountId: soporteAccountId }))).toBe(0);
  });

  it("clearing needs a key, never reaches another organization, and returns the sealed secret ids it removed", async () => {
    await expect(
      asUser(s.orgA, s.victorId, (tx) =>
        clearAccounts(tx, { serverId: null, agentId: null, custodies: ["org"] }),
      ),
    ).rejects.toThrow();
    await expect(
      asUser(s.orgA, s.victorId, (tx) =>
        clearAccounts(tx, { serverId: server.id, agentId: null, custodies: [] }),
      ),
    ).rejects.toThrow();
    const sealed = async () =>
      (
        await s.su.query(
          "select secret_id from app.connector_accounts where server_id = $1 and custody = 'org' and secret_id is not null order by 1",
          [server.id],
        )
      ).rows.map((r) => String(r.secret_id));
    const before = await sealed();
    expect(before.length).toBeGreaterThanOrEqual(2);
    expect(
      await asUser(s.orgB, s.eveId, (tx) =>
        clearAccounts(tx, { serverId: server.id, agentId: null, custodies: ["member", "org", "bot"] }),
      ),
    ).toEqual([]);
    expect(await sealed()).toEqual(before);
    const cleared = await asUser(s.orgA, s.victorId, (tx) =>
      clearAccounts(tx, { serverId: server.id, agentId: null, custodies: ["org"] }),
    );
    expect(cleared.sort()).toEqual(before);
    expect(await sealed()).toEqual([]);
    expect(await orgConnectionRow(s, s.orgA, server.id)).toBeFalsy();
    // No organization account of the server is left behind, shared or the organization's own.
    expect(
      (
        await s.su.query(
          "select count(*)::int as n from app.connector_accounts where server_id = $1 and custody = 'org'",
          [server.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});
