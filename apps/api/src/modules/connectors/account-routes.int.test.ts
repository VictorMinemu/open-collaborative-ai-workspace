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
  type Json,
  ok,
  orgConnectionRow,
  PRE_REGISTERED_CC,
  type Res,
  registerCcConnector,
  registerConnector,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";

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
  // The shared-account bucket is per person and minute; the cases below create more than one minute allows.
  const redis = s.stack.built.core.bus.pub;
  const keys = await redis.keys("ocw:rl:*account-shared:*");
  if (keys.length > 0) await redis.del(keys);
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
