import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCardKind, NoticeKind } from "@ocw/contracts";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR, runMigrations } from "./migrate";
import { type EmptyTestDatabase, startEmptyTestDatabase } from "./testing";

/**
 * Two branches merged with interleaved timestamps: phases 34/35 (20270102…–20270103…, and the two
 * follow-ups of 20270122… that need its tables) and the reunion-2812 integration
 * (20270110…–20270121…). drizzle's PostgreSQL migrator (1.0.0-rc) applies every local folder whose NAME is not in
 * `drizzle.__drizzle_migrations`, in folder order, whatever the last applied timestamp. A database already at the
 * integration's head therefore runs our older-timestamped folders AFTER the integration's. Every closed list both
 * branches rewrite (`message_cards_kind_check`) must come out complete in either order, and a populated database must
 * upgrade (a narrower ADD CONSTRAINT would reject rows the integration already wrote).
 */

/** The folders of phases 34/35, and the later ones, that an integration-head database has never applied. */
const OURS = [
  "20270102090000_personal_whatsapp",
  "20270102091000_personal_whatsapp_bots_off_backfill",
  "20270102092000_personal_whatsapp_sender_aliases",
  "20270102093000_personal_whatsapp_follow_up_drafts",
  "20270102094000_personal_whatsapp_sync_attempts",
  "20270103090000_person_tour",
  "20270122090000_personal_whatsapp_name_source",
  "20270122091000_personal_whatsapp_previous_name",
  "20270123090000_shared_host_grants",
  "20270124090000_mini_apps_made_by_talking",
  "20270125090000_sidebar_orders",
  "20270126090000_mini_apps_sharing",
  "20270127090000_work_zone_continue",
  "20270128090000_mini_apps_night_review",
  "20270129090000_mini_apps_services",
  "20270130090000_start_check",
  "20270204090000_computer_card",
  "20270205090000_provider_model_lists",
  "20270207100000_personal_whatsapp_anchors",
  "20270208090000_api_connection_size",
  "20270209090000_whatsapp_send_from_chat",
  "20270209100000_personal_whatsapp_undecrypted",
  "20270212090000_work_zone_restart",
  "20270214090000_work_terminals",
  "20270215090000_signin_end_note",
  "20270216090000_busy_sessions_return",
];
const INTEGRATION_HEAD = "20270121090000_settings_proposals";

const passwords = { migrator: randomUUID(), app: randomUUID(), auth: randomUUID() };
let container: EmptyTestDatabase;
let fresh: pg.Pool;
let upgraded: pg.Pool;
let superUpgraded: string;
let migratorUpgraded: string;

function asRole(database: string, user: string, password: string) {
  const url = new URL(container.url("postgres", "postgres", database));
  url.username = user;
  url.password = password;
  return url.href;
}

async function applied(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(
    "select name from drizzle.__drizzle_migrations order by id",
  );
  return rows.map((r) => r.name);
}

/** Every constraint and column of the `app` and `auth` schemas, as text: two schemas are equal iff these are. */
async function shape(pool: pg.Pool): Promise<string[]> {
  const constraints = await pool.query<{ s: string }>(
    `select conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) as s
       from pg_constraint where connamespace in ('app'::regnamespace, 'auth'::regnamespace)`,
  );
  const columns = await pool.query<{ s: string }>(
    `select table_schema || '.' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable
              || ' ' || coalesce(column_default, '') as s
       from information_schema.columns where table_schema in ('app', 'auth')`,
  );
  return [...constraints.rows, ...columns.rows].map((r) => r.s).sort();
}

async function literals(pool: pg.Pool, table: string, constraint: string): Promise<string[]> {
  const res = await pool.query<{ def: string }>(
    "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1::regclass and conname = $2",
    [table, constraint],
  );
  expect(res.rows, `${table}.${constraint} exists`).toHaveLength(1);
  return [...new Set([...(res.rows[0]?.def ?? "").matchAll(/'([^']*)'/g)].map((m) => m[1] as string))].sort();
}

beforeAll(async () => {
  container = await startEmptyTestDatabase();
  const freshDb = container.database;
  const upgradedDb = await container.createExtraDatabase("order");
  superUpgraded = container.url("postgres", "postgres", upgradedDb);
  migratorUpgraded = asRole(upgradedDb, "ocw_migrator", passwords.migrator);

  // Fresh install: every folder in order, then post-migrate.
  await runMigrations({
    superuserUrl: container.url("postgres", "postgres", freshDb),
    migratorUrl: asRole(freshDb, "ocw_migrator", passwords.migrator),
    passwords,
    log: () => {},
  });
  fresh = new pg.Pool({ connectionString: asRole(freshDb, "ocw_migrator", passwords.migrator), max: 1 });
  upgraded = new pg.Pool({ connectionString: migratorUpgraded, max: 1 });
}, 600_000);

afterAll(async () => {
  await fresh?.end();
  await upgraded?.end();
  await container?.stop();
});

describe("a database at the integration head, then phases 34/35", () => {
  it("drizzle runs the never-applied older folders after the newer ones, and the populated upgrade succeeds", async () => {
    using head = mkdtempDisposableSync(join(tmpdir(), "ocw-order-"));
    for (const entry of readdirSync(MIGRATIONS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || OURS.includes(entry.name)) continue;
      mkdirSync(join(head.path, entry.name));
      copyFileSync(
        join(MIGRATIONS_DIR, entry.name, "migration.sql"),
        join(head.path, entry.name, "migration.sql"),
      );
    }
    await bootstrapRoles(superUpgraded, passwords);
    await migrate(drizzle({ client: upgraded }), { migrationsFolder: head.path });
    const atHead = await applied(upgraded);
    expect(atHead.at(-1)).toBe(INTEGRATION_HEAD);
    expect(atHead.filter((n) => OURS.includes(n))).toEqual([]);

    // The integration already wrote its new card kinds (foreign keys and triggers off: only the kind check matters).
    const su = new pg.Client({ connectionString: superUpgraded });
    await su.connect();
    try {
      await su.query("set session_replication_role = replica");
      for (const kind of ["person_request", "person_trust"])
        await su.query(
          `insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, status, platform_owned)
           values ($1, $2, $3, $4, $5, 'Card', 'info', true)`,
          [randomUUID(), randomUUID(), randomUUID(), randomUUID(), kind],
        );
    } finally {
      await su.end();
    }

    await runMigrations({
      superuserUrl: superUpgraded,
      migratorUrl: migratorUpgraded,
      passwords,
      log: () => {},
    });
    const after = await applied(upgraded);
    // Applied by name, after the integration's head: the migrator never skips an older unseen folder.
    expect(after.slice(atHead.length)).toEqual(OURS);
    expect(await applied(fresh)).toEqual([...after].sort());
  }, 600_000);

  it("ends with every shared closed list complete, equal to the contracts", async () => {
    for (const pool of [fresh, upgraded]) {
      expect(await literals(pool, "app.message_cards", "message_cards_kind_check")).toEqual(
        [...AgentCardKind.options].sort(),
      );
      expect(await literals(pool, "app.notices", "notices_kind_check")).toEqual(
        [...NoticeKind.options].sort(),
      );
    }
  });

  it("ends with the same constraints and columns as a fresh install", async () => {
    expect(await shape(upgraded)).toEqual(await shape(fresh));
  });
});
