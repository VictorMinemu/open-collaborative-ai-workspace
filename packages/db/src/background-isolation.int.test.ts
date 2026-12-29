import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";
import { BACKGROUND_TABLES, seedBackground } from "./testing-background";

let tdb: TestDatabase;
let app: TenantDb;
let data: Awaited<ReturnType<typeof seedBackground>>;
let su: pg.Client;
const org = randomUUID(),
  foreign = randomUUID(),
  owner = randomUUID(),
  admin = randomUUID(),
  peer = randomUUID(),
  bot = randomUUID(),
  dm = randomUUID();
beforeAll(async () => {
  tdb = await startTestDatabase();
  app = createTenantDb(tdb.appUrl);
  su = new pg.Client({ connectionString: tdb.superuserUrl });
  await su.connect();
  for (const id of [org, foreign])
    await su.query("insert into auth.organization (id,name,slug) values ($1,'Test',$2)", [
      id,
      `fixture-${id}`,
    ]);
  for (const user of [owner, admin, peer]) {
    await su.query("insert into auth.user(id,name,email) values($1,'Test',$2)", [
      user,
      `${user}@example.test`,
    ]);
    for (const o of [org, foreign])
      await su.query(
        "insert into app.org_members(organization_id,user_id,role,display_name) values ($1,$2,$3,'Test')",
        [o, user, user === admin ? "admin" : "standard"],
      );
  }
  await su.query(
    "insert into app.agents(organization_id,id,owner_user_id,name,username,instructions,scope,model_provider,model_id,status) values($1,$2,$3,'Bot','test','test','personal','mock','mock-1','ready')",
    [org, bot, owner],
  );
  await su.query(
    "insert into app.conversations(organization_id,id,kind,visibility,dm_key) values($1,$2,'dm','private',$3)",
    [org, dm, `agent:${bot}|user:${owner}`],
  );
  data = await seedBackground(su, org, owner, bot, dm);
});
afterAll(async () => {
  await su?.end();
  await app?.close();
  await tdb?.stop();
});
const asOwner = { organizationId: org, userId: owner };

it("gives the active requester every family and gives nobody else a private row, even in a userless worker", async () => {
  for (const table of BACKGROUND_TABLES) {
    const read = (userId: string | null, organizationId: string = org) =>
      app.withTenant(
        { userId, organizationId },
        async (tx) => (await tx.execute(sql`select 1 from ${sql.raw(table)}`)).rows.length,
      );
    expect(await read(owner), table).toBeGreaterThan(0);
    for (const u of [admin, peer, null]) expect(await read(u), table).toBe(0);
    expect(await read(owner, foreign), table).toBe(0);
  }
  for (const userId of [owner, null, admin]) {
    const rows = await app.withTenant({ organizationId: org, userId }, (tx) =>
      tx.execute(sql`select * from app.background_due(100,now()+interval '1 year')`),
    );
    expect(rows.rows).toEqual([]);
  }
  const noLookup = await app.pool.query("select * from app.background_actor('helper',$1)", [data.helper]);
  expect(noLookup.rows).toEqual([]);
});
it("makes revisions immutable, refuses a missing revision and a stale decision, and separates account and attempt identities", async () => {
  const run = (stmt: ReturnType<typeof sql>) => app.withTenant(asOwner, (tx) => tx.execute(stmt));
  await expect(run(sql`update app.follow_up_revisions set terms='{}'`)).rejects.toThrow();
  await expect(run(sql`update app.missions set revision=2,version=2`)).rejects.toThrow();
  expect(
    (await run(sql`update app.missions set version=version+1 where version=2 returning id`)).rows,
  ).toEqual([]);
  await expect(
    run(
      sql`insert into app.background_failures(organization_id,user_id,agent_id,automation_id,run_id,cause) values (${org},${owner},${bot},${data.automation},${data.run},'timed_out')`,
    ),
  ).rejects.toThrow();
  await expect(
    run(
      sql`insert into app.background_failures(organization_id,user_id,agent_id,occurrence_id,cause,connection_kind,server_id,connection_id) values (${org},${owner},${bot},${data.occurrence},'connection_lost','member',uuidv7(),uuidv7())`,
    ),
  ).rejects.toThrow();
  await expect(run(sql`update app.task_helpers set slot=6`)).rejects.toThrow();
  await expect(run(sql`update app.task_helpers set parent_event_id=${data.child}`)).rejects.toThrow();
  await expect(run(sql`update app.task_helpers set task_id=uuidv7()`)).rejects.toThrow();
  await expect(run(sql`update app.task_helpers set user_id=${peer}`)).rejects.toThrow();
});
it("keeps every dispatch ordinal spent after completion even under a fresh event ID", async () => {
  const event = randomUUID();
  await app.withTenant(asOwner, async (tx) => {
    await tx.execute(sql`update app.background_executions set state='cancelled',finished_at=now()`);
    await tx.execute(sql`insert into app.agent_turns(event_id,organization_id,user_id,agent_id,conversation_id,conversation_kind,task_id,message_id,private_kind)
   values (${event},${org},${owner},${bot},${dm},'dm',${data.task},uuidv7(),'helper')`);
  });
  const insert = (ordinal: number) =>
    app.withTenant(asOwner, (tx) =>
      tx.execute(sql`insert into app.background_executions
  (organization_id,user_id,agent_id,conversation_id,task_id,parent_event_id,helper_id,event_id,ordinal,connection_id,lane_id,model_revision)
  values (${org},${owner},${bot},${dm},${data.task},${data.parent},${data.helper},${event},${ordinal},uuidv7(),uuidv7(),'a') returning id`),
    );
  for (const ordinal of [0, 1, 6]) await expect(insert(ordinal)).rejects.toThrow();
  expect((await insert(2)).rows).toHaveLength(1);
});
it("a watch forgets an item's words once it is told, and only its owner's personal agent has a memory", async () => {
  const run = (stmt: ReturnType<typeof sql>) => app.withTenant(asOwner, (tx) => tx.execute(stmt));
  // Told, but with its words still there.
  await expect(
    run(sql`update app.automation_watch_items set told_at=now(),told_run_id=${data.run}`),
  ).rejects.toThrow();
  // Waiting, but with nothing to tell later.
  await expect(run(sql`update app.automation_watch_items set held_reason=null`)).rejects.toThrow();
  const told = await run(
    sql`update app.automation_watch_items set told_at=now(),told_run_id=${data.run},held_title=null,held_reason=null returning id`,
  );
  expect(told.rows).toHaveLength(1);
  const insert = (over: { user?: string; key?: string }) =>
    run(sql`insert into app.automation_watch_items(organization_id,user_id,agent_id,automation_id,kind,key_hash,told_at,told_run_id)
     values (${org},${over.user ?? owner},${bot},${data.automation},'service',${over.key ?? "d".repeat(64)},now(),${data.run})`);
  await expect(insert({ user: peer })).rejects.toThrow();
  await expect(insert({ key: "message-id-in-clear" })).rejects.toThrow();
  await insert({});
  await expect(insert({})).rejects.toThrow();
  await expect(run(sql`truncate app.automation_watch_items`)).rejects.toThrow();
});
