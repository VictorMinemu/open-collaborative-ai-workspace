import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR, runMigrations } from "./migrate";
import { POSTGRES_TEST_IMAGE } from "./testing";

it("upgrades the predecessor, preserving preferences and enforcing the assignment notice shape and mute", async () => {
  const dirs = readdirSync(MIGRATIONS_DIR)
    .filter((d) => /^\d{14}_/.test(d))
    .sort();
  const target = "20261216073400_messaging";
  expect(dirs.filter((d) => d.endsWith("_messaging"))).toEqual([target]);
  const db = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
    .withDatabase("ocw")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();
  const passwords = { migrator: randomUUID(), auth: randomUUID(), app: randomUUID() };
  const superuserUrl = db.getConnectionUri();
  const migratorUrl = new URL(superuserUrl);
  migratorUrl.username = "ocw_migrator";
  migratorUrl.password = passwords.migrator;
  const pool = new pg.Pool({ connectionString: String(migratorUrl), max: 1 });
  const tmp = mkdtempSync(join(tmpdir(), "ocw-msg-upgrade-"));
  const org = randomUUID(),
    user = randomUUID();
  try {
    await bootstrapRoles(superuserUrl, passwords);
    for (const d of dirs.filter((d) => d < target)) symlinkSync(join(MIGRATIONS_DIR, d), join(tmp, d));
    await migrate(drizzle({ client: pool }), { migrationsFolder: tmp });
    await pool.query("insert into auth.organization(id,name,slug) values ($1,'Fixture',$2)", [org, org]);
    await pool.query("insert into auth.user(id,name,email) values($1,'Test','owner@example.test')", [user]);
    await pool.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Reader','admin')",
      [org, user],
    );
    await pool.query(
      "insert into app.person_preferences(organization_id,user_id,digest_enabled) values ($1,$2,true)",
      [org, user],
    );
    const args = { superuserUrl, passwords, migratorUrl: String(migratorUrl), log: () => {} };
    await runMigrations(args);
    await runMigrations(args);

    const notice = async (kind: string, id: string | null) => {
      await pool.query("select set_config('app.organization_id',$1,false)", [org]);
      return pool.query(
        "select * from app.insert_notice($1,'messaging.assigned','system',null,null,null,'Inbox',null,$2,null,$3,null)",
        [user, kind, id],
      );
    };
    expect((await notice("messaging_thread", randomUUID())).rows[0]?.silent).toBe(true);
    expect((await notice("messaging_queue", null)).rowCount).toBe(1);
    await expect(notice("messaging_queue", randomUUID())).rejects.toThrow(/notices_link_check/);
    await expect(notice("messaging_thread", null)).rejects.toThrow(/notices_link_check/);
    await pool.query(
      "insert into app.notice_mutes(organization_id,user_id,kind) values($1,$2,'messaging.assigned')",
      [org, user],
    );
    expect((await notice("messaging_queue", null)).rowCount).toBe(0);
  } finally {
    await pool.end();
    await db.stop();
    for (const d of readdirSync(tmp)) unlinkSync(join(tmp, d));
    rmdirSync(tmp);
  }
}, 180000);
