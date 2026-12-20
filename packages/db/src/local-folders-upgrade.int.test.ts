import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { MIGRATIONS_DIR } from "./migrate";
import { startTestDatabase } from "./testing";

it("applies the generated addition to a populated predecessor and replays post-migrate", async () => {
  const dirs = readdirSync(MIGRATIONS_DIR)
    .filter((p) => /^\d{14}_/.test(p))
    .sort();
  const leaf = dirs.findIndex((d) => d.endsWith("_local_folders"));
  expect(leaf).toBeGreaterThan(0);
  const snap = (i: number) =>
    JSON.parse(readFileSync(join(MIGRATIONS_DIR, dirs[i]!, "snapshot.json"), "utf8"));
  expect(snap(leaf).prevIds).toEqual([snap(leaf - 1).id]);
  const t = await startTestDatabase();
  const root = new pg.Client({ connectionString: t.superuserUrl });
  let db: pg.Client | undefined;
  try {
    await root.connect();
    await root.query("create database folder_upgrade owner ocw_migrator");
    const url = new URL(t.superuserUrl);
    url.pathname = "/folder_upgrade";
    const bootstrap = new pg.Client({ connectionString: url.toString() });
    await bootstrap.connect();
    try {
      await bootstrap.query("create extension if not exists vector with schema public");
    } finally {
      await bootstrap.end();
    }
    const target = new URL(t.migratorUrl);
    target.pathname = "/folder_upgrade";
    db = new pg.Client({ connectionString: target.toString() });
    await db.connect();
    const predecessor = mkdtempSync(join(tmpdir(), "ocw-db-"));
    try {
      for (const dir of dirs.slice(0, leaf)) {
        mkdirSync(join(predecessor, dir));
        copyFileSync(join(MIGRATIONS_DIR, dir, "migration.sql"), join(predecessor, dir, "migration.sql"));
      }
      await migrate(drizzle({ client: db }), { migrationsFolder: predecessor });
    } finally {
      rmSync(predecessor, { recursive: true, force: true });
    }
    const org = randomUUID(),
      device = randomUUID();
    await db.query("insert into auth.organization(id,name,slug) values($1,'Upgrade','upgrade')", [org]);
    await db.query(
      "insert into app.devices(id,organization_id,owner_user_id,name,platform,token_hash) values($1,$2,uuidv7(),'Test','linux','synthetic')",
      [device, org],
    );
    await db.query(
      "insert into app.projects(organization_id,device_id,local_id,name) values($1,$2,'legacy','Legacy')",
      [org, device],
    );
    await migrate(drizzle({ client: db }), { migrationsFolder: MIGRATIONS_DIR });
    const post = readFileSync(join(MIGRATIONS_DIR, "../sql/post-migrate.sql"), "utf8");
    await db.query(post);
    await db.query(post);
    expect((await db.query("select folder_preparation_id from app.projects")).rows).toEqual([
      { folder_preparation_id: null },
    ]);
    expect((await db.query("select count(*)::int as n from app.local_folders")).rows).toEqual([{ n: 0 }]);
  } finally {
    await db?.end();
    await root.end();
    await t.stop();
  }
}, 180_000);
