import { randomUUID } from "node:crypto";
import { RUNTIME_BYPASS_LITERALS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.13.1.1.3 (D-01, D-08; ADR-0050): a member's Work Zone start preference. A fresh database with every migration
 * and post-migrate applied: the table's shape, its checks and primary key as the migrator, then as `ocw_app` the tenant
 * policy and the RESTRICTIVE `personal_owner_only` policy (a member reads and writes only their own row, inside their
 * own organization) and the TRUNCATE revoke.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = pg.Client["query"];

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const X = randomUUID();
const Y = randomUUID();
const Z = randomUUID();

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  for (const org of [ORG_A, ORG_B]) {
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const user of [X, Y, Z]) {
    await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [
      user,
      `${user}@wzp.test`,
    ]);
  }
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

async function errorCode(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? "unknown";
  }
}

/** Runs `fn` as ocw_app in the tenant transaction withTenant() would open; always rolled back. */
async function asApp<T>(org: string, user: string | null, fn: (q: Q) => Promise<T>): Promise<T> {
  await app.query("begin");
  try {
    await app.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [org, user ?? ""],
    );
    return await fn(app.query.bind(app) as Q);
  } finally {
    await app.query("rollback");
  }
}

describe("work_zone_user_preferences: shape (07.13.1.1.3 D-01)", () => {
  it("has the columns, types, nullability and defaults of D-01", async () => {
    const cols = await db.query(
      `select column_name, data_type, is_nullable, column_default from information_schema.columns
        where table_schema = 'app' and table_name = 'work_zone_user_preferences' order by ordinal_position`,
    );
    expect(cols.rows).toEqual([
      { column_name: "organization_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "user_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      {
        column_name: "default_permission_mode",
        data_type: "text",
        is_nullable: "NO",
        column_default: "'default'::text",
      },
      { column_name: "remember_last_mode", data_type: "boolean", is_nullable: "NO", column_default: "true" },
      { column_name: "last_permission_mode", data_type: "text", is_nullable: "YES", column_default: null },
      {
        column_name: "updated_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: "now()",
      },
    ]);
  });

  it("a row naming only the member reads back the defaults; the checks and the primary key hold", async () => {
    await db.query("begin");
    try {
      await db.query(
        "insert into app.work_zone_user_preferences (organization_id, user_id) values ($1, $2)",
        [ORG_A, X],
      );
      const row = await db.query(
        "select default_permission_mode, remember_last_mode, last_permission_mode from app.work_zone_user_preferences where organization_id = $1 and user_id = $2",
        [ORG_A, X],
      );
      expect(row.rows).toEqual([
        { default_permission_mode: "default", remember_last_mode: true, last_permission_mode: null },
      ]);
      await db.query("savepoint s");
      await expect(
        db.query("insert into app.work_zone_user_preferences (organization_id, user_id) values ($1, $2)", [
          ORG_A,
          X,
        ]),
      ).rejects.toMatchObject({ code: "23505", constraint: "work_zone_user_preferences_pkey" });
      // Every runtime bypass literal is refused by each mode column's check (taken from RUNTIME_BYPASS_LITERALS: the
      // guard keeps the literals themselves to the ADR-0012 path).
      for (const literal of RUNTIME_BYPASS_LITERALS) {
        for (const [column, constraint] of [
          ["default_permission_mode", "work_zone_user_preferences_default_mode_ck"],
          ["last_permission_mode", "work_zone_user_preferences_last_mode_ck"],
        ] as const) {
          await db.query("rollback to savepoint s");
          await expect(
            db.query(
              `insert into app.work_zone_user_preferences (organization_id, user_id, ${column}) values ($1, $2, $3)`,
              [ORG_A, Y, literal],
            ),
            `${column} = ${literal}`,
          ).rejects.toMatchObject({ code: "23514", constraint });
        }
      }
    } finally {
      await db.query("rollback");
    }
  });
});

describe("work_zone_user_preferences: isolation as ocw_app (D-01, D-08)", () => {
  beforeAll(async () => {
    await db.query(
      `insert into app.work_zone_user_preferences (organization_id, user_id, default_permission_mode, remember_last_mode, last_permission_mode)
       values ($1, $2, 'plan', true, null), ($1, $3, 'auto', false, 'plan'), ($4, $5, 'fullAccess', false, 'auto')`,
      [ORG_A, X, Y, ORG_B, Z],
    );
  });

  it("a member reads exactly their own row", async () => {
    const rows = await asApp(
      ORG_A,
      X,
      async (q) =>
        (await q("select user_id, default_permission_mode from app.work_zone_user_preferences")).rows,
    );
    expect(rows).toEqual([{ user_id: X, default_permission_mode: "plan" }]);
  });

  it("a member cannot update, delete or insert another member's row", async () => {
    expect(
      await asApp(
        ORG_A,
        X,
        async (q) =>
          (
            await q(
              "update app.work_zone_user_preferences set default_permission_mode = 'fullAccess' where user_id = $1",
              [Y],
            )
          ).rowCount,
      ),
    ).toBe(0);
    expect(
      await asApp(
        ORG_A,
        X,
        async (q) => (await q("delete from app.work_zone_user_preferences where user_id = $1", [Y])).rowCount,
      ),
    ).toBe(0);
    await expect(
      asApp(ORG_A, X, (q) =>
        q("insert into app.work_zone_user_preferences (organization_id, user_id) values ($1, $2)", [
          ORG_A,
          Z,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("a session without a user reads nothing; another organization reads none of this one's rows", async () => {
    expect(
      await asApp(
        ORG_A,
        null,
        async (q) => (await q("select count(*)::int as n from app.work_zone_user_preferences")).rows[0].n,
      ),
    ).toBe(0);
    const fromB = await asApp(
      ORG_B,
      Z,
      async (q) => (await q("select organization_id, user_id from app.work_zone_user_preferences")).rows,
    );
    expect(fromB).toEqual([{ organization_id: ORG_B, user_id: Z }]);
    // Organization B's member never sees organization A's rows even naming the user ids.
    expect(
      await asApp(
        ORG_B,
        X,
        async (q) =>
          (
            await q(
              "select count(*)::int as n from app.work_zone_user_preferences where organization_id = $1",
              [ORG_A],
            )
          ).rows[0].n,
      ),
    ).toBe(0);
    const stored = await db.query("select count(*)::int as n from app.work_zone_user_preferences");
    expect(stored.rows[0].n).toBe(3);
  });

  it("carries tenant_isolation and a RESTRICTIVE personal_owner_only, forced, and the app role may not TRUNCATE it", async () => {
    const policies = await db.query(
      `select policyname, permissive, cmd from pg_policies
        where schemaname = 'app' and tablename = 'work_zone_user_preferences' order by policyname`,
    );
    expect(policies.rows).toEqual([
      { policyname: "personal_owner_only", permissive: "RESTRICTIVE", cmd: "ALL" },
      { policyname: "tenant_isolation", permissive: "PERMISSIVE", cmd: "ALL" },
    ]);
    const rls = await db.query(
      `select c.relrowsecurity as rls, c.relforcerowsecurity as force from pg_class c
         join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'app' and c.relname = 'work_zone_user_preferences'`,
    );
    expect(rls.rows).toEqual([{ rls: true, force: true }]);
    expect(await errorCode(() => asApp(ORG_A, X, (q) => q("truncate app.work_zone_user_preferences")))).toBe(
      "42501",
    );
    const priv = await db.query(
      "select has_table_privilege('ocw_app', 'app.work_zone_user_preferences', 'TRUNCATE') as t",
    );
    expect(priv.rows[0].t).toBe(false);
  });
});
