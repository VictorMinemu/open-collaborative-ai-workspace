import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * ADR-0159: a person's sidebar (open sections, groups of chats, its order: ADR-0170). A fresh database with every migration and post-migrate
 * applied: the checks and keys as the migrator, then as `ocw_app` the tenant policy, the RESTRICTIVE
 * `personal_owner_only` policy (a person reads and writes only their own rows, inside their own organization) and the
 * TRUNCATE revoke, on each table.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = pg.Client["query"];

const TABLES = ["sidebar_sections", "sidebar_groups", "sidebar_group_items", "sidebar_orders"] as const;
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const X = randomUUID();
const Y = randomUUID();
const GROUP_X = randomUUID();
const GROUP_Y = randomUUID();
const GROUP_XB = randomUUID();
const CHAT_A = randomUUID();
const CHAT_B = randomUUID();

async function seed(org: string, user: string, group: string, chat: string) {
  await db.query(
    "insert into app.sidebar_sections (organization_id, user_id, key, open) values ($1, $2, 'wz:personal', true)",
    [org, user],
  );
  await db.query(
    "insert into app.sidebar_groups (id, organization_id, user_id, area, name, position) values ($1, $2, $3, 'chats', 'Clients', 0)",
    [group, org, user],
  );
  await db.query(
    "insert into app.sidebar_group_items (organization_id, user_id, conversation_id, group_id) values ($1, $2, $3, $4)",
    [org, user, chat, group],
  );
  await db.query(
    "insert into app.sidebar_orders (organization_id, user_id, key, items) values ($1, $2, 'wz:sections', '{personal}')",
    [org, user],
  );
}

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  for (const [org, chat] of [
    [ORG_A, CHAT_A],
    [ORG_B, CHAT_B],
  ]) {
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
    await db.query(
      "insert into app.conversations (id, organization_id, kind, name, visibility) values ($1, $2, 'channel', 'general', 'public')",
      [chat, org],
    );
  }
  for (const user of [X, Y]) {
    await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [
      user,
      `${user}@side.test`,
    ]);
  }
  await seed(ORG_A, X, GROUP_X, CHAT_A);
  await seed(ORG_A, Y, GROUP_Y, CHAT_A);
  await seed(ORG_B, X, GROUP_XB, CHAT_B);
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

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

/** Runs one statement as the migrator and undoes it. */
async function tried(sql: string, params: unknown[]) {
  await db.query("begin");
  try {
    return await db.query(sql, params);
  } finally {
    await db.query("rollback");
  }
}

describe("sidebar tables: what they accept", () => {
  it("a section key is a fixed word or a stable id, never a name", async () => {
    const insert =
      "insert into app.sidebar_sections (organization_id, user_id, key, open) values ($1, $2, $3, true)";
    for (const key of ["wz:settled", `wz:project:${randomUUID()}`, `group:${GROUP_X}`]) {
      await expect(tried(insert, [ORG_A, X, key]), key).resolves.toMatchObject({ rowCount: 1 });
    }
    for (const key of ["wz:unit:Finance", "Clients", ""]) {
      await expect(tried(insert, [ORG_A, X, key]), key).rejects.toMatchObject({
        code: "23514",
        constraint: "sidebar_sections_key_ck",
      });
    }
  });

  it("a group has a name and names an agent only in the agent area", async () => {
    const insert =
      "insert into app.sidebar_groups (organization_id, user_id, area, name, position) values ($1, $2, $3, $4, 1)";
    await expect(tried(insert, [ORG_A, X, "chats", ""])).rejects.toMatchObject({
      constraint: "sidebar_groups_name_ck",
    });
    await expect(tried(insert, [ORG_A, X, "chats", "n".repeat(61)])).rejects.toMatchObject({
      constraint: "sidebar_groups_name_ck",
    });
    await expect(tried(insert, [ORG_A, X, "agent", "Work"])).rejects.toMatchObject({
      constraint: "sidebar_groups_agent_ck",
    });
  });

  it("an order names a list and its items by fixed words or stable ids, within its limit", async () => {
    const insert =
      "insert into app.sidebar_orders (organization_id, user_id, key, items) values ($1, $2, $3, $4)";
    const key = `wz:project:${randomUUID()}`;
    const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
    for (const items of [ids(1), ids(500), ["personal", randomUUID()]]) {
      await expect(tried(insert, [ORG_A, X, key, items])).resolves.toMatchObject({ rowCount: 1 });
    }
    await expect(tried(insert, [ORG_A, X, "wz:unit:Finance", ids(1)])).rejects.toMatchObject({
      code: "23514",
      constraint: "sidebar_orders_key_ck",
    });
    for (const items of [[], ids(501), ["Finance"], [`${randomUUID()},x`], [null], [randomUUID(), null]]) {
      await expect(tried(insert, [ORG_A, X, key, items]), JSON.stringify(items)).rejects.toMatchObject({
        code: "23514",
        constraint: "sidebar_orders_items_ck",
      });
    }
  });

  it("a chat sits in one group of the same person and organization", async () => {
    const insert =
      "insert into app.sidebar_group_items (organization_id, user_id, conversation_id, group_id) values ($1, $2, $3, $4)";
    await expect(tried(insert, [ORG_A, X, CHAT_A, GROUP_X])).rejects.toMatchObject({ code: "23505" });
    for (const group of [GROUP_Y, GROUP_XB]) {
      await expect(tried(insert, [ORG_A, X, CHAT_B, group])).rejects.toMatchObject({
        code: "23503",
        constraint: "sidebar_group_items_group_fk",
      });
    }
  });

  it("deleting a group takes its places and leaves the chat; deleting a chat takes its places", async () => {
    await db.query("begin");
    try {
      await db.query("delete from app.sidebar_groups where id = $1", [GROUP_X]);
      const left = await db.query("select user_id from app.sidebar_group_items where organization_id = $1", [
        ORG_A,
      ]);
      expect(left.rows).toEqual([{ user_id: Y }]);
      expect((await db.query("select 1 from app.conversations where id = $1", [CHAT_A])).rowCount).toBe(1);
      await db.query("delete from app.conversations where id = $1", [CHAT_A]);
      expect(
        (await db.query("select 1 from app.sidebar_group_items where organization_id = $1", [ORG_A]))
          .rowCount,
      ).toBe(0);
    } finally {
      await db.query("rollback");
    }
  });
});

describe.each(TABLES)("%s: isolation as ocw_app", (table) => {
  it("a person reads only their own rows, in their own organization", async () => {
    const own = await asApp(
      ORG_A,
      X,
      async (q) => (await q(`select organization_id, user_id from app.${table}`)).rows,
    );
    expect(own).toEqual([{ organization_id: ORG_A, user_id: X }]);
    // The same person in their other organization: none of organization A's rows, even asked for by id.
    const other = await asApp(
      ORG_B,
      X,
      async (q) => (await q(`select 1 from app.${table} where organization_id = $1`, [ORG_A])).rowCount,
    );
    expect(other).toBe(0);
    const nobody = await asApp(ORG_A, null, async (q) => (await q(`select 1 from app.${table}`)).rowCount);
    expect(nobody).toBe(0);
  });

  it("a person cannot change, delete or hand over a row to someone else", async () => {
    const changed = await asApp(ORG_A, X, async (q) => [
      (await q(`update app.${table} set organization_id = organization_id where user_id = $1`, [Y])).rowCount,
      (await q(`delete from app.${table} where user_id = $1`, [Y])).rowCount,
    ]);
    expect(changed).toEqual([0, 0]);
    await expect(asApp(ORG_A, X, (q) => q(`update app.${table} set user_id = $1`, [Y]))).rejects.toThrow(
      /row-level security/,
    );
    await expect(
      asApp(ORG_A, X, (q) => q(`update app.${table} set organization_id = $1`, [ORG_B])),
    ).rejects.toThrow(/row-level security/);
  });

  it("carries both policies, forced, and the app role may not TRUNCATE it", async () => {
    const policies = await db.query(
      "select policyname, permissive, cmd from pg_policies where schemaname = 'app' and tablename = $1 order by 1",
      [table],
    );
    expect(policies.rows).toEqual([
      { policyname: "personal_owner_only", permissive: "RESTRICTIVE", cmd: "ALL" },
      { policyname: "tenant_isolation", permissive: "PERMISSIVE", cmd: "ALL" },
    ]);
    const rls = await db.query(
      "select relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = $1::regclass",
      [`app.${table}`],
    );
    expect(rls.rows).toEqual([{ rls: true, force: true }]);
    const priv = await db.query("select has_table_privilege('ocw_app', $1, 'TRUNCATE') as t", [
      `app.${table}`,
    ]);
    expect(priv.rows[0].t).toBe(false);
  });
});
