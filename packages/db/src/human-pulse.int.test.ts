import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR, runMigrations } from "./migrate";
import { createTenantDb, type TenantDb } from "./tenant";
import { startEmptyTestDatabase } from "./testing";

// ADR-0198 (37-01). One database, upgraded from the migration before this one, so the old stops are read as they were.
const HUMAN_PULSE = "20270211090000_human_pulse";
const passwords = { migrator: randomUUID(), app: randomUUID(), auth: randomUUID() };
const org = randomUUID(),
  other = randomUUID();
let container: Awaited<ReturnType<typeof startEmptyTestDatabase>>;
let su: pg.Client;
let app: TenantDb;

const as = (userId: string | null, organizationId = org) => ({ organizationId, userId });
async function person(o = org, role = "standard") {
  const id = randomUUID();
  await su.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [id, `${id}@example.test`]);
  await su.query(
    "insert into app.org_members(organization_id,user_id,role,display_name) values ($1,$2,$3,'Test')",
    [o, id, role],
  );
  return id;
}
async function agent(owner: string, o = org, status = "ready") {
  const id = randomUUID();
  await su.query(
    "insert into app.agents(organization_id,id,owner_user_id,name,username,instructions,scope,model_provider,model_id,status) values($1,$2,$3,'Nova',$4,'test','personal','mock','mock-1',$5)",
    [o, id, owner, `nova${id.slice(0, 8)}`, status],
  );
  return id;
}
const zone = (user: string, o = org) =>
  su.query(
    "insert into app.person_preferences(organization_id,user_id,time_zone) values ($1,$2,'Europe/Madrid')",
    [o, user],
  );
const PLAN = JSON.stringify({
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "17:00",
  timeZone: "UTC",
  messagesPerDay: 5,
  wakesPerDay: 8,
});
async function signUp(user: string, bot: string, lookAt = "2027-01-01T10:00Z", o = org) {
  const { rows } = await su.query(
    "insert into app.pulse_people(organization_id,user_id,agent_id,state,decided_by,plan,look_at) values ($1,$2,$3,'waiting','default',$4,$5) returning id",
    [o, user, bot, PLAN, lookAt],
  );
  return rows[0].id as string;
}
const switchOn = (o: string, on: boolean) =>
  su.query(
    "insert into app.bot_policies(organization_id,pulse_enabled) values ($1,$2) on conflict (organization_id) do update set pulse_enabled=excluded.pulse_enabled",
    [o, on],
  );
const claim = async (limit = 100, now = "2027-01-01T10:00Z") =>
  (await app.pool.query("select * from app.claim_pulse_looks($1,$2)", [limit, now])).rows.map((r) => r.id);
const candidates = async () => (await app.pool.query("select * from app.pulse_candidates(200)")).rows;

const old = { on: "", stopped: "", stoppedAfterFault: "", suspended: "", stoppedThenSuspended: "" };

beforeAll(async () => {
  container = await startEmptyTestDatabase();
  const role = (user: string, password: string) => {
    const url = new URL(container.superuserUrl);
    url.username = user;
    url.password = password;
    return url.href;
  };
  const migratorUrl = role("ocw_migrator", passwords.migrator);
  using before = mkdtempDisposableSync(join(tmpdir(), "ocw-pulse-"));
  for (const name of readdirSync(MIGRATIONS_DIR).filter((n) => /^\d{14}_/.test(n) && n < HUMAN_PULSE)) {
    mkdirSync(join(before.path, name));
    copyFileSync(join(MIGRATIONS_DIR, name, "migration.sql"), join(before.path, name, "migration.sql"));
  }
  await bootstrapRoles(container.superuserUrl, passwords);
  const pool = new pg.Pool({ connectionString: migratorUrl, max: 1 });
  await migrate(drizzle({ client: pool }), { migrationsFolder: before.path });
  await pool.end();
  su = new pg.Client({ connectionString: container.superuserUrl });
  await su.connect();
  for (const id of [org, other])
    await su.query("insert into auth.organization(id,name,slug) values ($1,'Example',$2)", [id, `o-${id}`]);

  // The old Pulse, as the released code leaves it: `confirmPulse` audits a stop with the version it wrote;
  // `app.suspend_background` raises the version and writes "interrupted", with no audit of its own.
  const enrollment = async (row: { enabled?: boolean; version: number; last?: string; stops?: number[] }) => {
    const user = await person();
    const bot = await agent(user);
    const id = randomUUID();
    await su.query(
      "insert into app.pulse_limits(organization_id,user_id,daily_micros) values ($1,$2,0) on conflict do nothing",
      [org, user],
    );
    await su.query(
      `insert into app.pulse_enrollments(organization_id,user_id,agent_id,id,version,enabled,next_due_at,last_result,settings)
       values ($1,$2,$3,$4,$5,$6,case when $6 then now() end,$7,'{"days":[1],"start":"09:00","end":"17:00","timeZone":"UTC","intervalMinutes":60}')`,
      [org, user, bot, id, row.version, row.enabled ?? false, row.last ?? null],
    );
    for (const version of row.stops ?? [])
      await su.query(
        `insert into app.audit_events(organization_id,actor_kind,actor_id,user_id,resource_type,resource_id,action,result,metadata)
         values ($1,'user',$2,$2,'pulse_enrollment',$3,'background.pulse_disable','success',jsonb_build_object('version',$4::int))`,
        [org, user, id, version],
      );
    return id;
  };
  old.on = await enrollment({ enabled: true, version: 1, last: "interrupted" });
  old.stopped = await enrollment({ version: 2, last: "checked", stops: [2] });
  old.stoppedAfterFault = await enrollment({ version: 2, last: "interrupted", stops: [2] });
  old.suspended = await enrollment({ version: 2, last: "interrupted" });
  // Stopped once, on again later, then suspended: that last one is not a no.
  old.stoppedThenSuspended = await enrollment({ version: 4, last: "interrupted", stops: [2] });

  await runMigrations({ migratorUrl, log: () => {} });
  app = createTenantDb(role("ocw_app", passwords.app));
}, 300_000);
afterAll(async () => {
  await su?.end();
  await app?.close();
  await container?.stop();
});

it("reads as a no only what its owner stopped, never a suspension", async () => {
  const { rows } = await su.query("select id, stopped_at is not null as no from app.pulse_enrollments");
  const no = Object.fromEntries(rows.map((r) => [r.id, r.no]));
  expect(no).toEqual({
    [old.on]: false,
    [old.stopped]: true,
    [old.stoppedAfterFault]: true,
    [old.suspended]: false,
    [old.stoppedThenSuspended]: false,
  });
  await expect(
    su.query("update app.pulse_enrollments set stopped_at=now() where id=$1", [old.on]),
  ).rejects.toMatchObject({ constraint: "pulse_enrollments_stopped_ck" });
});

it("keeps one private row per person: nobody else reads it, and only for their own agent", async () => {
  const owner = await person();
  const peer = await person();
  const admin = await person(org, "admin");
  const bot = await agent(owner);
  await su.query(
    "insert into app.org_members(organization_id,user_id,role,display_name) values ($1,$2,'standard','Test')",
    [other, owner],
  );
  const insert = (who: ReturnType<typeof as>, bot: string) =>
    app.withTenant(who, (tx) =>
      tx.execute(sql`insert into app.pulse_people(organization_id,user_id,agent_id,state,decided_by,plan,look_at)
        values (${who.organizationId},${owner},${bot},'waiting','default',${PLAN}::jsonb,now()) returning id`),
    );
  await expect(insert(as(peer), bot)).rejects.toThrow();
  await expect(insert(as(owner), await agent(peer))).rejects.toThrow();
  await expect(insert(as(owner, other), bot)).rejects.toThrow();
  const pulse = (await insert(as(owner), bot)).rows[0]?.id as string;
  await expect(insert(as(owner), bot)).rejects.toThrow();
  const wake = () =>
    app.withTenant(as(owner), (tx) =>
      tx.execute(sql`insert into app.pulse_wakes(organization_id,user_id,agent_id,pulse_id,cause,event_id,tainted,day,lease_until)
        values (${org},${owner},${bot},${pulse},'planned',uuidv7(),false,'2027-01-01',now())`),
    );
  await wake();
  await expect(wake()).rejects.toThrow(); // one open at a time
  await app.withTenant(as(owner), async (tx) => {
    await tx.execute(sql`insert into app.pulse_told(organization_id,user_id,pulse_id,key_hash)
      values (${org},${owner},${pulse},repeat('a',64))`);
    await tx.execute(sql`insert into app.pulse_matters(organization_id,user_id,pulse_id,what,tainted,expires_at)
      values (${org},${owner},${pulse},'Ask again',false,now())`);
  });
  for (const table of ["pulse_people", "pulse_wakes", "pulse_told", "pulse_matters"]) {
    const read = async (who: ReturnType<typeof as>) =>
      (await app.withTenant(who, (tx) => tx.execute(sql`select 1 from ${sql.raw(`app.${table}`)}`))).rows
        .length;
    expect(await read(as(owner)), table).toBe(1);
    for (const who of [as(peer), as(admin), as(null), as(owner, other)])
      expect(await read(who), table).toBe(0);
  }
  await expect(
    app.withTenant(as(owner), (tx) => tx.execute(sql`delete from app.pulse_people`)),
  ).rejects.toThrow();
});

it("cannot be off by default, nor off with a clock", async () => {
  const owner = await person();
  const insert = (decided: string, look: string | null) =>
    su.query(
      "insert into app.pulse_people(organization_id,user_id,state,decided_by,plan,look_at) values ($1,$2,'off',$3,$4,$5)",
      [org, owner, decided, PLAN, look],
    );
  await expect(insert("default", null)).rejects.toMatchObject({ constraint: "pulse_people_state_ck" });
  await expect(insert("person", "2027-01-01")).rejects.toMatchObject({ constraint: "pulse_people_state_ck" });
  await insert("person", null);
});

it("offers the oldest ready agent of people with a zone, and only where the company turned Pulse on", async () => {
  const mine = async (user: string) => (await candidates()).filter((r) => r.user_id === user);
  const o = randomUUID();
  await su.query("insert into auth.organization(id,name,slug) values ($1,'Example',$2)", [o, `o-${o}`]);
  const who = await person(o);
  const first = await agent(who, o);
  const second = await agent(who, o);
  await zone(who, o);
  expect(await mine(who)).toEqual([]);
  await switchOn(o, true);
  expect(await mine(who)).toEqual([{ organization_id: o, user_id: who, agent_id: first }]);

  const interview = (status: string) =>
    su.query(
      `insert into app.agent_onboarding(organization_id,agent_id,owner_user_id,status,conversation_id) values ($1,$2,$3,$4,uuidv7())
       on conflict (organization_id,agent_id,owner_user_id) do update set status=excluded.status`,
      [o, first, who, status],
    );
  await interview("running");
  expect((await mine(who))[0]?.agent_id).toBe(second);
  await interview("done");
  expect((await mine(who))[0]?.agent_id).toBe(first);

  await su.query("insert into app.hr_settings(organization_id,agent_id) values ($1,$2)", [o, first]);
  expect((await mine(who))[0]?.agent_id).toBe(second);
  await su.query("delete from app.hr_settings where organization_id=$1", [o]);

  const noZone = await person(o);
  await agent(noZone, o);
  expect(await mine(noZone)).toEqual([]);

  // Signed up: no longer offered, until the agent it uses is gone. A no stays a no.
  const pulse = await signUp(who, first, undefined, o);
  expect(await mine(who)).toEqual([]);
  await su.query("update app.agents set deleted_at=now() where id=$1", [first]);
  expect((await mine(who))[0]?.agent_id).toBe(second);
  await su.query("update app.pulse_people set state='off',decided_by='person',look_at=null where id=$1", [
    pulse,
  ]);
  expect(await mine(who)).toEqual([]);

  await su.query("update app.org_members set deactivated_at=now() where user_id=$1", [who]);
  expect(await mine(who)).toEqual([]);
  // Only the clock, before any tenant, may ask.
  const inside = await app.withTenant(as(noZone, o), (tx) =>
    tx.execute(sql`select * from app.pulse_candidates(200)`),
  );
  expect(inside.rows).toEqual([]);
});

it("claims each due look once, moves it on, and skips what may not run", async () => {
  const o = randomUUID();
  await su.query("insert into auth.organization(id,name,slug) values ($1,'Example',$2)", [o, `o-${o}`]);
  const people: string[] = [];
  const bots: string[] = [];
  const pulses: string[] = [];
  for (let i = 0; i < 3; i++) {
    const who = await person(o);
    const bot = await agent(who, o);
    people.push(who);
    bots.push(bot);
    pulses.push(await signUp(who, bot, undefined, o));
  }
  const [a, b, c] = pulses;
  expect(await claim()).toEqual([]); // the company has not turned it on
  await switchOn(o, true);
  await su.query("update app.org_members set deactivated_at=now() where user_id=$1", [people[2]]);
  const both = await Promise.all([claim(), claim()]);
  expect(both.flat().sort()).toEqual([a, b].sort());
  expect(both.flat()).not.toContain(c);
  expect(await claim()).toEqual([]);
  const { rows } = await su.query(
    "select extract(epoch from look_at - '2027-01-01T10:00Z')/60 as after from app.pulse_people where id=any($1)",
    [[a, b]],
  );
  for (const { after } of rows) {
    expect(Number(after)).toBeGreaterThanOrEqual(10);
    expect(Number(after)).toBeLessThanOrEqual(13);
  }
  await su.query("update app.agents set status='disabled' where id=$1", [bots[0]]);
  expect(await claim(100, "2027-01-01T11:00Z")).toEqual([b]);
  await switchOn(o, false);
  expect(await claim(100, "2027-01-01T12:00Z")).toEqual([]);

  const actor = (who: ReturnType<typeof as>) =>
    app.withTenant(who, async (tx) => (await tx.execute(sql`select * from app.pulse_actor(${b})`)).rows);
  expect(await actor(as(null, o))).toEqual([{ user_id: people[1], agent_id: bots[1] }]);
  expect(await actor(as(null))).toEqual([]);
  expect(await actor(as(people[1] as string, o))).toEqual([]);
});

it("a suspension cancels an open wake and leaves the person's decision alone", async () => {
  const owner = await person();
  const bot = await agent(owner);
  const pulse = await signUp(owner, bot);
  await su.query(
    "insert into app.pulse_wakes(organization_id,user_id,agent_id,pulse_id,cause,event_id,tainted,day,lease_until) values ($1,$2,$3,$4,'planned',uuidv7(),false,'2027-01-01',now())",
    [org, owner, bot, pulse],
  );
  await su.query("update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2", [
    org,
    owner,
  ]);
  await app.withTenant(as(null), (tx) =>
    tx.execute(sql`select app.suspend_background(${owner}::uuid,null::uuid)`),
  );
  const { rows } = await su.query(
    "select w.state wake, w.reason, p.state, p.decided_by from app.pulse_wakes w join app.pulse_people p on p.id=w.pulse_id where p.id=$1",
    [pulse],
  );
  expect(rows).toEqual([{ wake: "cancelled", reason: "suspended", state: "waiting", decided_by: "default" }]);
});
