import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { seedMiniAppTables, seedMiniAppTenant } from "./mini-app-fixture";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase, dbm: pg.Client, app: pg.Client;
const a = randomUUID(),
  b = randomUUID(),
  owner = randomUUID(),
  other = randomUUID();
beforeAll(async () => {
  db = await startTestDatabase();
  dbm = new pg.Client(db.migratorUrl);
  app = new pg.Client(db.appUrl);
  await Promise.all([dbm.connect(), app.connect()]);
  await seedMiniAppTenant(dbm, a, owner);
  await seedMiniAppTenant(dbm, b, other);
});
afterAll(async () => {
  await Promise.all([app?.end(), dbm?.end()]);
  await db?.stop();
});

it("pairs every mini app child with its actual organization, app, collection, generation and owner", async () => {
  const f = await seedMiniAppTables(dbm, a, owner);
  const g = await seedMiniAppTables(dbm, a, owner);
  const h = await seedMiniAppTables(dbm, b, other);
  await app.query("select set_config('app.organization_id',$1,false),set_config('app.user_id',$2,false)", [
    a,
    owner,
  ]);
  expect(
    (await app.query("select app_id from app.mini_app_heads order by app_id")).rows.map((r) => r.app_id),
  ).toEqual([f.app, g.app].sort());
  for (const id of [g.collection, h.collection]) {
    await expect(
      dbm.query(
        "insert into app.mini_app_documents(organization_id,app_id,collection_id,author_id,body,bytes) values($1,$2,$3,$4,'{}',2)",
        [a, f.app, id, owner],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  }
  await expect(
    dbm.query("update app.mini_app_heads set generation=3 where app_id=$1", [f.app]),
  ).rejects.toThrow();
  await expect(
    dbm.query("update app.mini_app_heads set release_id=$1 where app_id=$2", [g.release, f.app]),
  ).rejects.toThrow();
  await expect(
    dbm.query(
      "update app.mini_app_mounts set handle_hash=(select handle_hash from app.mini_app_mounts where app_id=$1) where app_id=$2",
      [g.app, f.app],
    ),
  ).rejects.toThrow();
  await expect(
    dbm.query(
      "insert into app.mini_app_versions(organization_id,app_id,author_id,stage_id,digest,source_hash,schema_hash,binding_hash,manifest,view,bytes) select organization_id,app_id,author_id,stage_id,digest,source_hash,schema_hash,binding_hash,manifest,view,bytes from app.mini_app_versions where app_id=$1",
      [f.app],
    ),
  ).rejects.toMatchObject({ code: "23505" });
});

it("freezes each mount's effective board rights and has one deployment epoch inaccessible to members", async () => {
  const f = await seedMiniAppTables(dbm, a, owner);
  const { rows } = await dbm.query("select board_rights from app.mini_app_mounts where app_id=$1", [f.app]);
  expect(rows[0]?.board_rights).toEqual([]);
  await expect(
    dbm.query("update app.mini_app_mounts set board_rights=$1::jsonb where app_id=$2", [
      JSON.stringify([{ channelId: randomUUID(), write: true }]),
      f.app,
    ]),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(app.query("select * from app.mini_app_policies")).rejects.toMatchObject({ code: "42501" });
  await expect(
    dbm.query(
      "insert into app.mini_app_policies(singleton,policy_hash,enabled) values(true,repeat('b',64),true)",
    ),
  ).rejects.toMatchObject({ code: "23505" });
  expect((await dbm.query("select count(*)::int as n from app.mini_app_policies")).rows[0].n).toBe(1);
});
