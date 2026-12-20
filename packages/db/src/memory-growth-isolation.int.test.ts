import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase;
let admin: pg.Client;
let tenant: TenantDb;
const org = randomUUID(),
  other = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID(),
  reviewer = randomUUID(),
  bot = randomUUID(),
  alternate = randomUUID(),
  teamSkill = randomUUID();
beforeAll(async () => {
  db = await startTestDatabase();
  admin = new pg.Client({ connectionString: db.migratorUrl });
  await admin.connect();
  tenant = createTenantDb(db.appUrl);
  for (const id of [org, other])
    await admin.query("insert into auth.organization(id,name,slug) values ($1,'Acme',$2)", [id, id]);
  for (const id of [owner, peer, reviewer]) {
    await admin.query("insert into auth.user(id,name,email) values ($1,'Person',$2)", [
      id,
      `${id}@example.test`,
    ]);
    await admin.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Person',$3)",
      [org, id, id === reviewer ? "admin" : "standard"],
    );
  }
  for (const id of [bot, alternate])
    await admin.query(
      "insert into app.agents(id,organization_id,owner_user_id,scope,status,name,username,instructions,model_provider,model_id) values ($1,$2,$3,'personal','ready','Agent',$4,'x','mock','test')",
      [id, org, id === bot ? owner : peer, id === bot ? "first" : "second"],
    );
  await admin.query(
    "insert into app.skills(id,organization_id,owner_user_id,scope,name,title) values ($1,$2,$3,'org','summarize','Summarize')",
    [teamSkill, org, owner],
  );
});
afterAll(async () => {
  await tenant?.close();
  await admin?.end();
  await db?.stop();
});
const runAs = (userId: string | null, query: ReturnType<typeof sql>, organizationId: string = org) =>
  tenant.withTenant({ organizationId, userId }, (tx) => tx.execute(query));
it("denies even administrators, other agents, user-less requests and mixed foreign keys", async () => {
  const insert = (agent: string) =>
    sql`insert into app.memory_growth_settings(organization_id,owner_user_id,agent_id) values(${org},${owner},${agent})`;
  await runAs(owner, insert(bot));
  const read = sql`select * from app.memory_growth_settings`;
  expect((await runAs(owner, read)).rows).toHaveLength(1);
  for (const person of [peer, reviewer, null]) expect((await runAs(person, read)).rows).toHaveLength(0);
  expect((await runAs(owner, read, other)).rows).toHaveLength(0);
  expect((await tenant.pool.query("select * from app.memory_growth_settings")).rows).toHaveLength(0);
  await expect(runAs(owner, insert(alternate))).rejects.toThrow();
  await expect(runAs(peer, insert(alternate))).rejects.toThrow();
  await expect(runAs(owner, insert(bot), other)).rejects.toThrow();
  await expect(
    runAs(
      owner,
      sql`update app.memory_growth_settings set enabled=true,memory=true,enrolled_at=now(),next_run=now(),model='{"backend":"org_key","provider":"openai","modelId":"test"}'`,
    ),
  ).rejects.toThrow();
});
it("only the global scheduler can discover ids of due reviews", async () => {
  await runAs(
    owner,
    sql`update app.memory_growth_settings set enabled=true,memory=true,enrolled_at=now()-interval '2 days',next_run=now()-interval '1 day',model='{"backend":"mock","provider":"mock","modelId":"test"}'`,
  );
  const found = await tenant.pool.query("select * from app.memory_growth_due(1000,now())");
  expect(found.rows).toEqual([{ organization_id: org, owner_user_id: owner, agent_id: bot }]);
  expect((await runAs(owner, sql`select * from app.memory_growth_due(100,now())`)).rows).toEqual([]);
  expect((await runAs(null, sql`select * from app.memory_growth_due(100,now())`)).rows).toEqual([]);
});
it("revoking the maintainer also revokes example visibility", async () => {
  await runAs(
    owner,
    sql`insert into app.skill_growth_examples(organization_id,skill_id,author_user_id,revision,examples) values(${org},${teamSkill},${owner},1,'[]')`,
  );
  const read = sql`select * from app.skill_growth_examples`;
  expect((await runAs(reviewer, read)).rows).toHaveLength(1);
  expect((await runAs(peer, read)).rows).toHaveLength(0);
  await admin.query("update app.org_members set role='standard' where user_id=$1", [reviewer]);
  expect((await runAs(reviewer, read)).rows).toHaveLength(0);
  expect((await runAs(owner, read, other)).rows).toHaveLength(0);
});
it("binds immutable source and step identities and refuses replay", async () => {
  const run = randomUUID();
  const insert = sql`insert into app.memory_growth_runs(id,organization_id,owner_user_id,agent_id,trigger,revision,window_start,window_end)
   values(${run},${org},${owner},${bot},'nightly',1,'2026-12-11','2026-12-12')`;
  await runAs(owner, insert);
  await expect(runAs(owner, insert)).rejects.toThrow();
  const step = (
    user: string,
    agent: string,
  ) => sql`insert into app.memory_growth_steps(organization_id,owner_user_id,agent_id,run_id,purpose,day,source_digest,model)
 values(${org},${user},${agent},${run},'style',current_date,repeat('a',64),'{"backend":"mock","provider":"mock","modelId":"test"}')`;
  await expect(runAs(peer, step(peer, alternate))).rejects.toThrow();
  await runAs(owner, step(owner, bot));
  await expect(runAs(owner, step(owner, bot))).rejects.toThrow();
  expect((await runAs(peer, sql`select * from app.memory_growth_steps`)).rows).toEqual([]);
  await runAs(owner, sql`update app.memory_growth_steps set state='dispatching'`);
  await expect(runAs(owner, sql`update app.memory_growth_steps set state='reserved'`)).rejects.toThrow();
  await expect(runAs(owner, sql`update app.memory_growth_steps set purpose='private'`)).rejects.toThrow();
});
