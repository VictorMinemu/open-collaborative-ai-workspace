import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.13.1.1.1 (D-06, D-07, D-08, D-09; ADR-0048): the storage of the pool keep-alive. The additive migration's
 * five health columns on `app.account_pool_accounts` (their checks, defaults and an N-1 insert without them), and the
 * three SECURITY DEFINER listers the scheduled jobs read before any tenant context: `app.pool_keepalive_orgs`,
 * `app.expiring_pool_tokens` and `app.due_chatgpt_plan_credentials`. Each lists only due rows, across two
 * organizations, ids and organization ids only; ocw_app may execute them and PUBLIC may not.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

const DAY = 86_400_000;
const NOW = new Date("2026-11-30T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

async function seedOrg(): Promise<string> {
  const id = randomUUID();
  await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [id, `o-${id}`]);
  return id;
}

/** One account row of `org` (`cols` override or add columns), as the migrator. */
async function account(org: string, cols: Record<string, unknown>): Promise<string> {
  const base: Record<string, unknown> = { id: randomUUID(), organization_id: org, label: "Work", ...cols };
  const set = Object.entries(base);
  const res = await db.query(
    `insert into app.account_pool_accounts (${set.map(([k]) => k).join(", ")}) values (${set.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    set.map(([, v]) => v),
  );
  return res.rows[0].id as string;
}

async function poolSecret(org: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    "insert into app.secrets (id, organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, $2, 'pool token', 'pool_token', 'claude', 'c', 'i', 't')",
    [id, org],
  );
  return id;
}

const tokenAccount = async (org: string, cols: Record<string, unknown> = {}) =>
  account(org, { provider: "claude", kind: "token", secret_id: await poolSecret(org), ...cols });

const cellAccount = (org: string, cols: Record<string, unknown> = {}) =>
  account(org, {
    provider: "chatgpt",
    kind: "cell_profile",
    cell_profile_id: `openai:pool-${randomUUID()}`,
    ...cols,
  });

/** A member's ChatGPT plan credential (its own user; one per user and provider), with a sealed secret unless `null`. */
async function planCredential(
  org: string,
  cols: Record<string, unknown> = {},
): Promise<{ id: string; user: string }> {
  const secret = randomUUID();
  await db.query(
    "insert into app.secrets (id, organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, $2, 'chatgpt', 'user_model_credential', 'chatgpt_plan', 'c', 'i', 't')",
    [secret, org],
  );
  const user = randomUUID();
  const base: Record<string, unknown> = {
    id: randomUUID(),
    organization_id: org,
    user_id: user,
    provider: "chatgpt_plan",
    secret_id: secret,
    status: "connected",
    updated_at: at(-DAY),
    access_expires_at: at(5 * DAY),
    ...cols,
  };
  const set = Object.entries(base);
  const res = await db.query(
    `insert into app.user_model_credentials (${set.map(([k]) => k).join(", ")}) values (${set.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    set.map(([, v]) => v),
  );
  return { id: res.rows[0].id as string, user };
}

async function refused(p: Promise<unknown>, constraint: string): Promise<void> {
  await expect(p, constraint).rejects.toMatchObject({ constraint });
}

/** Calls a lister as ocw_app (no tenant context: the jobs read before any). */
async function list(fn: string, now: Date | null = NOW): Promise<Record<string, unknown>[]> {
  return (await app.query(`select * from app.${fn}(100, $1)`, [now?.toISOString() ?? null])).rows;
}

let A: string;
let B: string;

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  A = await seedOrg();
  B = await seedOrg();
});

afterAll(async () => {
  await db?.end();
  await app?.end();
  await tdb?.stop();
});

describe("pool account health columns (07.13.1.1.1 D-07, D-08)", () => {
  it("adds the five columns with their types and defaults", async () => {
    const cols = await db.query(
      `select column_name, data_type, is_nullable, column_default from information_schema.columns
        where table_schema = 'app' and table_name = 'account_pool_accounts'
          and column_name in ('credential_expires_at', 'last_refresh_at', 'refresh_failures', 'needs_sign_in_reason', 'expiry_warned_days')
        order by column_name`,
    );
    expect(cols.rows).toEqual([
      {
        column_name: "credential_expires_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
      { column_name: "expiry_warned_days", data_type: "integer", is_nullable: "YES", column_default: null },
      {
        column_name: "last_refresh_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
      { column_name: "needs_sign_in_reason", data_type: "text", is_nullable: "YES", column_default: null },
      { column_name: "refresh_failures", data_type: "integer", is_nullable: "NO", column_default: "0" },
    ]);
  });

  it("an N-1 insert without the new columns succeeds with no failures and no health facts", async () => {
    const id = await tokenAccount(A);
    const row = await db.query(
      "select credential_expires_at, last_refresh_at, refresh_failures, needs_sign_in_reason, expiry_warned_days from app.account_pool_accounts where id = $1",
      [id],
    );
    expect(row.rows[0]).toEqual({
      credential_expires_at: null,
      last_refresh_at: null,
      refresh_failures: 0,
      needs_sign_in_reason: null,
      expiry_warned_days: null,
    });
    await db.query("delete from app.account_pool_accounts where id = $1", [id]);
  });

  it("stores each health value it allows and refuses the rest by their named checks", async () => {
    for (const reason of ["auth_failed", "refresh_failed", "expired", "signed_out"]) {
      const id = await cellAccount(A, {
        credential_state: "needs_sign_in",
        needs_sign_in_reason: reason,
        refresh_failures: 3,
        last_refresh_at: at(-DAY),
        credential_expires_at: at(DAY),
      });
      await db.query("delete from app.account_pool_accounts where id = $1", [id]);
    }
    for (const days of [30, 7]) {
      const id = await tokenAccount(A, { expiry_warned_days: days });
      await db.query("delete from app.account_pool_accounts where id = $1", [id]);
    }
    const bound = await cellAccount(A, { refresh_failures: 1000 });
    await db.query("delete from app.account_pool_accounts where id = $1", [bound]);
    await refused(cellAccount(A, { refresh_failures: -1 }), "account_pool_accounts_refresh_failures_ck");
    await refused(cellAccount(A, { refresh_failures: 1001 }), "account_pool_accounts_refresh_failures_ck");
    await refused(
      cellAccount(A, { needs_sign_in_reason: "other" }),
      "account_pool_accounts_needs_sign_in_reason_ck",
    );
    await refused(tokenAccount(A, { expiry_warned_days: 14 }), "account_pool_accounts_expiry_warned_days_ck");
  });
});

describe("keep-alive listers (07.13.1.1.1 D-06, D-07, D-09)", () => {
  const made: string[] = [];
  const creds: string[] = [];
  const expected = {
    orgs: [] as string[],
    tokens: [] as { id: string; organization_id: string }[],
    creds: [] as { id: string; organization_id: string; user_id: string }[],
  };

  beforeAll(async () => {
    // pool_keepalive_orgs: A has a live enabled cell profile (plus a disabled and a removed one); B has two live ones.
    made.push(await cellAccount(A), await cellAccount(A, { enabled: false }));
    made.push(await cellAccount(A, { removed_at: at(-DAY) }));
    made.push(await cellAccount(B), await cellAccount(B));
    expected.orgs = [A, B].sort();

    // expiring_pool_tokens
    const soon = await tokenAccount(A, { credential_expires_at: at(10 * DAY) });
    const past = await tokenAccount(B, { credential_expires_at: at(-2 * DAY) });
    const old = await tokenAccount(B, { created_at: at(-340 * DAY) });
    made.push(soon, past, old);
    made.push(await tokenAccount(A, { credential_expires_at: at(5 * DAY), removed_at: at(-DAY) }));
    made.push(
      await tokenAccount(A, {
        credential_expires_at: at(5 * DAY),
        credential_state: "needs_sign_in",
        needs_sign_in_reason: "auth_failed",
      }),
    );
    made.push(await tokenAccount(B, { credential_expires_at: at(90 * DAY) }));
    made.push(await tokenAccount(B, { created_at: at(-200 * DAY) }));
    made.push(await cellAccount(A, { credential_expires_at: at(DAY) }));
    // Soonest first: B's past one, the 340-day-old one (25 days left), A's in 10 days.
    expected.tokens = [
      { id: past, organization_id: B },
      { id: soon, organization_id: A },
      { id: old, organization_id: B },
    ];

    // due_chatgpt_plan_credentials
    const idle = await planCredential(A, { updated_at: at(-4 * DAY), access_expires_at: at(5 * DAY) });
    const expiring = await planCredential(B, {
      updated_at: at(-60_000),
      access_expires_at: at(2 * 3_600_000),
    });
    const paused = await planCredential(B, { status: "plan_usage_disabled", updated_at: at(-5 * DAY) });
    creds.push(idle.id, expiring.id, paused.id);
    creds.push((await planCredential(A, { status: "needs_reconnect", updated_at: at(-10 * DAY) })).id);
    creds.push((await planCredential(A, { secret_id: null, updated_at: at(-10 * DAY) })).id);
    creds.push((await planCredential(B)).id); // refreshed yesterday, expires in 5 days
    creds.push((await planCredential(A, { status: "not_eligible", updated_at: at(-10 * DAY) })).id);
    // Oldest first.
    expected.creds = [
      { id: paused.id, organization_id: B, user_id: paused.user },
      { id: idle.id, organization_id: A, user_id: idle.user },
      { id: expiring.id, organization_id: B, user_id: expiring.user },
    ];
  });

  afterAll(async () => {
    await db.query("delete from app.account_pool_accounts where id = any($1)", [made]);
    await db.query("delete from app.user_model_credentials where id = any($1)", [creds]);
  });

  it("pool_keepalive_orgs lists each organization with a live enabled cell profile once", async () => {
    const rows = await list("pool_keepalive_orgs", null);
    expect(rows.map((r) => r.organization_id)).toEqual(expected.orgs);
    expect(Object.keys(rows[0] ?? {})).toEqual(["organization_id"]);
  });

  it("pool_keepalive_orgs leaves out an organization with only removed, disabled or token accounts", async () => {
    const C = await seedOrg();
    const only = [
      await cellAccount(C, { enabled: false }),
      await cellAccount(C, { removed_at: at(-DAY) }),
      await tokenAccount(C),
    ];
    try {
      expect((await list("pool_keepalive_orgs")).map((r) => r.organization_id)).not.toContain(C);
    } finally {
      await db.query("delete from app.account_pool_accounts where id = any($1)", [only]);
    }
  });

  it("expiring_pool_tokens lists live ok tokens expiring within 30 days or past, soonest first", async () => {
    const rows = await list("expiring_pool_tokens");
    expect(rows).toEqual(expected.tokens);
  });

  it("due_chatgpt_plan_credentials lists usable sign-ins idle 3 days or expiring within 24 h, oldest first", async () => {
    const rows = await list("due_chatgpt_plan_credentials");
    expect(rows).toEqual(expected.creds);
  });

  it("a null p_now is the database clock", async () => {
    // Fixtures are relative to the fixed NOW; at the real clock the 340-day-old token is still within its warning window.
    expect((await list("expiring_pool_tokens", null)).map((r) => r.id)).toContain(expected.tokens[2]?.id);
  });

  it("clamps the limit to 1..1000", async () => {
    expect(
      (await app.query("select * from app.expiring_pool_tokens(0, $1)", [NOW.toISOString()])).rows,
    ).toHaveLength(1);
    expect(
      (await app.query("select * from app.due_chatgpt_plan_credentials(1, $1)", [NOW.toISOString()])).rows,
    ).toEqual(expected.creds.slice(0, 1));
  });

  it("only ocw_app may execute them: SECURITY DEFINER, fixed search_path, no PUBLIC execute", async () => {
    for (const fn of ["pool_keepalive_orgs", "expiring_pool_tokens", "due_chatgpt_plan_credentials"]) {
      const sig = `app.${fn}(integer, timestamptz)`;
      const r = await db.query(
        `select p.prosecdef as definer, p.proconfig as config,
                p.proacl is not null as explicit_acl,
                has_function_privilege('ocw_app', $1::regprocedure, 'EXECUTE') as app_exec,
                exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec
           from pg_proc p where p.oid = $1::regprocedure`,
        [sig],
      );
      expect(r.rows[0], fn).toEqual({
        definer: true,
        explicit_acl: true,
        config: ["search_path=pg_catalog, pg_temp"],
        app_exec: true,
        public_exec: false,
      });
    }
  });
});
