import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeMcp } from "../../../../../infra/fake-model/fake-mcp.mjs";
import type { TestClient } from "../../testing";
import {
  accountBundleOf,
  auditRows,
  authorize,
  CC_SECRET,
  type ConnectorsStack,
  callback,
  fails,
  fakeStats,
  type Json,
  join,
  ok,
  orgConnectionRow,
  PRE_REGISTERED_CC,
  type Res,
  registerCcConnector,
  registerConnector,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { accountCandidates } from "./account-store";

/**
 * 07.40-13 (D-02, D-06, R-03; CC-02, CC-06), success criterion 2 over HTTP: `POST /api/v1/connectors/:id/accounts`
 * takes an optional audience. A member gives an account only to themselves (people [self] is their own personal
 * account); the lead of Soporte to Soporte and the units below it, never to its parent, its sibling or the company, and
 * not at all under a deny on `connector.share`; an admin to the company or named people, on a key service and on a
 * client-credentials service. Every refusal (wrong audience, parent or sibling unit, deny rule, another tenant's unit,
 * person or server, a taken label, a key the service rejects) stores no secret and no account. Each created shared
 * account is audited once with its ids, audience kind, target count and method; no key or client secret appears in a
 * response, an audit row or a log line. Real PostgreSQL + Redis; the keyed fake MCP server (it accepts only TEAM_KEY)
 * and the fake OAuth server run in-process, reached only through the egress guard.
 *
 * Cast: Víctor (admin), Sam (lead of Soporte), Alex (member of Soporte), Eve (admin of another organization).
 */

const TEAM_KEY = "team-key-CANARY-4d2b9e7a1c6f3058";
const WRONG_KEY = "wrong-key-CANARY-0e5c8a3f7b1d2946";

let s: ConnectorsStack;
let keyed: Server;
let keyedPort = 0;
let keyServer: Json;
let ccServer: Json;
let oauthServer: Json;
let orgOAuthServer: Json;
let foreignServer: Json;
let ops = "";
let soporte = "";
let soporteN2 = "";
let ventas = "";
let foreignUnit = "";
const created: Array<{
  id: string;
  serverId: string;
  audience: string;
  targetCount: number;
  method: string;
}> = [];

const create = (as: TestClient, serverId: string, body: Json): Promise<Res> =>
  as.request("POST", `/api/v1/connectors/${serverId}/accounts`, body);

const units = (...unitIds: string[]) => ({ kind: "units", unitIds });
const people = (...userIds: string[]) => ({ kind: "people", userIds });
const company = { kind: "company" };

/** Secrets and accounts across both organizations: a refusal must leave both exactly as they were. */
async function stored(): Promise<{ secrets: number; accounts: number; audiences: number }> {
  const one = async (q: string) => Number((await s.su.query(q)).rows[0].n);
  return {
    secrets: await one("select count(*)::int as n from app.secrets"),
    accounts: await one("select count(*)::int as n from app.connector_accounts"),
    audiences: await one("select count(*)::int as n from app.connector_account_audiences"),
  };
}

async function refused(res: () => Promise<Res>, status: number, code: string): Promise<void> {
  const before = await stored();
  await fails(res(), status, code);
  expect(await stored()).toEqual(before);
}

const accountRow = async (id: string) =>
  (await s.su.query("select * from app.connector_accounts where id = $1", [id])).rows[0] as Json;

const targetsOf = async (id: string) =>
  (
    await s.su.query(
      "select kind, target_id from app.connector_account_audiences where account_id = $1 order by target_id",
      [id],
    )
  ).rows.map((r) => `${r.kind}:${r.target_id}`);

/** A shared account was created: organization custody, AAD form 4, its audience rows, no secret in the answer. */
async function expectShared(
  res: Res,
  p: { serverId: string; audience: string; targets: string[]; method: string; by: string },
): Promise<Json> {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const account = res.body?.account as Json;
  expect(account).toMatchObject({ isDefault: false, status: "connected" });
  expect(JSON.stringify(res.body)).not.toMatch(/CANARY/u);
  const row = await accountRow(account.id);
  expect(row).toMatchObject({
    organization_id: s.orgA,
    server_id: p.serverId,
    custody: "org",
    audience_kind: p.audience,
    method: p.method,
    aad_form: 4,
    owner_user_id: null,
    agent_id: null,
    created_by: p.by,
    status: "connected",
  });
  expect(await targetsOf(account.id)).toEqual([...p.targets].sort());
  created.push({
    id: account.id,
    serverId: p.serverId,
    audience: p.audience,
    targetCount: p.targets.length,
    method: p.method,
  });
  return row;
}

beforeAll(async () => {
  s = await startConnectorsStack();
  const handle = createFakeMcp({ token: TEAM_KEY });
  keyed = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    if (!handle(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => keyed.listen(0, "127.0.0.1", resolve));
  keyedPort = (keyed.address() as AddressInfo).port;

  keyServer = await ok(
    s.victor.request("POST", "/api/v1/mcp-servers", {
      name: "Holded",
      transport: "streamable-http",
      url: `http://fake-mcp:${keyedPort}/mcp`,
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
    }),
  );
  ccServer = await registerCcConnector(s);
  oauthServer = await registerConnector(s);
  orgOAuthServer = await registerOrgConnector(s);
  foreignServer = await ok(
    s.eve.request("POST", "/api/v1/mcp-servers", {
      name: "Evil Ledger",
      transport: "streamable-http",
      url: `http://fake-mcp:${keyedPort}/mcp`,
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
    }),
  );

  const unit = async (who: TestClient, kind: string, name: string, parentId: string | null) =>
    (await ok(who.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  ops = await unit(s.victor, "department", "Ops", null);
  soporte = await unit(s.victor, "team", "Soporte", ops);
  soporteN2 = await unit(s.victor, "team", "Soporte N2", soporte);
  ventas = await unit(s.victor, "team", "Ventas", ops);
  // Only a member whose role is Lead (or Admin) can lead a unit.
  await s.su.query("update app.org_members set role = 'lead' where organization_id = $1 and user_id = $2", [
    s.orgA,
    s.samId,
  ]);
  await ok(s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.samId, role: "lead" }));
  await ok(
    s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.alexId, role: "member" }),
  );
  foreignUnit = await unit(s.eve, "department", "Evil Support", null);
}, 240000);

beforeEach(async () => {
  // The shared-account and manage buckets are per person and minute; the cases below send more than one minute allows.
  const redis = s.stack.built.core.bus.pub;
  for (const bucket of ["account-shared", "account-manage"]) {
    const keys = await redis.keys(`ocw:rl:*${bucket}:*`);
    if (keys.length > 0) await redis.del(keys);
  }
});

afterAll(async () => {
  await s?.stop();
  if (keyed) {
    keyed.closeAllConnections();
    await new Promise<void>((resolve) => keyed.close(() => resolve()));
  }
});

describe("a member gives an account only to themselves (D-02)", () => {
  it("an owner audience creates a personal account exactly as an omitted one does", async () => {
    const { account } = await ok(
      create(s.alex, keyServer.id, { label: "Mine", secret: TEAM_KEY, audience: { kind: "owner" } }),
    );
    expect(account).toMatchObject({ label: "Mine", isDefault: true, status: "connected" });
    expect(await accountRow(account.id)).toMatchObject({
      custody: "member",
      audience_kind: "owner",
      owner_user_id: s.alexId,
      method: "secret",
      aad_form: 2,
    });
  });

  it("people naming only themselves is their own personal account", async () => {
    const { account } = await ok(
      create(s.alex, keyServer.id, { label: "Also mine", secret: TEAM_KEY, audience: people(s.alexId) }),
    );
    expect(account.isDefault).toBe(false);
    expect(await accountRow(account.id)).toMatchObject({
      custody: "member",
      audience_kind: "owner",
      owner_user_id: s.alexId,
    });
    expect(await targetsOf(account.id)).toEqual([]);
  });

  it("units, the company and people with someone else are refused before any secret is stored", async () => {
    for (const audience of [units(soporte), company, people(s.alexId, s.samId), people(s.samId)]) {
      await refused(
        () => create(s.alex, keyServer.id, { label: "Team", secret: TEAM_KEY, audience }),
        403,
        "audience_not_allowed",
      );
    }
    await refused(
      () =>
        create(s.alex, ccServer.id, {
          label: "Team",
          audience: company,
          clientCredentials: { clientId: PRE_REGISTERED_CC, clientSecret: CC_SECRET },
        }),
      403,
      "audience_not_allowed",
    );
  });
});

describe("a lead gives an account to the units they lead and below (D-02)", () => {
  it("Soporte and the unit under it get shared accounts", async () => {
    await expectShared(
      await create(s.sam, keyServer.id, { label: "soporte@", secret: TEAM_KEY, audience: units(soporte) }),
      {
        serverId: keyServer.id,
        audience: "units",
        targets: [`unit:${soporte}`],
        method: "secret",
        by: s.samId,
      },
    );
    const row = await expectShared(
      await create(s.sam, keyServer.id, { label: "n2@", secret: TEAM_KEY, audience: units(soporteN2) }),
      {
        serverId: keyServer.id,
        audience: "units",
        targets: [`unit:${soporteN2}`],
        method: "secret",
        by: s.samId,
      },
    );
    // Sealed for this account alone (form 4) and holding the key the lead typed.
    expect(await accountBundleOf(s, row)).toMatchObject({ kind: "secret", value: TEAM_KEY });
  });

  it("the parent, a sibling and the company are refused", async () => {
    for (const audience of [units(ops), units(ventas), units(soporte, ventas), company]) {
      await refused(
        () => create(s.sam, keyServer.id, { label: "Elsewhere", secret: TEAM_KEY, audience }),
        403,
        "audience_not_allowed",
      );
    }
  });

  it("a deny rule on connector.share wins", async () => {
    const rule = await s.su.query(
      `insert into app.permission_rules (organization_id, subject_kind, subject_id, permission, effect)
       values ($1, 'user', $2, 'connector.share', 'deny') returning id`,
      [s.orgA, s.samId],
    );
    try {
      await refused(
        () => create(s.sam, keyServer.id, { label: "Denied", secret: TEAM_KEY, audience: units(soporte) }),
        403,
        "audience_not_allowed",
      );
    } finally {
      await s.su.query("delete from app.permission_rules where id = $1", [rule.rows[0].id]);
    }
  });
});

describe("an admin gives an account to the company or named people (D-02)", () => {
  it("on a key service", async () => {
    const row = await expectShared(
      await create(s.victor, keyServer.id, { label: "info@", secret: TEAM_KEY, audience: company }),
      { serverId: keyServer.id, audience: "company", targets: [], method: "secret", by: s.victorId },
    );
    expect(await accountBundleOf(s, row)).toMatchObject({ kind: "secret", value: TEAM_KEY });
    await expectShared(
      await create(s.victor, keyServer.id, {
        label: "Ada and Sam",
        secret: TEAM_KEY,
        audience: people(s.alexId, s.samId),
      }),
      {
        serverId: keyServer.id,
        audience: "people",
        targets: [`user:${s.alexId}`, `user:${s.samId}`],
        method: "secret",
        by: s.victorId,
      },
    );
  });

  it("on a client-credentials service, granted against the provider first", async () => {
    const clientCredentials = { clientId: PRE_REGISTERED_CC, clientSecret: CC_SECRET };
    const row = await expectShared(
      await create(s.victor, ccServer.id, { label: "ops@", audience: company, clientCredentials }),
      {
        serverId: ccServer.id,
        audience: "company",
        targets: [],
        method: "client_credentials",
        by: s.victorId,
      },
    );
    expect(await accountBundleOf(s, row)).toMatchObject({
      kind: "client_credentials",
      clientId: PRE_REGISTERED_CC,
      clientSecret: CC_SECRET,
    });
    expect(row.client_id).toBe(PRE_REGISTERED_CC);
    await expectShared(
      await create(s.victor, ccServer.id, {
        label: "pair@",
        audience: people(s.alexId, s.samId),
        clientCredentials,
      }),
      {
        serverId: ccServer.id,
        audience: "people",
        targets: [`user:${s.alexId}`, `user:${s.samId}`],
        method: "client_credentials",
        by: s.victorId,
      },
    );
    // The organization's primary connection is a different account and stays untouched.
    expect(
      (
        await s.su.query(
          "select count(*)::int as n from app.connector_accounts where server_id = $1 and aad_form = 3",
          [ccServer.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});

describe("refusals store nothing (T-07.40-13-01..03)", () => {
  it("another tenant's unit, person or server is not found", async () => {
    for (const audience of [units(foreignUnit), people(s.eveId), units(soporte, foreignUnit)]) {
      await refused(
        () => create(s.victor, keyServer.id, { label: "Foreign", secret: TEAM_KEY, audience }),
        404,
        "target_not_found",
      );
    }
    await refused(
      () => create(s.victor, foreignServer.id, { label: "Foreign", secret: TEAM_KEY, audience: company }),
      404,
      "connector_not_found",
    );
    await refused(
      () => create(s.eve, keyServer.id, { label: "Foreign", secret: TEAM_KEY, audience: company }),
      404,
      "connector_not_found",
    );
  });

  it("a label already used by a shared account of the server is taken", async () => {
    for (const label of ["soporte@", "SOPORTE@", "info@"]) {
      await refused(
        () => create(s.victor, keyServer.id, { label, secret: TEAM_KEY, audience: people(s.samId) }),
        409,
        "account_label_taken",
      );
    }
  });

  it("a key the service rejects stores nothing", async () => {
    await refused(
      () => create(s.victor, keyServer.id, { label: "Wrong", secret: WRONG_KEY, audience: company }),
      409,
      "key_rejected",
    );
  });

  it("a sign-in service refuses a key or client credentials for a shared audience", async () => {
    await refused(
      () => create(s.victor, oauthServer.id, { label: "Shared", secret: TEAM_KEY, audience: company }),
      409,
      "wrong_auth_mode",
    );
    await refused(
      () =>
        create(s.victor, oauthServer.id, {
          label: "Shared",
          audience: company,
          clientCredentials: { clientId: PRE_REGISTERED_CC, clientSecret: CC_SECRET },
        }),
      409,
      "wrong_auth_mode",
    );
  });

  it("shared creates are limited per person and minute, personal ones are not", async () => {
    for (let i = 0; i < 10; i++) {
      await fails(
        create(s.alex, keyServer.id, { label: "Team", secret: TEAM_KEY, audience: company }),
        403,
        "audience_not_allowed",
      );
    }
    await fails(create(s.alex, keyServer.id, { label: "Team", secret: TEAM_KEY, audience: company }), 429);
    // The personal path keeps today's behavior: no limit (a taken label answers as before).
    for (let i = 0; i < 12; i++) {
      await fails(
        create(s.alex, keyServer.id, { label: "Mine", secret: TEAM_KEY }),
        409,
        "account_label_taken",
      );
    }
  });
});

describe("shared accounts by provider sign-in (07.40-15, D-02, D-06)", () => {
  const CONN_WEB = "http://localhost:3999/settings/connections";
  const MCP_WEB = "http://localhost:3999/settings/mcp-servers";
  const flowKeys = async () => (await s.stack.built.core.bus.pub.keys("ocw:conn:oauth:*")).sort();

  /** POST accounts with a shared audience answers an authorize URL only; the browser then signs in at the provider. */
  async function startShared(as: TestClient, serverId: string, body: Json): Promise<string> {
    const started = await ok(create(as, serverId, body));
    expect(Object.keys(started)).toEqual(["authorizeUrl"]);
    return authorize(s, started.authorizeUrl);
  }

  const sharedRow = async (serverId: string, label: string) =>
    (
      await s.su.query(
        "select * from app.connector_accounts where server_id = $1 and custody = 'org' and label = $2",
        [serverId, label],
      )
    ).rows[0] as Json | undefined;

  /** A signed-in shared account: organization custody, AAD form 4, method oauth, its audience rows, audited once. */
  async function expectSignedIn(
    serverId: string,
    label: string,
    p: { audience: string; targets: string[]; by: string },
  ): Promise<Json> {
    const row = await sharedRow(serverId, label);
    expect(row).toMatchObject({
      organization_id: s.orgA,
      custody: "org",
      audience_kind: p.audience,
      method: "oauth",
      aad_form: 4,
      owner_user_id: null,
      agent_id: null,
      created_by: p.by,
      status: "connected",
    });
    if (!row) throw new Error("no shared account");
    expect(await targetsOf(row.id)).toEqual([...p.targets].sort());
    expect(await accountBundleOf(s, row)).toMatchObject({ kind: "oauth" });
    const audited = (await auditRows(s, s.orgA, ["connector.account_created"])).filter(
      (r) => r.resource_id === row.id,
    );
    expect(audited).toHaveLength(1);
    created.push({
      id: row.id,
      serverId,
      audience: p.audience,
      targetCount: p.targets.length,
      method: "oauth",
    });
    return row;
  }

  it("an admin signs in a company mailbox on a per-member sign-in service", async () => {
    const location = await startShared(s.victor, oauthServer.id, { label: "info@", audience: company });
    const done = await callback(s, location, s.victor);
    expect(done.status).toBe(302);
    expect(done.location.startsWith(`${CONN_WEB}?connected=${oauthServer.id}`), done.location).toBe(true);
    await expectSignedIn(oauthServer.id, "info@", { audience: "company", targets: [], by: s.victorId });
    // A shared account is not the admin's personal account.
    const personal = await s.su.query(
      "select count(*)::int as n from app.connector_accounts where server_id = $1 and custody = 'member'",
      [oauthServer.id],
    );
    expect(personal.rows[0].n).toBe(0);
  });

  it("the lead of Soporte signs in an account for Soporte", async () => {
    const location = await startShared(s.sam, oauthServer.id, {
      label: "soporte@",
      audience: units(soporte),
    });
    const done = await callback(s, location, s.sam);
    expect(done.location.startsWith(`${CONN_WEB}?connected=${oauthServer.id}`), done.location).toBe(true);
    await expectSignedIn(oauthServer.id, "soporte@", {
      audience: "units",
      targets: [`unit:${soporte}`],
      by: s.samId,
    });
  });

  it("an admin signs in an account for named people on an organization sign-in service; the primary stays unconnected", async () => {
    const location = await startShared(s.victor, orgOAuthServer.id, {
      label: "pair@",
      audience: people(s.alexId, s.samId),
    });
    const done = await callback(s, location, s.victor);
    expect(done.location.startsWith(`${CONN_WEB}?connected=${orgOAuthServer.id}`), done.location).toBe(true);
    await expectSignedIn(orgOAuthServer.id, "pair@", {
      audience: "people",
      targets: [`user:${s.alexId}`, `user:${s.samId}`],
      by: s.victorId,
    });
    expect(await orgConnectionRow(s, s.orgA, orgOAuthServer.id)).toBeUndefined();
  });

  it("a lead removed from Soporte before the provider returns gets nothing stored (T-07.40-15-01)", async () => {
    const location = await startShared(s.sam, oauthServer.id, { label: "lost@", audience: units(soporte) });
    await ok(s.victor.request("DELETE", `/api/v1/units/${soporte}/members/${s.samId}`));
    try {
      const before = await stored();
      const done = await callback(s, location, s.sam);
      expect(done.location).toBe(`${CONN_WEB}?error=session_mismatch&connector=${oauthServer.id}`);
      expect(await stored()).toEqual(before);
      expect(await sharedRow(oauthServer.id, "lost@")).toBeUndefined();
      const failed = (await auditRows(s, s.orgA, ["connector.connect_failed"])).filter(
        (r) => r.resource_id === oauthServer.id && r.metadata.code === "session_mismatch",
      );
      expect(failed.length).toBeGreaterThan(0);
      // The primary connection's diagnosis belongs to another account: a shared sign-in never writes it.
      const server = await s.su.query("select auth_failure from app.mcp_servers where id = $1", [
        oauthServer.id,
      ]);
      expect(server.rows[0].auth_failure).toBeNull();
    } finally {
      await ok(
        s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.samId, role: "lead" }),
      );
    }
  });

  it("a member with a shared audience is refused at the start and no flow is written", async () => {
    const keys = await flowKeys();
    for (const audience of [company, units(soporte), people(s.samId)]) {
      await refused(
        () => create(s.alex, oauthServer.id, { label: "Team", audience }),
        403,
        "audience_not_allowed",
      );
    }
    expect(await flowKeys()).toEqual(keys);
  });

  it("a label already used by a shared account of the server is refused before the sign-in starts", async () => {
    const keys = await flowKeys();
    await refused(
      () => create(s.victor, oauthServer.id, { label: "INFO@", audience: people(s.samId) }),
      409,
      "account_label_taken",
    );
    expect(await flowKeys()).toEqual(keys);
  });

  it("a replayed or expired state stores nothing (T-07.40-15-02)", async () => {
    const location = await startShared(s.victor, oauthServer.id, { label: "replay@", audience: company });
    expect((await callback(s, location, s.victor)).location.startsWith(`${CONN_WEB}?connected=`)).toBe(true);
    await expectSignedIn(oauthServer.id, "replay@", { audience: "company", targets: [], by: s.victorId });
    const before = await stored();
    expect((await callback(s, location, s.victor)).location).toBe(`${CONN_WEB}?error=flow_expired`);
    expect(await stored()).toEqual(before);

    const expiring = await ok(create(s.victor, oauthServer.id, { label: "expired@", audience: company }));
    const state = new URL(expiring.authorizeUrl).searchParams.get("state") ?? "";
    const returned = await authorize(s, expiring.authorizeUrl);
    await s.stack.built.core.bus.pub.del(`ocw:conn:oauth:${state}`);
    expect((await callback(s, returned, s.victor)).location).toBe(`${CONN_WEB}?error=flow_expired`);
    expect(await stored()).toEqual(before);
    expect(await sharedRow(oauthServer.id, "expired@")).toBeUndefined();
  });

  it("the flow record carries the label, audience and creator; one written before 07.40-15 still connects the organization (T-07.40-15-04)", async () => {
    const shared = await ok(create(s.victor, oauthServer.id, { label: "record@", audience: units(soporte) }));
    const sharedState = new URL(shared.authorizeUrl).searchParams.get("state") ?? "";
    const redis = s.stack.built.core.bus.pub;
    const sharedRecord = JSON.parse((await redis.get(`ocw:conn:oauth:${sharedState}`)) ?? "{}") as Json;
    expect(sharedRecord).toMatchObject({
      principal: "organization",
      userId: s.victorId,
      shared: { label: "record@", audience: units(soporte), createdBy: s.victorId },
    });
    await redis.del(`ocw:conn:oauth:${sharedState}`);

    const start = await ok(
      s.victor.request("POST", `/api/v1/connectors/${orgOAuthServer.id}/org-connection/connect`),
    );
    const state = new URL(start.authorizeUrl).searchParams.get("state") ?? "";
    const record = JSON.parse((await redis.get(`ocw:conn:oauth:${state}`)) ?? "{}") as Json;
    expect(record.principal).toBe("organization");
    expect(record).not.toHaveProperty("shared");
    // Exactly the shape the previous code wrote.
    await redis.set(`ocw:conn:oauth:${state}`, JSON.stringify(record), {
      expiration: { type: "EX", value: 600 },
    });
    const done = await callback(s, await authorize(s, start.authorizeUrl), s.victor);
    expect(done.location.startsWith(`${MCP_WEB}?connected=${orgOAuthServer.id}`), done.location).toBe(true);
    expect(await orgConnectionRow(s, s.orgA, orgOAuthServer.id)).toMatchObject({
      custody: "org",
      audience_kind: "company",
      method: "oauth",
      aad_form: 3,
    });
    // The account signed in for named people is untouched by the primary connection.
    expect(await sharedRow(orgOAuthServer.id, "pair@")).toMatchObject({
      aad_form: 4,
      audience_kind: "people",
    });
  });
});

describe("audit (CC-06)", () => {
  it("one connector.account_created per shared account, ids and counts only, no secret anywhere", async () => {
    const rows = (await auditRows(s, s.orgA, ["connector.account_created"])).filter((r) =>
      [keyServer.id, ccServer.id, oauthServer.id, orgOAuthServer.id].includes(r.metadata.serverId),
    );
    expect(rows).toHaveLength(created.length);
    for (const c of created) {
      const row = rows.filter((r) => r.resource_id === c.id);
      expect(row).toHaveLength(1);
      expect(row[0]?.metadata).toEqual({
        serverId: c.serverId,
        accountId: c.id,
        audience: c.audience,
        targetCount: c.targetCount,
        method: c.method,
      });
    }
    const audit = (await s.su.query("select metadata from app.audit_events")).rows;
    for (const text of [JSON.stringify(audit), s.logs.join("\n")]) {
      expect(text).not.toContain(TEAM_KEY);
      expect(text).not.toContain(WRONG_KEY);
      expect(text).not.toContain(CC_SECRET);
    }
  });
});

/**
 * 07.40-16 (D-02, D-06, R-03, R-04, R-07; CC-02, CC-06): the manage surface 07.41 builds on. Re-targeting (company ↔
 * units ↔ people only, old and new audience both decided), revoking one unit or person (never the last one),
 * disconnecting any account (a shared one itself, the others through today's disconnects and their audits) and "who
 * can use X" (members see what they may use plus their own, kind only; admins and leads of the account's units see
 * names and counts; nobody sees another person's personal account). Every successful write is audited once; a refused
 * one changes nothing; another tenant's ids and another person's personal account answer 404 on every route.
 *
 * Added cast: Ada (member of no unit), Gus (a member deactivated later), Finanzas (a team bot).
 */
describe("manage shared accounts and who can use them (07.40-16)", () => {
  let ada: TestClient;
  let adaId = "";
  let desk: Json;
  let finanzasId = "";
  let deskBotAccount = "";

  const put = (as: TestClient, accountId: string, audience: Json): Promise<Res> =>
    as.request("PUT", `/api/v1/connector-accounts/${accountId}/audience`, audience);
  const revoke = (as: TestClient, accountId: string, kind: string, targetId: string): Promise<Res> =>
    as.request("DELETE", `/api/v1/connector-accounts/${accountId}/audience/${kind}/${targetId}`);
  const remove = (as: TestClient, accountId: string): Promise<Res> =>
    as.request("DELETE", `/api/v1/connector-accounts/${accountId}`);
  const who = (as: TestClient, serverId: string): Promise<Res> =>
    as.request("GET", `/api/v1/connectors/${serverId}/who`);

  const keyService = (as: TestClient, name: string): Promise<Json> =>
    ok(
      as.request("POST", "/api/v1/mcp-servers", {
        name,
        transport: "streamable-http",
        url: `http://fake-mcp:${keyedPort}/mcp`,
        authMode: "per_member_secret",
        memberHeaderName: "Authorization",
        memberHeaderPrefix: "Bearer ",
      }),
    );

  const shared = async (as: TestClient, serverId: string, label: string, audience: Json): Promise<string> =>
    (await ok(create(as, serverId, { label, secret: TEAM_KEY, audience }))).account.id as string;

  const personal = async (as: TestClient, serverId: string, label: string): Promise<string> =>
    (await ok(create(as, serverId, { label, secret: TEAM_KEY }))).account.id as string;

  const botAccountOf = async (agentId: string, serverId: string): Promise<string> =>
    (
      await s.su.query(
        "select id from app.connector_accounts where custody = 'bot' and agent_id = $1 and server_id = $2",
        [agentId, serverId],
      )
    ).rows[0].id as string;

  /** The labels `userId`'s next call on the server may resolve (the one candidates rule every connector path reads). */
  const usable = async (userId: string, serverId: string): Promise<string[]> => {
    const { core } = s.stack.built;
    const candidates = await core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
      accountCandidates(tx, { serverId, userId, agentId: null }),
    );
    return candidates.map((c) => c.label).sort();
  };

  const MANAGE_ACTIONS = [
    "connector.account_audience_changed",
    "connector.account_access_revoked",
    "connector.account_disconnected",
    "connector.disconnected",
    "connector.org_disconnected",
    "connector.bot_account_disconnected",
  ];
  const auditOf = async (action: string, accountId: string) =>
    (await auditRows(s, s.orgA, [action])).filter((r) => r.resource_id === accountId);

  /** Accounts with their audience kind, every target, every secret and every manage audit row, in both tenants. */
  async function snapshot(): Promise<Json> {
    const rows = async (q: string, p: unknown[] = []) => (await s.su.query(q, p)).rows;
    return {
      accounts: await rows(
        "select id, audience_kind, status, secret_id from app.connector_accounts order by id",
      ),
      targets: await rows(
        "select account_id, kind, target_id from app.connector_account_audiences order by account_id, kind, target_id",
      ),
      secrets: await rows("select id from app.secrets order by id"),
      audits: await rows("select count(*)::int as n from app.audit_events where action = any($1)", [
        MANAGE_ACTIONS,
      ]),
    };
  }

  /** A refused write: its status and code, and nothing changed anywhere. */
  async function unchanged(res: () => Promise<Res>, status: number, code: string): Promise<void> {
    const before = await snapshot();
    await fails(res(), status, code);
    expect(await snapshot()).toEqual(before);
  }

  beforeAll(async () => {
    [ada, adaId] = await join(s, "ada@example.test", "Ada Lovelace");
    desk = await keyService(s.victor, "Zendesk");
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
    await ok(
      s.victor.request("PUT", `/api/v1/agents/${finanzasId}/connectors/${desk.id}/secret`, {
        value: TEAM_KEY,
      }),
    );
    deskBotAccount = await botAccountOf(finanzasId, desk.id);
  }, 120000);

  describe("change an account's audience (R-03)", () => {
    it("an admin moves info@ from the company to Soporte: Ada's next call no longer resolves it; audited once", async () => {
      const info = await shared(s.victor, desk.id, "info@", company);
      expect(await usable(adaId, desk.id)).toContain("info@");

      const res = await ok(put(s.victor, info, units(soporte)));
      expect(res.account).toMatchObject({
        id: info,
        label: "info@",
        audience: { kind: "units", units: [{ id: soporte, name: "Soporte" }] },
        own: true,
        canManage: true,
        people: 2,
      });
      expect(await usable(adaId, desk.id)).not.toContain("info@");
      expect(await usable(s.alexId, desk.id)).toContain("info@");
      expect((await accountRow(info)).audience_kind).toBe("units");
      expect(await targetsOf(info)).toEqual([`unit:${soporte}`]);

      const audited = await auditOf("connector.account_audience_changed", info);
      expect(audited).toHaveLength(1);
      expect(audited[0]?.user_id).toBe(s.victorId);
      // Víctor, Sam, Alex and Ada before; Sam and Alex (Soporte) after.
      expect(audited[0]?.metadata).toEqual({
        serverId: desk.id,
        accountId: info,
        from: "company",
        to: "units",
        targetCount: 1,
        peopleBefore: 4,
        peopleAfter: 2,
      });
    });

    it("an admin re-targets between units, named people and the company; each change replaces the targets", async () => {
      const moving = await shared(s.victor, desk.id, "moving@", units(soporte));
      await ok(put(s.victor, moving, units(ventas, soporteN2)));
      expect(await targetsOf(moving)).toEqual([`unit:${soporteN2}`, `unit:${ventas}`].sort());
      await ok(put(s.victor, moving, people(adaId)));
      expect(await targetsOf(moving)).toEqual([`user:${adaId}`]);
      expect(await usable(adaId, desk.id)).toContain("moving@");
      expect(await usable(s.alexId, desk.id)).not.toContain("moving@");
      await ok(put(s.victor, moving, company));
      expect(await targetsOf(moving)).toEqual([]);
      expect((await accountRow(moving)).audience_kind).toBe("company");
      expect(await auditOf("connector.account_audience_changed", moving)).toHaveLength(3);

      // The same audience again is answered as it is and changes (and audits) nothing.
      const before = await snapshot();
      const same = await ok(put(s.victor, moving, company));
      expect(same.account.audience).toEqual({ kind: "company" });
      expect(await snapshot()).toEqual(before);
    });

    it("the lead of Soporte moves a Soporte account to the unit below, never to the company, a sibling or the parent", async () => {
      const acct = await shared(s.sam, desk.id, "lead-move@", units(soporte));
      for (const audience of [
        company,
        units(ventas),
        units(ops),
        units(soporteN2, ventas),
        people(s.alexId),
      ]) {
        await unchanged(() => put(s.sam, acct, audience), 403, "audience_not_allowed");
      }
      const moved = await ok(put(s.sam, acct, units(soporteN2)));
      expect(moved.account.audience).toEqual({
        kind: "units",
        units: [{ id: soporteN2, name: "Soporte N2" }],
      });
      expect(await targetsOf(acct)).toEqual([`unit:${soporteN2}`]);
      expect(await auditOf("connector.account_audience_changed", acct)).toHaveLength(1);
    });

    it("a lead cannot move an account out of an audience they could not have given; a member changes nothing", async () => {
      const all = await shared(s.victor, desk.id, "all@", company);
      await unchanged(() => put(s.sam, all, units(soporte)), 403, "audience_not_allowed");
      await unchanged(() => put(s.alex, all, people(s.alexId)), 403, "audience_not_allowed");
      await unchanged(() => put(s.alex, all, units(soporte)), 403, "audience_not_allowed");
    });

    it("a target of another tenant is not found and changes nothing", async () => {
      const acct = await shared(s.victor, desk.id, "tenant-check@", company);
      await unchanged(() => put(s.victor, acct, units(foreignUnit)), 404, "target_not_found");
      await unchanged(() => put(s.victor, acct, people(s.eveId)), 404, "target_not_found");
    });

    it("a personal or a bot account keeps its audience; so does the organization's primary account", async () => {
      const mine = await personal(s.alex, desk.id, "alex-own");
      await unchanged(() => put(s.alex, mine, company), 409, "audience_fixed");
      await unchanged(() => put(s.alex, mine, people(s.alexId, adaId)), 409, "audience_fixed");
      await unchanged(() => put(s.victor, deskBotAccount, company), 409, "audience_fixed");
      const primary = await orgConnectionRow(s, s.orgA, orgOAuthServer.id);
      expect(primary).toBeDefined();
      await unchanged(() => put(s.victor, primary?.id, units(soporte)), 409, "audience_fixed");
    });
  });

  describe("revoke one unit or person", () => {
    it("revoking Ventas leaves Soporte; the last target cannot be revoked; audited once", async () => {
      const two = await shared(s.victor, desk.id, "two-teams@", units(soporte, ventas));
      // The lead of Soporte could not have given Ventas: the account is not theirs to narrow.
      await unchanged(() => revoke(s.sam, two, "unit", ventas), 403, "audience_not_allowed");

      const res = await ok(revoke(s.victor, two, "unit", ventas));
      expect(res.account.audience).toEqual({ kind: "units", units: [{ id: soporte, name: "Soporte" }] });
      expect(await targetsOf(two)).toEqual([`unit:${soporte}`]);
      const audited = await auditOf("connector.account_access_revoked", two);
      expect(audited).toHaveLength(1);
      expect(audited[0]?.metadata).toEqual({
        serverId: desk.id,
        accountId: two,
        kind: "unit",
        targetId: ventas,
        peopleBefore: 2,
        peopleAfter: 2,
      });

      // T-07.40-16-05: an empty audience is never left behind.
      await unchanged(() => revoke(s.victor, two, "unit", soporte), 409, "audience_empty");
      await unchanged(() => revoke(s.victor, two, "unit", ventas), 404, "target_not_found");
      await unchanged(() => revoke(s.victor, two, "user", s.alexId), 404, "target_not_found");
    });

    it("revoking a person stops their next call", async () => {
      const pair = await shared(s.victor, desk.id, "pair@", people(s.alexId, adaId));
      expect(await usable(adaId, desk.id)).toContain("pair@");
      await ok(revoke(s.victor, pair, "user", adaId));
      expect(await usable(adaId, desk.id)).not.toContain("pair@");
      expect(await usable(s.alexId, desk.id)).toContain("pair@");
      expect(await auditOf("connector.account_access_revoked", pair)).toHaveLength(1);
    });

    it("a company account has no target to revoke; personal and bot accounts keep their audience", async () => {
      const all = await shared(s.victor, desk.id, "nobody-to-revoke@", company);
      await unchanged(() => revoke(s.victor, all, "unit", soporte), 404, "target_not_found");
      await unchanged(() => revoke(s.victor, deskBotAccount, "unit", soporte), 409, "audience_fixed");
      const mine = (
        await s.su.query(
          "select id from app.connector_accounts where custody = 'member' and owner_user_id = $1 and server_id = $2 and label = 'alex-own'",
          [s.alexId, desk.id],
        )
      ).rows[0].id as string;
      await unchanged(() => revoke(s.alex, mine, "user", s.alexId), 409, "audience_fixed");
    });
  });

  describe("disconnect", () => {
    it("a shared key account: its row, targets and secret go; audited once; a member who uses it cannot", async () => {
      const acct = await shared(s.sam, desk.id, "gone@", units(soporte));
      const row = await accountRow(acct);
      await unchanged(() => remove(s.alex, acct), 403, "audience_not_allowed");
      await unchanged(() => remove(ada, acct), 404, "account_not_found");

      expect(await ok(remove(s.sam, acct))).toEqual({ defaultAccountId: null });
      expect(await accountRow(acct)).toBeUndefined();
      expect(await targetsOf(acct)).toEqual([]);
      const secret = await s.su.query("select count(*)::int as n from app.secrets where id = $1", [
        row.secret_id,
      ]);
      expect(secret.rows[0].n).toBe(0);
      expect(await usable(s.alexId, desk.id)).not.toContain("gone@");
      const audited = await auditOf("connector.account_disconnected", acct);
      expect(audited).toHaveLength(1);
      expect(audited[0]?.metadata).toEqual({
        serverId: desk.id,
        accountId: acct,
        audience: "units",
        method: "secret",
      });
    });

    it("a shared sign-in account is revoked at the provider once it is deleted", async () => {
      const started = await ok(create(s.victor, oauthServer.id, { label: "bye@", audience: company }));
      const done = await callback(s, await authorize(s, started.authorizeUrl), s.victor);
      expect(done.location, done.location).toContain(`connected=${oauthServer.id}`);
      const row = (
        await s.su.query(
          "select * from app.connector_accounts where server_id = $1 and custody = 'org' and label = 'bye@'",
          [oauthServer.id],
        )
      ).rows[0] as Json;
      const before = (await fakeStats(s)).revocations;
      await ok(remove(s.victor, row.id));
      expect((await fakeStats(s)).revocations).toBe(before + 1);
      expect(await accountRow(row.id)).toBeUndefined();
      const audited = await auditOf("connector.account_disconnected", row.id);
      expect(audited).toHaveLength(1);
      expect(audited[0]?.metadata).toMatchObject({ audience: "company", method: "oauth" });
    });

    it("the organization's primary account goes through the organization disconnect", async () => {
      const primary = await orgConnectionRow(s, s.orgA, orgOAuthServer.id);
      if (!primary) throw new Error("no primary organization account");
      await unchanged(() => remove(s.alex, primary.id), 403, "audience_not_allowed");
      await ok(remove(s.victor, primary.id));
      expect(await orgConnectionRow(s, s.orgA, orgOAuthServer.id)).toBeUndefined();
      expect(await auditOf("connector.org_disconnected", primary.id)).toHaveLength(1);
      expect(await auditOf("connector.account_disconnected", primary.id)).toHaveLength(0);
    });

    it("a personal account only by its owner, with today's audit", async () => {
      const mine = await personal(s.alex, desk.id, "temp-own");
      await unchanged(() => remove(s.victor, mine), 404, "account_not_found");
      await unchanged(() => remove(s.sam, mine), 404, "account_not_found");
      await ok(remove(s.alex, mine));
      expect(await accountRow(mine)).toBeUndefined();
      expect(await auditOf("connector.disconnected", mine)).toHaveLength(1);
    });

    it("a bot's account under D-30, with today's audit", async () => {
      await unchanged(() => remove(s.alex, deskBotAccount), 403, "bot_account_not_allowed");
      await ok(remove(s.victor, deskBotAccount));
      expect(await accountRow(deskBotAccount)).toBeUndefined();
      const audited = await auditOf("connector.bot_account_disconnected", deskBotAccount);
      expect(audited).toHaveLength(1);
      expect(audited[0]?.metadata).toEqual({ agentId: finanzasId, serverId: desk.id });
    });
  });

  describe("who can use X (R-04, R-07)", () => {
    let help: Json;
    let gusId = "";
    let temp = "";
    const ids: Record<string, string> = {};

    const entries = (body: Json): Record<string, Json> =>
      Object.fromEntries((body.accounts as Json[]).map((a) => [a.label as string, a]));

    beforeAll(async () => {
      help = await keyService(s.victor, "Freshdesk");
      temp = (
        await ok(s.victor.request("POST", "/api/v1/units", { kind: "team", name: "Temp", parentId: ops }))
      ).id as string;
      gusId = (await join(s, "gus@example.test", "Gus Grey"))[1];
      ids.info = await shared(s.victor, help.id, "info@", company);
      ids.soporte = await shared(s.sam, help.id, "soporte@", units(soporte));
      ids.ventas = await shared(s.victor, help.id, "ventas@", units(ventas));
      ids.pair = await shared(s.victor, help.id, "pair@", people(adaId, s.samId));
      ids.old = await shared(s.victor, help.id, "old@", units(temp, ventas));
      ids.goneMember = await shared(s.victor, help.id, "gone-member@", people(gusId, adaId));
      ids.alexOwn = await personal(s.alex, help.id, "alex-own");
      ids.samOwn = await personal(s.sam, help.id, "sam-own");
      await ok(
        s.victor.request("PUT", `/api/v1/agents/${finanzasId}/connectors/${help.id}/secret`, {
          value: TEAM_KEY,
        }),
      );
      ids.bot = await botAccountOf(finanzasId, help.id);
      // A deleted unit and a deactivated member keep their target rows, named "Former team" / "Former member".
      await ok(s.victor.request("DELETE", `/api/v1/units/${temp}`));
      await s.su.query(
        "update app.org_members set deactivated_at = now() where organization_id = $1 and user_id = $2",
        [s.orgA, gusId],
      );
    }, 120000);

    it("a member sees the accounts they can use, kind only, and their own", async () => {
      const body = await ok(who(s.alex, help.id));
      expect(body).toMatchObject({ serverId: help.id, personalAccounts: null, cellManaged: false });
      const seen = entries(body);
      expect(Object.keys(seen).sort()).toEqual(["alex-own", "info@", "soporte@"]);
      expect(seen["alex-own"]).toEqual({
        id: ids.alexOwn,
        label: "alex-own",
        audience: { kind: "owner" },
        status: "connected",
        own: true,
        canManage: true,
        people: 1,
      });
      expect(seen["info@"]).toMatchObject({
        audience: { kind: "company" },
        own: false,
        canManage: false,
        people: null,
      });
      expect(seen["soporte@"]).toMatchObject({
        audience: { kind: "units" },
        own: false,
        canManage: false,
        people: null,
      });
      expect(seen["soporte@"]?.audience).not.toHaveProperty("units");

      const forAda = entries(await ok(who(ada, help.id)));
      expect(Object.keys(forAda).sort()).toEqual(["gone-member@", "info@", "pair@"]);
      expect(forAda["pair@"]?.audience).toEqual({ kind: "people" });
    });

    it("an admin sees every shared and bot account with names and counts, and how many personal accounts exist", async () => {
      const body = await ok(who(s.victor, help.id));
      expect(body).toMatchObject({ serverId: help.id, personalAccounts: 2, cellManaged: false });
      const text = JSON.stringify(body);
      for (const hidden of ["alex-own", "sam-own", ids.alexOwn, ids.samOwn, "secret", "issuer", "scopes"]) {
        expect(text).not.toContain(hidden);
      }
      const seen = Object.fromEntries((body.accounts as Json[]).map((a) => [a.id as string, a]));
      expect(Object.keys(seen).sort()).toEqual(
        [ids.info, ids.soporte, ids.ventas, ids.pair, ids.old, ids.goneMember, ids.bot].sort(),
      );
      expect(seen[ids.info as string]).toMatchObject({
        audience: { kind: "company" },
        own: true,
        canManage: true,
        people: 4,
      });
      expect(seen[ids.soporte as string]).toMatchObject({
        audience: { kind: "units", units: [{ id: soporte, name: "Soporte" }] },
        own: false,
        canManage: true,
        people: 2,
      });
      expect(seen[ids.ventas as string]).toMatchObject({ canManage: true, people: 0 });
      const byId = (xs: Json[]) => [...xs].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      expect(byId(seen[ids.pair as string]?.audience.people)).toEqual(
        byId([
          { id: adaId, name: "Ada Lovelace" },
          { id: s.samId, name: "Sam Lee" },
        ]),
      );
      expect(seen[ids.pair as string]?.people).toBe(2);
      expect(byId(seen[ids.old as string]?.audience.units)).toEqual(
        byId([
          { id: temp, name: "Former team" },
          { id: ventas, name: "Ventas" },
        ]),
      );
      expect(byId(seen[ids.goneMember as string]?.audience.people)).toEqual(
        byId([
          { id: adaId, name: "Ada Lovelace" },
          { id: gusId, name: "Former member" },
        ]),
      );
      expect(seen[ids.goneMember as string]?.people).toBe(1);
      expect(seen[ids.bot as string]).toMatchObject({
        audience: { kind: "bot", agentId: finanzasId, name: "Finanzas" },
        canManage: true,
      });
    });

    it("a lead sees full detail only for accounts on the units they lead", async () => {
      const body = await ok(who(s.sam, help.id));
      expect(body).toMatchObject({ personalAccounts: null, cellManaged: false });
      const seen = entries(body);
      expect(Object.keys(seen).sort()).toEqual(["info@", "pair@", "sam-own", "soporte@"]);
      expect(seen["soporte@"]).toMatchObject({
        audience: { kind: "units", units: [{ id: soporte, name: "Soporte" }] },
        own: true,
        canManage: true,
        people: 2,
      });
      expect(seen["info@"]).toMatchObject({ canManage: false, people: null });
      expect(seen["pair@"]).toMatchObject({ audience: { kind: "people" }, canManage: false, people: null });
      expect(seen["sam-own"]).toMatchObject({ own: true, canManage: true });
    });

    it("an org_secret server answers cellManaged within its server audience", async () => {
      const cell = await ok(
        s.victor.request("POST", "/api/v1/mcp-servers", {
          name: "Cell Rendered",
          transport: "streamable-http",
          url: `http://fake-mcp:${keyedPort}/mcp`,
          authMode: "org_secret",
        }),
      );
      expect(await ok(who(ada, cell.id))).toEqual({
        serverId: cell.id,
        accounts: [],
        personalAccounts: null,
        cellManaged: true,
      });
      await ok(s.victor.request("PUT", `/api/v1/mcp-servers/${cell.id}/audience`, units(soporte)));
      await fails(who(ada, cell.id), 404, "connector_not_found");
      expect((await ok(who(s.alex, cell.id))).cellManaged).toBe(true);
      expect((await ok(who(s.victor, cell.id))).cellManaged).toBe(true);
    });
  });

  describe("another tenant's or another person's ids are not found (T-07.40-16-02)", () => {
    it("every route answers 404 and changes nothing", async () => {
      const foreign = await shared(s.eve, foreignServer.id, "evil@", company);
      const alexOwn = (
        await s.su.query(
          "select id from app.connector_accounts where custody = 'member' and owner_user_id = $1 and server_id = $2 and label = 'alex-own'",
          [s.alexId, desk.id],
        )
      ).rows[0].id as string;
      const unknown = "01890000-0000-7000-8000-000000000000";
      for (const [as, id] of [
        [s.victor, foreign],
        [s.victor, alexOwn],
        [s.sam, alexOwn],
        [s.victor, unknown],
      ] as const) {
        await unchanged(() => put(as, id, company), 404, "account_not_found");
        await unchanged(() => revoke(as, id, "unit", soporte), 404, "account_not_found");
        await unchanged(() => remove(as, id), 404, "account_not_found");
      }
      await fails(who(s.victor, foreignServer.id), 404, "connector_not_found");
      await fails(who(s.eve, desk.id), 404, "connector_not_found");
      // Eve's account is untouched by every attempt.
      expect(await accountRow(foreign)).toMatchObject({ organization_id: s.orgB, audience_kind: "company" });
    });
  });
});
