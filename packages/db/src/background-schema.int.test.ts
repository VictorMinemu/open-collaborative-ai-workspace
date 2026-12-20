import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase;
let app: TenantDb;
let su: pg.Client;
const org = randomUUID(),
  other = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID(),
  admin = randomUUID(),
  bot = randomUUID();
const as = (userId: string | null, organizationId: string = org) => ({ organizationId, userId });
beforeAll(async () => {
  db = await startTestDatabase();
  app = createTenantDb(db.appUrl);
  su = new pg.Client({ connectionString: db.superuserUrl });
  await su.connect();
  for (const o of [org, other])
    await su.query("insert into auth.organization (id,name,slug) values ($1,'Fixture',$2)", [
      o,
      `fixture-${o}`,
    ]);
  for (const user of [owner, peer, admin]) {
    await su.query("insert into auth.user (id,name,email) values ($1,'Fixture',$2)", [
      user,
      `${user}@test.invalid`,
    ]);
    for (const o of [org, other])
      await su.query(
        "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Member',$3)",
        [o, user, user === admin ? "admin" : "standard"],
      );
  }
  await su.query(
    "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,scope,owner_user_id,status) values ($1,$2,'Nova','nova','test','mock','mock-1','personal',$3,'ready')",
    [bot, org, owner],
  );
});
afterAll(async () => {
  await su?.end();
  await app?.close();
  await db?.stop();
});

it("upgrades with no enrollment and enforces owner, tenant, actor and daily balance checks", async () => {
  const view = async (user: string | null, o = org) =>
    app.withTenant(as(user, o), async (tx) => (await tx.execute(sql`select * from app.pulse_limits`)).rows);
  expect(await view(owner)).toEqual([]);
  const save = (amount: number, who = owner) =>
    app.withTenant(as(who), (tx) =>
      tx.execute(
        sql`insert into app.pulse_limits(organization_id,user_id,daily_micros) values (${org},${owner},${amount})`,
      ),
    );
  await expect(save(-1)).rejects.toThrow();
  await expect(save(10, peer)).rejects.toThrow();
  await save(100);
  await expect(save(10)).rejects.toThrow();
  expect(await view(owner)).toHaveLength(1);
  for (const u of [admin, peer, null]) expect(await view(u)).toEqual([]);
  expect(await view(owner, other)).toEqual([]);
  const insert = async (o: string, u: string) =>
    app.withTenant(as(u, o), (tx) =>
      tx.execute(
        sql`insert into app.pulse_enrollments(organization_id,user_id,agent_id,settings,enabled,next_due_at) values (${o},${u},${bot},'{"start":"09:00","end":"17:00","days":[1],"timeZone":"UTC","intervalMinutes":60}',true,now()) returning id`,
      ),
    );
  await expect(insert(other, owner)).rejects.toThrow();
  await expect(insert(org, peer)).rejects.toThrow();
  await su.query("update app.agents set scope='team' where id=$1", [bot]);
  await expect(insert(org, owner)).rejects.toThrow();
  await su.query("update app.agents set scope='personal' where id=$1", [bot]);
  const id = (await insert(org, owner)).rows[0]?.id as string;
  const scan = (u: string | null, o = org) =>
    app.withTenant(
      as(u, o),
      async (tx) => (await tx.execute(sql`select * from app.background_actor('pulse',${id})`)).rows,
    );
  expect(await scan(null)).toEqual([{ user_id: owner, agent_id: bot }]);
  expect(await scan(null, other)).toEqual([]);
  for (const u of [owner, peer, admin]) expect(await scan(u)).toEqual([]);
  const due = await app.pool.query("select * from app.background_due(100,now())");
  expect(due.rows).toEqual([{ id, organization_id: org, kind: "pulse" }]);
  await su.query("update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2", [
    org,
    owner,
  ]);
  expect(await scan(null)).toEqual([]);
  expect(await view(owner)).toEqual([]);
});
