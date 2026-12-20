import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { seedMiniAppTables, seedMiniAppTenant } from "./mini-app-fixture";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase, m: pg.Client, app: pg.Client;
const org = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID(),
  admin = randomUUID();
const as = async (user: string) => {
  await app.query("select set_config('app.organization_id',$1,false),set_config('app.user_id',$2,false)", [
    org,
    user,
  ]);
};
beforeAll(async () => {
  db = await startTestDatabase();
  m = new pg.Client(db.migratorUrl);
  app = new pg.Client(db.appUrl);
  await Promise.all([m.connect(), app.connect()]);
  await seedMiniAppTenant(m, org, owner);
  for (const id of [peer, admin]) {
    await m.query("insert into auth.user(id,name,email) values($1,'Member',$2)", [id, id + "@example.test"]);
    await m.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values($1,$2,'Member',$3)",
      [org, id, id === admin ? "admin" : "standard"],
    );
  }
});
afterAll(async () => {
  await Promise.all([app?.end(), m?.end()]);
  await db?.stop();
});

it("enforces personal ownership, active membership, approved rights and immutable history with the application role", async () => {
  const f = await seedMiniAppTables(m, org, owner);
  for (const id of [peer, admin, ""]) {
    await as(id);
    for (const table of [
      "mini_app_documents",
      "mini_app_drafts",
      "mini_app_stages",
      "mini_app_mounts",
      "mini_app_cursors",
      "mini_app_receipts",
      "mini_app_retained",
      "mini_app_submissions",
    ]) {
      expect((await app.query("select * from app." + table)).rows, table).toHaveLength(0);
    }
  }
  await as(owner);
  expect((await app.query("select * from app.mini_app_documents")).rowCount).toBe(1);
  await expect(
    app.query("update app.mini_app_documents set author_id=$1,version=version+1", [peer]),
  ).rejects.toThrow();
  await expect(
    app.query(
      "insert into app.mini_app_documents(organization_id,app_id,collection_id,author_id,body,bytes) values($1,$2,$3,$4,'{}',2)",
      [org, f.app, f.collection, peer],
    ),
  ).rejects.toThrow();
  await expect(app.query("update app.mini_app_documents set body='{}'")).rejects.toThrow();
  for (const table of ["mini_app_versions", "mini_app_releases", "mini_app_retained"]) {
    await expect(app.query("update app." + table + " set organization_id=organization_id")).rejects.toThrow(
      /permission denied/,
    );
    await expect(app.query("delete from app." + table)).rejects.toThrow(/permission denied/);
  }
  await m.query("update app.org_members set deactivated_at=now() where user_id=$1", [owner]);
  expect((await app.query("select * from app.mini_app_documents")).rowCount).toBe(0);
  expect((await app.query("select * from app.mini_app_drafts")).rowCount).toBe(0);
});
