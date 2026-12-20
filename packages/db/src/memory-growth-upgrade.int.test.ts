import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR } from "./migrate";
import { POSTGRES_TEST_IMAGE } from "./testing";

it("upgrades a 07.28 store without rewriting legacy notes or enrolling the member", async () => {
  const folders = readdirSync(MIGRATIONS_DIR)
    .filter((n) => /^\d{14}_/u.test(n))
    .sort();
  const growth = "20261212185519_memory_growth",
    previous = "20261212185518_search";
  const snapshot = (name: string) =>
    JSON.parse(readFileSync(join(MIGRATIONS_DIR, name, "snapshot.json"), "utf8"));
  expect(folders[folders.indexOf(previous) + 1]).toBe(growth);
  expect(snapshot(growth).prevIds).toEqual([snapshot(previous).id]);
  const pg18 = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
    .withDatabase("ocw")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();
  const admin = new pg.Client({ connectionString: pg18.getConnectionUri() });
  const credentials = { app: "test-app", auth: "test-auth", migrator: "test-migrator" };
  try {
    await admin.connect();
    await bootstrapRoles(pg18.getConnectionUri(), credentials);
    await admin.query("set role ocw_migrator");
    const apply = async (name: string) => {
      const sql = readFileSync(join(MIGRATIONS_DIR, name, "migration.sql"), "utf8");
      for (const statement of sql.split("--> statement-breakpoint")) await admin.query(statement);
    };
    for (const name of folders.slice(0, folders.indexOf(growth))) await apply(name);
    const org = randomUUID(),
      scope = randomUUID();
    await admin.query("insert into auth.organization (id,name,slug) values ($1,'Test','demo')", [org]);
    await admin.query("insert into app.memory_scopes(id,organization_id,kind) values($1,$2,'org')", [
      scope,
      org,
    ]);
    const notes = [
      ["MEMORY.md", "🧭".repeat(2200)],
      ["INDEX.md", "Manual index\r\n"],
      ["people/Robin.md", "Legacy note\n"],
    ];
    for (const [path, content] of notes)
      await admin.query(
        "insert into app.memory_files(organization_id,scope_id,path,content,bytes,updated_by_kind) values ($1,$2,$3,$4,octet_length($4::text),'user')",
        [org, scope, path, content],
      );
    await apply(growth);
    const files = await admin.query("select path,content,version from app.memory_files");
    expect(files.rows).toEqual(
      expect.arrayContaining(notes.map(([path, content]) => ({ path, content, version: 1 }))),
    );
    expect((await admin.query("select * from app.memory_growth_settings")).rowCount).toBe(0);
  } finally {
    await admin.end();
    await pg18.stop();
  }
});
