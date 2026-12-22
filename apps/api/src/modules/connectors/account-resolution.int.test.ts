import type { Tx } from "@ocw/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import {
  assertNoGlobalFetch,
  auditRows,
  CC_SECRET,
  type ConnectorsStack,
  connectOrgOAuth,
  type Json,
  ok,
  orgConnectionRow,
  PRE_REGISTERED_CC,
  type Res,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";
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

/** The last `bot.tool_call.completed` (and its claim) of `userId`'s whoami calls. */
async function lastAudit(userId: string): Promise<{ claim: Json; done: Json }> {
  const mine = (rows: Json[]) =>
    rows.filter((r) => r.user_id === userId && r.metadata.tool === `${safe}__whoami`);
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
    // The earlier organization row goes with it (the mirror can never bring the account back).
    expect(
      (
        await s.su.query(
          "select count(*)::int as n from app.connector_org_connections where server_id = $1",
          [server.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});
