import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.40 (D-01, D-02, D-04; CC-01, CC-04; R-02, R-04, R-07): the rules of connector accounts that a bug in the API
 * must never break are enforced by PostgreSQL. Constraints are probed as ocw_migrator (no RLS in the way); every audience
 * function is probed as ocw_app inside a tenant transaction, the way `withTenant()` opens one, including from the wrong
 * organization and the wrong person.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

const CHECK = "23514";
const UNIQUE = "23505";

/** The SQLSTATE a statement fails with, or null when it succeeds. */
async function sqlState(text: string, values: unknown[] = []): Promise<string | null> {
  try {
    await db.query(text, values);
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? "unknown";
  }
}

interface Org {
  id: string;
  /** A unit and its child: `parent` → `child` (path [parent, child]). */
  parent: string;
  child: string;
  /** Member of `parent` only. */
  parentMember: string;
  /** Member of `child` (so of `parent`'s subtree). */
  childMember: string;
  /** An active member of no unit. */
  outsider: string;
  /** Member of `child`, deactivated. */
  former: string;
  admin: string;
  bot: string;
  otherBot: string;
  /** A per-member server and a server restricted to `child`. */
  server: string;
  restricted: string;
}

async function user(org: string, role = "standard", deactivated = false): Promise<string> {
  const id = randomUUID();
  await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [id, `${id}@example.test`]);
  await db.query(
    "insert into app.org_members (organization_id, user_id, display_name, role, deactivated_at) values ($1, $2, 'P', $3, $4)",
    [org, id, role, deactivated ? new Date() : null],
  );
  return id;
}

async function unit(org: string, path: string[]): Promise<string> {
  const id = randomUUID();
  await db.query(
    "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', $3, $4::uuid[])",
    [id, org, `T-${id}`, [...path, id]],
  );
  return id;
}

async function member(org: string, unitId: string, userId: string): Promise<void> {
  await db.query("insert into app.unit_memberships (organization_id, unit_id, user_id) values ($1, $2, $3)", [
    org,
    unitId,
    userId,
  ]);
}

async function agent(org: string, owner: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id) values ($1, $2, 'Bot', $3, 'x', 'mock', 'mock-1', 'personal', $4)",
    [id, org, `bot-${id.slice(0, 8)}`, owner],
  );
  return id;
}

async function server(org: string, authMode = "per_member_oauth"): Promise<string> {
  const id = randomUUID();
  await db.query(
    "insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, auth_mode) values ($1, $2, 'S', $3, 'streamable-http', 'https://mcp.example.test', $4)",
    [id, org, `m${id.replace(/-/g, "").slice(0, 8)}`, authMode],
  );
  return id;
}

async function secret(org: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    "insert into app.secrets (id, organization_id, name, kind, ciphertext, iv, tag) values ($1, $2, 's', 'connector_credential', 'c', 'i', 't')",
    [id, org],
  );
  return id;
}

interface AccountSpec {
  server: string;
  custody: "member" | "org" | "bot";
  audience: "owner" | "company" | "units" | "people" | "bot";
  owner?: string | null;
  agent?: string | null;
  label?: string;
  aadForm?: number;
  method?: string;
  status?: string;
  isDefault?: boolean;
  secretId?: string | null;
}

function accountValues(org: string, s: AccountSpec): unknown[] {
  const label = s.label ?? `acc-${randomUUID().slice(0, 8)}`;
  const aad = s.aadForm ?? (s.custody === "member" ? 2 : s.custody === "bot" ? 5 : 4);
  return [
    org,
    s.server,
    s.custody,
    s.method ?? "oauth",
    s.audience,
    s.owner ?? null,
    s.agent ?? null,
    label,
    label.toLowerCase(),
    s.isDefault ?? false,
    aad,
    s.status ?? "connected",
    s.secretId ?? null,
  ];
}

const ACCOUNT_INSERT = `insert into app.connector_accounts (organization_id, server_id, custody, method, audience_kind,
  owner_user_id, agent_id, label, label_key, is_default, aad_form, status, secret_id)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`;

async function account(org: string, s: AccountSpec): Promise<string> {
  const res = await db.query(ACCOUNT_INSERT, accountValues(org, s));
  return res.rows[0].id as string;
}

async function target(
  org: string,
  accountId: string,
  kind: "unit" | "user",
  targetId: string,
): Promise<void> {
  await db.query(
    "insert into app.connector_account_audiences (organization_id, account_id, kind, target_id, created_by) values ($1, $2, $3, $4, $5)",
    [org, accountId, kind, targetId, randomUUID()],
  );
}

async function seedOrg(): Promise<Org> {
  const id = randomUUID();
  await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [id, `o-${id}`]);
  const parent = await unit(id, []);
  const child = await unit(id, [parent]);
  const parentMember = await user(id);
  const childMember = await user(id);
  const outsider = await user(id);
  const former = await user(id, "standard", true);
  const admin = await user(id, "admin");
  await member(id, parent, parentMember);
  await member(id, child, childMember);
  await member(id, child, former);
  const bot = await agent(id, parentMember);
  const otherBot = await agent(id, parentMember);
  const srv = await server(id);
  const restricted = await server(id);
  await db.query(
    "insert into app.mcp_server_audiences (organization_id, server_id, kind, target_id, created_by) values ($1, $2, 'unit', $3, $4)",
    [id, restricted, child, admin],
  );
  return {
    id,
    parent,
    child,
    parentMember,
    childMember,
    outsider,
    former,
    admin,
    bot,
    otherBot,
    server: srv,
    restricted,
  };
}

/**
 * Runs `fn` as ocw_app inside `org`'s tenant transaction (the `withTenant()` set_config; `userId` sets the person),
 * then rolls back.
 */
async function inTenant<T>(org: string, userId: string | null, fn: () => Promise<T>): Promise<T> {
  await app.query("begin");
  try {
    await app.query("select set_config('app.organization_id', $1, true)", [org]);
    if (userId) await app.query("select set_config('app.user_id', $1, true)", [userId]);
    return await fn();
  } finally {
    await app.query("rollback");
  }
}

async function inAudience(org: string, accountId: string, userId: string): Promise<boolean> {
  return inTenant(org, null, async () => {
    const r = await app.query("select app.connector_account_in_audience($1, $2) as ok", [accountId, userId]);
    return r.rows[0].ok as boolean;
  });
}

async function covers(org: string, accountId: string, readers: (string | null)[]): Promise<boolean> {
  return inTenant(org, null, async () => {
    const r = await app.query("select app.connector_account_covers($1, $2::uuid[]) as ok", [
      accountId,
      readers,
    ]);
    return r.rows[0].ok as boolean;
  });
}

async function people(org: string, accountId: string): Promise<number> {
  return inTenant(org, null, async () => {
    const r = await app.query("select app.connector_account_people($1) as n", [accountId]);
    return r.rows[0].n as number;
  });
}

let a: Org;
let b: Org;
/** Accounts on `a.server`. */
let acc: {
  own: string;
  othersOwn: string;
  company: string;
  parentUnits: string;
  childUnits: string;
  named: string;
  bot: string;
  pendingBot: string;
  goneUnit: string;
  emptyUnits: string;
  /** A company account on the server restricted to `child`. */
  restrictedCompany: string;
};

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  await db.connect();
  app = new pg.Client({ connectionString: tdb.appUrl });
  await app.connect();
  a = await seedOrg();
  b = await seedOrg();

  const s = a.server;
  const gone = await unit(a.id, []);
  const goneMember = await user(a.id);
  await member(a.id, gone, goneMember);
  acc = {
    own: await account(a.id, { server: s, custody: "member", audience: "owner", owner: a.childMember }),
    othersOwn: await account(a.id, { server: s, custody: "member", audience: "owner", owner: a.outsider }),
    company: await account(a.id, { server: s, custody: "org", audience: "company", aadForm: 3 }),
    parentUnits: await account(a.id, { server: s, custody: "org", audience: "units" }),
    childUnits: await account(a.id, { server: s, custody: "org", audience: "units" }),
    named: await account(a.id, { server: s, custody: "org", audience: "people" }),
    bot: await account(a.id, { server: s, custody: "bot", audience: "bot", agent: a.bot }),
    pendingBot: await account(a.id, {
      server: s,
      custody: "bot",
      audience: "bot",
      agent: a.otherBot,
      status: "pending",
    }),
    goneUnit: await account(a.id, { server: s, custody: "org", audience: "units" }),
    emptyUnits: await account(a.id, { server: s, custody: "org", audience: "units" }),
    restrictedCompany: await account(a.id, {
      server: a.restricted,
      custody: "org",
      audience: "company",
      aadForm: 3,
    }),
  };
  await target(a.id, acc.parentUnits, "unit", a.parent);
  await target(a.id, acc.childUnits, "unit", a.child);
  await target(a.id, acc.named, "user", a.outsider);
  await target(a.id, acc.goneUnit, "unit", gone);
  // The unit is deleted afterwards: its target row stays (no FK) and matches nobody.
  await db.query("delete from app.org_units where id = $1", [gone]);
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

describe("Phase 07.40 connector account constraints", () => {
  it("custody coherence: a member row needs its owner, a bot row has none, an organization row never uses a member AAD, only a bot row may be pending", async () => {
    const ins = (s: AccountSpec) => sqlState(ACCOUNT_INSERT, accountValues(a.id, s));
    expect(await ins({ server: a.server, custody: "member", audience: "owner", owner: null })).toBe(CHECK);
    expect(
      await ins({ server: a.server, custody: "bot", audience: "bot", agent: a.bot, owner: a.childMember }),
    ).toBe(CHECK);
    expect(await ins({ server: a.server, custody: "org", audience: "company", aadForm: 1 })).toBe(CHECK);
    expect(
      await ins({
        server: a.server,
        custody: "member",
        audience: "owner",
        owner: a.parentMember,
        status: "pending",
      }),
    ).toBe(CHECK);
    expect(await ins({ server: a.server, custody: "org", audience: "units", status: "pending" })).toBe(CHECK);
    // The mismatched pairs: a member row with a company audience, an organization row with an owner.
    expect(
      await ins({ server: a.server, custody: "member", audience: "company", owner: a.parentMember }),
    ).toBe(CHECK);
    expect(await ins({ server: a.server, custody: "org", audience: "units", owner: a.parentMember })).toBe(
      CHECK,
    );
  });

  it("partial uniques: one default per member and server, one organization label per server, one legacy organization seal per server, one account per bot and server", async () => {
    const srv = await server(a.id);
    const ins = (s: AccountSpec) => sqlState(ACCOUNT_INSERT, accountValues(a.id, s));
    const mine = { custody: "member", audience: "owner", owner: a.parentMember } as const;
    expect(await ins({ ...mine, server: srv, label: "Work", isDefault: true })).toBe(null);
    expect(await ins({ ...mine, server: srv, label: "Home", isDefault: true })).toBe(UNIQUE);
    expect(await ins({ ...mine, server: srv, label: "Home", isDefault: false })).toBe(null);
    // Another member may also have a default and the same label.
    expect(
      await ins({
        server: srv,
        custody: "member",
        audience: "owner",
        owner: a.childMember,
        label: "Work",
        isDefault: true,
      }),
    ).toBe(null);

    expect(await ins({ server: srv, custody: "org", audience: "company", label: "info@", aadForm: 3 })).toBe(
      null,
    );
    expect(await ins({ server: srv, custody: "org", audience: "units", label: "INFO@" })).toBe(UNIQUE);
    expect(await ins({ server: srv, custody: "org", audience: "units", label: "soporte@", aadForm: 3 })).toBe(
      UNIQUE,
    );
    expect(await ins({ server: srv, custody: "org", audience: "units", label: "soporte@" })).toBe(null);
    // A member's own label never collides with a shared one.
    expect(await ins({ ...mine, server: srv, label: "soporte@" })).toBe(null);

    expect(await ins({ server: srv, custody: "bot", audience: "bot", agent: a.bot })).toBe(null);
    expect(await ins({ server: srv, custody: "bot", audience: "bot", agent: a.bot })).toBe(UNIQUE);
    expect(await ins({ server: srv, custody: "bot", audience: "bot", agent: a.otherBot })).toBe(null);
  });

  it("a unit target only on a units account and a person only on a people account", async () => {
    const t = (accountId: string, kind: string, targetId: string) =>
      sqlState(
        "insert into app.connector_account_audiences (organization_id, account_id, kind, target_id, created_by) values ($1, $2, $3, $4, $5)",
        [a.id, accountId, kind, targetId, a.admin],
      );
    expect(await t(acc.named, "unit", a.child)).toBe(CHECK);
    expect(await t(acc.childUnits, "user", a.outsider)).toBe(CHECK);
    expect(await t(acc.company, "unit", a.child)).toBe(CHECK);
    expect(await t(acc.company, "user", a.outsider)).toBe(CHECK);
    expect(await t(acc.own, "user", a.outsider)).toBe(CHECK);
    expect(await t(acc.bot, "unit", a.child)).toBe(CHECK);
  });

  it("a target names a unit or a member of the account's own organization, never another's or none (07.40 review LO-03)", async () => {
    const t = (accountId: string, kind: string, targetId: string) =>
      sqlState(
        "insert into app.connector_account_audiences (organization_id, account_id, kind, target_id, created_by) values ($1, $2, $3, $4, $5)",
        [a.id, accountId, kind, targetId, a.admin],
      );
    expect(await t(acc.childUnits, "unit", b.child)).toBe(CHECK);
    expect(await t(acc.childUnits, "unit", randomUUID())).toBe(CHECK);
    expect(await t(acc.named, "user", b.outsider)).toBe(CHECK);
    expect(await t(acc.named, "user", randomUUID())).toBe(CHECK);
    // An own unit and an own member still go in; an existing row cannot be pointed at another organization's target.
    expect(await t(acc.childUnits, "unit", a.parent)).toBeNull();
    expect(await t(acc.named, "user", a.childMember)).toBeNull();
    expect(
      await sqlState(
        "update app.connector_account_audiences set target_id = $1 where account_id = $2 and target_id = $3",
        [b.childMember, acc.named, a.childMember],
      ),
    ).toBe(CHECK);
    await db.query("delete from app.connector_account_audiences where account_id = $1 and target_id = $2", [
      acc.childUnits,
      a.parent,
    ]);
    await db.query("delete from app.connector_account_audiences where account_id = $1 and target_id = $2", [
      acc.named,
      a.childMember,
    ]);
  });

  it("changing an account's audience kind drops the targets of the earlier kind (never widens, never keeps a stale target)", async () => {
    const srv = await server(a.id);
    const id = await account(a.id, { server: srv, custody: "org", audience: "units" });
    await target(a.id, id, "unit", a.child);
    const targets = async () =>
      (
        await db.query("select kind, target_id from app.connector_account_audiences where account_id = $1", [
          id,
        ])
      ).rows;
    await db.query("update app.connector_accounts set audience_kind = 'people' where id = $1", [id]);
    expect(await targets()).toEqual([]);
    await target(a.id, id, "user", a.outsider);
    // Same kind kept: an unrelated update keeps the targets.
    await db.query(
      "update app.connector_accounts set label = 'Renamed', label_key = 'renamed' where id = $1",
      [id],
    );
    expect(await targets()).toEqual([{ kind: "user", target_id: a.outsider }]);
    await db.query("update app.connector_accounts set audience_kind = 'company' where id = $1", [id]);
    expect(await targets()).toEqual([]);
  });
});

describe("Phase 07.40 audience membership (connector_account_in_audience)", () => {
  it("a unit audience holds every member of the unit's subtree and nobody else", async () => {
    expect(await inAudience(a.id, acc.parentUnits, a.parentMember)).toBe(true);
    expect(await inAudience(a.id, acc.parentUnits, a.childMember)).toBe(true);
    expect(await inAudience(a.id, acc.childUnits, a.childMember)).toBe(true);
    expect(await inAudience(a.id, acc.childUnits, a.parentMember)).toBe(false);
    expect(await inAudience(a.id, acc.childUnits, a.outsider)).toBe(false);
    expect(await inAudience(a.id, acc.childUnits, a.former)).toBe(false);
  });

  it("a deleted unit target and a units account without targets match nobody", async () => {
    for (const u of [a.parentMember, a.childMember, a.outsider, a.admin]) {
      expect(await inAudience(a.id, acc.goneUnit, u)).toBe(false);
      expect(await inAudience(a.id, acc.emptyUnits, u)).toBe(false);
    }
  });

  it("people: the named person only; company: every active member; owner: the owner only; bot: no person", async () => {
    expect(await inAudience(a.id, acc.named, a.outsider)).toBe(true);
    expect(await inAudience(a.id, acc.named, a.childMember)).toBe(false);
    for (const u of [a.parentMember, a.childMember, a.outsider, a.admin]) {
      expect(await inAudience(a.id, acc.company, u)).toBe(true);
      expect(await inAudience(a.id, acc.bot, u)).toBe(false);
    }
    expect(await inAudience(a.id, acc.company, a.former)).toBe(false);
    expect(await inAudience(a.id, acc.own, a.childMember)).toBe(true);
    expect(await inAudience(a.id, acc.own, a.parentMember)).toBe(false);
    expect(await inAudience(a.id, acc.own, a.admin)).toBe(false);
    // A person of another organization is never in the audience.
    expect(await inAudience(a.id, acc.company, b.childMember)).toBe(false);
  });

  it("the server's own audience still wins", async () => {
    expect(await inAudience(a.id, acc.restrictedCompany, a.childMember)).toBe(true);
    expect(await inAudience(a.id, acc.restrictedCompany, a.parentMember)).toBe(false);
    expect(await inAudience(a.id, acc.restrictedCompany, a.outsider)).toBe(false);
  });
});

describe("Phase 07.40 reader coverage (connector_account_covers, R-02)", () => {
  it("is true only when every reader is in the audience", async () => {
    expect(await covers(a.id, acc.childUnits, [a.childMember])).toBe(true);
    expect(await covers(a.id, acc.childUnits, [a.childMember, a.parentMember])).toBe(false);
    expect(await covers(a.id, acc.parentUnits, [a.childMember, a.parentMember])).toBe(true);
    expect(await covers(a.id, acc.parentUnits, [a.childMember, a.parentMember, a.outsider])).toBe(false);
    expect(await covers(a.id, acc.company, [a.childMember, a.parentMember, a.outsider])).toBe(true);
    expect(await covers(a.id, acc.company, [a.childMember, a.former])).toBe(false);
    expect(await covers(a.id, acc.company, [a.childMember, b.childMember])).toBe(false);
  });

  it("no readers, or an unknown reader, is never covered", async () => {
    expect(await covers(a.id, acc.company, [])).toBe(false);
    expect(await covers(a.id, acc.company, [a.childMember, null])).toBe(false);
    expect(
      await inTenant(a.id, null, async () => {
        const r = await app.query("select app.connector_account_covers($1, null) as ok", [acc.company]);
        return r.rows[0].ok as boolean;
      }),
    ).toBe(false);
  });
});

describe("Phase 07.40 offers per person and bot (connector_account_offers)", () => {
  const offers = (org: string, sessionUser: string | null, pUser: string, pAgent: string | null) =>
    inTenant(org, sessionUser, async () => {
      const r = await app.query("select * from app.connector_account_offers($1, $2)", [pUser, pAgent]);
      // Only the fixture's two servers: other cases add accounts on servers of their own.
      return {
        fields: r.fields,
        rows: r.rows.filter((row) => [a.server, a.restricted].includes(row.server_id)),
      };
    });

  it("lists every account the person or the turn's bot may use, ids and kinds only, never a pending choice", async () => {
    const r = await offers(a.id, a.childMember, a.childMember, a.bot);
    expect(r.fields.map((f) => f.name).sort()).toEqual([
      "account_id",
      "audience_kind",
      "custody",
      "server_id",
    ]);
    const ids = new Set(r.rows.map((row) => row.account_id as string));
    expect(ids).toEqual(
      new Set([acc.own, acc.company, acc.parentUnits, acc.childUnits, acc.bot, acc.restrictedCompany]),
    );
    const own = r.rows.find((row) => row.account_id === acc.own);
    expect(own).toEqual({
      server_id: a.server,
      account_id: acc.own,
      custody: "member",
      audience_kind: "owner",
    });

    const parent = await offers(a.id, a.parentMember, a.parentMember, a.otherBot);
    expect(new Set(parent.rows.map((row) => row.account_id as string))).toEqual(
      new Set([acc.company, acc.parentUnits]),
    );
    const outsider = await offers(a.id, a.outsider, a.outsider, null);
    expect(new Set(outsider.rows.map((row) => row.account_id as string))).toEqual(
      new Set([acc.othersOwn, acc.company, acc.named]),
    );
    expect((await offers(a.id, a.former, a.former, null)).rows).toEqual([]);
  });

  it("answers a session without a person (actorless delivery) and refuses another person's lens", async () => {
    const actorless = await offers(a.id, null, a.childMember, a.bot);
    expect(new Set(actorless.rows.map((row) => row.account_id as string))).toEqual(
      new Set([acc.own, acc.company, acc.parentUnits, acc.childUnits, acc.bot, acc.restrictedCompany]),
    );
    expect((await offers(a.id, a.outsider, a.childMember, a.bot)).rows).toEqual([]);
    expect((await offers(a.id, a.admin, a.childMember, null)).rows).toEqual([]);
  });

  it("another organization's tenant transaction sees none of them", async () => {
    expect((await offers(b.id, null, a.childMember, a.bot)).rows).toEqual([]);
    expect((await offers(b.id, a.childMember, a.childMember, a.bot)).rows).toEqual([]);
  });
});

describe("Phase 07.40 who can use an account (connector_account_people, R-04)", () => {
  it("counts the active members of the audience", async () => {
    // parent subtree: parentMember, childMember (former is deactivated)
    expect(await people(a.id, acc.parentUnits)).toBe(2);
    expect(await people(a.id, acc.childUnits)).toBe(1);
    expect(await people(a.id, acc.named)).toBe(1);
    expect(await people(a.id, acc.own)).toBe(1);
    expect(await people(a.id, acc.bot)).toBe(0);
    expect(await people(a.id, acc.goneUnit)).toBe(0);
    expect(await people(a.id, acc.emptyUnits)).toBe(0);
    expect(await people(a.id, acc.restrictedCompany)).toBe(1);
    const active = (
      await db.query(
        "select count(*)::int as n from app.org_members where organization_id = $1 and deactivated_at is null",
        [a.id],
      )
    ).rows[0].n as number;
    expect(await people(a.id, acc.company)).toBe(active);
  });
});

describe("Phase 07.40 cross-tenant", () => {
  it("every account function answers nothing for another organization's account", async () => {
    for (const id of Object.values(acc)) {
      expect(await inAudience(b.id, id, a.childMember), id).toBe(false);
      expect(await inAudience(b.id, id, b.childMember), id).toBe(false);
      expect(await covers(b.id, id, [a.childMember]), id).toBe(false);
      expect(await people(b.id, id), id).toBe(0);
    }
    // No tenant at all: nothing either.
    const none = await app.query("select app.connector_account_in_audience($1, $2) as ok", [
      acc.company,
      a.childMember,
    ]);
    expect(none.rows[0].ok).toBe(false);
    const noneCount = await app.query("select app.connector_account_people($1) as n", [acc.company]);
    expect(noneCount.rows[0].n).toBe(0);
  });

  it("candidates refuse another person's lens and another organization", async () => {
    const cand = (org: string, sessionUser: string | null, pUser: string) =>
      inTenant(org, sessionUser, async () =>
        app.query("select account_id from app.connector_account_candidates($1, $2, $3)", [
          a.server,
          pUser,
          a.bot,
        ]),
      );
    expect((await cand(a.id, a.childMember, a.childMember)).rowCount).toBeGreaterThan(0);
    expect((await cand(a.id, a.outsider, a.childMember)).rows).toEqual([]);
    expect((await cand(a.id, null, a.childMember)).rows).toEqual([]);
    expect((await cand(b.id, a.childMember, a.childMember)).rows).toEqual([]);
  });
});

describe("Phase 07.40 one clearing for every custody (clear_connector_accounts)", () => {
  it("deletes only the custodies asked for, in the caller's organization, and returns only secret ids", async () => {
    const srv = await server(a.id);
    const sMember = await secret(a.id);
    const sOrg = await secret(a.id);
    const sBot = await secret(a.id);
    const memberId = await account(a.id, {
      server: srv,
      custody: "member",
      audience: "owner",
      owner: a.childMember,
      secretId: sMember,
    });
    const orgId = await account(a.id, { server: srv, custody: "org", audience: "units", secretId: sOrg });
    await target(a.id, orgId, "unit", a.child);
    const botId = await account(a.id, {
      server: srv,
      custody: "bot",
      audience: "bot",
      agent: a.bot,
      secretId: sBot,
    });
    const remaining = async () =>
      (
        await db.query("select id from app.connector_accounts where server_id = $1 order by id", [srv])
      ).rows.map((r) => r.id as string);
    expect(new Set(await remaining())).toEqual(new Set([memberId, orgId, botId]));

    const run = async (org: string, pServer: string | null, pAgent: string | null, custodies: string[]) => {
      await app.query("begin");
      try {
        await app.query("select set_config('app.organization_id', $1, true)", [org]);
        const r = await app.query("select * from app.clear_connector_accounts($1, $2, $3::text[])", [
          pServer,
          pAgent,
          custodies,
        ]);
        await app.query("commit");
        return r;
      } catch (err) {
        await app.query("rollback");
        throw err;
      }
    };

    // Another organization clears nothing of this one.
    expect((await run(b.id, srv, null, ["member", "org", "bot"])).rows).toEqual([]);
    expect((await run(b.id, null, a.bot, ["bot"])).rows).toEqual([]);
    expect(new Set(await remaining())).toEqual(new Set([memberId, orgId, botId]));

    const member = await run(a.id, srv, null, ["member"]);
    expect(member.fields.map((f) => f.name)).toEqual(["secret_id"]);
    expect(member.rows).toEqual([{ secret_id: sMember }]);
    expect(new Set(await remaining())).toEqual(new Set([orgId, botId]));

    expect((await run(a.id, srv, a.bot, ["bot"])).rows).toEqual([{ secret_id: sBot }]);
    expect(await remaining()).toEqual([orgId]);
    expect((await run(a.id, srv, null, ["org"])).rows).toEqual([{ secret_id: sOrg }]);
    expect(await remaining()).toEqual([]);
    expect(
      (
        await db.query(
          "select count(*)::int as n from app.connector_account_audiences where account_id = $1",
          [orgId],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it("needs a server or a bot and a known custody, else deletes nothing", async () => {
    for (const [pServer, pAgent, custodies] of [
      [null, null, ["member"]],
      [a.server, null, []],
      [a.server, null, ["everyone"]],
    ] as const) {
      await expect(
        inTenant(a.id, null, () =>
          app.query("select * from app.clear_connector_accounts($1, $2, $3::text[])", [
            pServer,
            pAgent,
            custodies,
          ]),
        ),
      ).rejects.toMatchObject({ code: "22023" });
    }
    await expect(
      inTenant(a.id, null, () =>
        app.query("select * from app.clear_connector_accounts($1, null, null)", [a.server]),
      ),
    ).rejects.toMatchObject({ code: "22023" });
  });
});

describe("Phase 07.40 earlier SQL readers answer from connector_accounts", () => {
  it("connector_connection_counts, shared_connector_servers and mcp_audience_impact see an account that exists only in connector_accounts", async () => {
    const srv = await server(a.id);
    // Written straight to the new table: no earlier row exists for it.
    const own = await account(a.id, {
      server: srv,
      custody: "member",
      audience: "owner",
      owner: a.parentMember,
    });
    await account(a.id, { server: srv, custody: "member", audience: "owner", owner: a.parentMember });
    await account(a.id, { server: srv, custody: "org", audience: "company", aadForm: 3 });
    await account(a.id, { server: srv, custody: "bot", audience: "bot", agent: a.bot });

    const counts = await inTenant(a.id, a.admin, () =>
      app.query("select server_id, connections from app.connector_connection_counts($1)", [srv]),
    );
    expect(counts.rows).toEqual([{ server_id: srv, connections: 1 }]);
    const other = await inTenant(b.id, b.admin, () =>
      app.query("select server_id, connections from app.connector_connection_counts($1)", [srv]),
    );
    expect(other.rows).toEqual([]);

    const conv = randomUUID();
    await db.query(
      "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'c', $3, $4)",
      [conv, a.id, `c-${conv}`, a.parentMember],
    );
    await db.query(
      "insert into app.member_account_shares (organization_id, user_id, conversation_id, resource_kind, resource_id, readers_at_grant) values ($1, $2, $3, 'connector', $4, 2)",
      [a.id, a.parentMember, conv, own],
    );
    const shared = await inTenant(a.id, null, () =>
      app.query("select server_id from app.shared_connector_servers($1, $2)", [a.parentMember, conv]),
    );
    expect(shared.rows).toEqual([{ server_id: srv }]);
    const sharedOther = await inTenant(a.id, a.outsider, () =>
      app.query("select server_id from app.shared_connector_servers($1, $2)", [a.parentMember, conv]),
    );
    expect(sharedOther.rows).toEqual([]);
    const sharedB = await inTenant(b.id, null, () =>
      app.query("select server_id from app.shared_connector_servers($1, $2)", [a.parentMember, conv]),
    );
    expect(sharedB.rows).toEqual([]);

    // Restricting the server to `child` would cut parentMember (one person, two accounts) off.
    const impact = (org: string, admin: string, targets: string[]) =>
      inTenant(org, admin, async () => {
        const r = await app.query("select app.mcp_audience_impact($1, 'unit', $2::jsonb) as losing", [
          srv,
          JSON.stringify(targets),
        ]);
        return r.rows[0].losing as number;
      });
    expect(await impact(a.id, a.admin, [a.child])).toBe(1);
    expect(await impact(a.id, a.admin, [a.parent])).toBe(0);
    expect(await impact(b.id, b.admin, [a.child])).toBe(0);
  });
});

describe("Phase 07.40 account functions are SECURITY DEFINER, tenant-scoped, executable by ocw_app only", () => {
  it("each has a fixed search_path and takes no organization argument", async () => {
    const names = [
      "clear_connector_accounts",
      "connector_account_covers",
      "connector_account_in_audience",
      "connector_account_offers",
      "connector_account_people",
    ];
    const fns = await db.query(
      `select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig,
              has_function_privilege('ocw_app', p.oid, 'execute') as app,
              has_function_privilege('public', p.oid, 'execute') as public,
              pg_get_function_identity_arguments(p.oid) as args
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname = any($1)
        order by 1`,
      [names],
    );
    expect(fns.rows.map((r) => r.proname)).toEqual(names);
    for (const r of fns.rows) {
      expect(r, r.proname).toMatchObject({
        prosecdef: true,
        owner: "ocw_migrator",
        proconfig: ["search_path=pg_catalog, pg_temp"],
        app: true,
        public: false,
      });
      expect(r.args, r.proname).not.toMatch(/org/);
    }
  });
});
