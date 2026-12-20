import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";
import { privateTables, seedChmu } from "./testing-chmu";

let db: TestDatabase;
let c: pg.Client, app: pg.Client;
const a = randomUUID(),
  b = randomUUID(),
  me = randomUUID(),
  other = randomUUID(),
  admin = randomUUID();
beforeAll(async () => {
  db = await startTestDatabase();
  c = new pg.Client({ connectionString: db.migratorUrl });
  app = new pg.Client({ connectionString: db.appUrl });
  await c.connect();
  await app.connect();
  for (const [org, user] of [
    [a, me],
    [b, other],
    [a, admin],
  ] as const) {
    if (user !== admin)
      await c.query("insert into auth.organization(id,name,slug) values($1,'Test',$2)", [org, org]);
    await c.query("insert into auth.user(id,name,email) values($1,'Test',$2)", [
      user,
      `${user}@example.test`,
    ]);
    await c.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Test',$3)",
      [org, user, user === admin ? "admin" : "standard"],
    );
    if (user !== admin) await seedChmu(c, org, user);
  }
});
afterAll(async () => {
  await app?.end();
  await c?.end();
  await db?.stop();
});
it.each(privateTables)("requires both current owner and tenant on %s", async (table) => {
  for (const [org, user, n] of [
    [a, me, 1],
    [b, other, 1],
    [a, admin, 0],
    [a, "", 0],
    [b, me, 0],
    [a, other, 0],
  ] as const) {
    await app.query("begin");
    try {
      await app.query("select set_config('app.organization_id',$1,true),set_config('app.user_id',$2,true)", [
        org,
        user,
      ]);
      expect((await app.query(`select owner_user_id from ${table}`)).rows).toEqual(
        n ? [{ owner_user_id: user }] : [],
      );
      if (!n)
        expect(
          (await app.query(`select owner_user_id from ${table} where owner_user_id=$1`, [me])).rows,
        ).toEqual([]);
      if (n && table === "app.private_sessions")
        await expect(app.query(`update ${table} set owner_user_id=$1`, [admin])).rejects.toThrow();
    } finally {
      await app.query("rollback");
    }
  }
});
