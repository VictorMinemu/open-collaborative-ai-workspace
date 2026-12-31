import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { MIGRATIONS_DIR, runMigrations } from "./migrate";
import { checkSchema, localMigrations } from "./schema-check";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

// Pin the reviewed SQL independently of the journal produced by the install under test.
// Future releases may append migrations after this sequence.
const chain = [
  ["20261216090000_work_checkout", "36c911e65a0fdad5556149dd806b53492a2799c0b3c048ee3c9477708bb75b13"],
  ["20261216100000_work_admission", "bfed757262e9d19f65b48d0d035951e5496c726e32025f2d1843a9d21d2e6d64"],
  ["20261216101000_work_participants", "36e1af77fd529bf9bafe96c1ad25f959c84870675496eb333b29e723a156dec9"],
  ["20261216102000_work_prompt_identity", "9c70e1bae3f631c80a46f434def14a886d2f724da5f87002904c2fa89176e9d7"],
  ["20261216103000_work_follow", "215c93a8ba21a15da09d076f1274aba7d3f0ef469590ae048e36e492a9dc9034"],
  ["20261216104000_work_archive", "2cb87e2bdd1b8ab9da8766c6f66dd2efac51f72ceab2d0d697d563d91c8191f9"],
] as const;

const Snapshot = z.object({
  id: z.uuid(),
  prevIds: z.array(z.uuid()),
  ddl: z.array(z.looseObject({ entityType: z.string(), name: z.string(), schema: z.string().optional() })),
});
const Index = z.object({
  table: z.string(),
  name: z.string(),
  columns: z.array(z.object({ value: z.string() })),
  method: z.string(),
  isUnique: z.boolean(),
  where: z.string().nullable(),
});
const Reference = z.object({
  table: z.string(),
  name: z.string(),
  columns: z.array(z.string()),
  schemaTo: z.string(),
  tableTo: z.string(),
  columnsTo: z.array(z.string()),
  onDelete: z.string(),
  onUpdate: z.string(),
});
function snapshot(name: string) {
  return Snapshot.parse(JSON.parse(readFileSync(join(MIGRATIONS_DIR, name, "snapshot.json"), "utf8")));
}
const base = snapshot(chain[0][0]);
const tip = snapshot(chain[5][0]);
function additions(kind: "indexes" | "fks" | "tables") {
  const matches = (d: (typeof base.ddl)[number]) => d.schema === "app" && d.entityType === kind;
  const old = new Set(base.ddl.filter(matches).map((d) => d.name));
  return tip.ddl.filter(matches).filter((d) => !old.has(d.name));
}
let test: TestDatabase;
let db: TenantDb;
let migrator: pg.Client;
beforeAll(async () => {
  test = await startTestDatabase();
  db = createTenantDb(test.appUrl);
  migrator = new pg.Client({ connectionString: test.migratorUrl });
  await migrator.connect();
}, 180_000);
afterAll(async () => {
  await db?.close();
  await migrator?.end();
  await test?.stop();
});

it("installs the reviewed checkout chain once with one parent per generated snapshot", async () => {
  const expected = chain.map(([name, hash]) => ({ name, hash }));
  const local = localMigrations();
  const start = local.findIndex((m) => m.name === chain[0][0]);
  expect(start).toBeGreaterThan(0);
  expect(local.slice(start, start + chain.length)).toEqual(expected);
  let previous = snapshot(local[start - 1]!.name);
  const seen = new Set([previous.id]);
  for (const [name] of chain) {
    const next = snapshot(name);
    expect(next.prevIds, name).toEqual([previous.id]);
    expect(seen.has(next.id), name).toBe(false);
    seen.add(next.id);
    previous = next;
  }
  const journal = async () =>
    (await migrator.query("select name, hash from drizzle.__drizzle_migrations order by id")).rows;
  expect(await journal()).toEqual(local);
  await runMigrations({ migratorUrl: test.migratorUrl, log: () => {} });
  expect(await journal()).toEqual(local);
  expect((await checkSchema(test.appUrl)).status).toBe("ok");
});

it("builds all Work Session indexes and validates each tenant key against the generated definition", async () => {
  const indexes = additions("indexes").map((row) => Index.parse(row));
  expect(indexes).toHaveLength(17);
  const actual = await migrator.query<{
    name: string;
    table: string;
    columns: string[];
    method: string;
    unique: boolean;
    predicate: string | null;
  }>(
    `select i.relname as name,t.relname as "table",a.amname as method,x.indisunique as "unique",
       array(select coalesce(col.attname::text, pg_get_indexdef(i.oid,key.n::int,true))
         from unnest(x.indkey) with ordinality key(attnum,n)
         left join pg_attribute col on col.attrelid=t.oid and col.attnum=key.attnum
         where key.n<=x.indnkeyatts order by key.n) as columns,
       pg_get_expr(x.indpred,x.indrelid) as predicate
       from pg_index x join pg_class i on i.oid=x.indexrelid join pg_class t on t.oid=x.indrelid
       join pg_am a on a.oid=i.relam where i.relnamespace='app'::regnamespace and x.indisvalid and x.indisready
       and i.relname=any($1)`,
    [indexes.map((i) => i.name)],
  );
  // PostgreSQL renders redundant parentheses and explicit text casts in pg_get_expr.
  const normalize = (s: string | null) =>
    s
      ?.replaceAll("::text", "")
      .replace(/[()\s]/g, "")
      .toLowerCase();
  for (const index of indexes) {
    const row = actual.rows.find((r) => r.name === index.name);
    expect(row, index.name).toMatchObject({
      table: index.table,
      method: index.method,
      unique: index.isUnique,
    });
    expect(
      row?.columns.map((column) => column.replaceAll("::text", "")),
      index.name,
    ).toEqual(index.columns.map((c) => c.value));
    expect(normalize(row?.predicate ?? null), index.name).toBe(normalize(index.where));
  }
  const references = additions("fks").map((row) => Reference.parse(row));
  expect(references).toHaveLength(38);
  const keys = await migrator.query(
    `select k.conname as name,t.relname as "table",p.relname as "tableTo",p.relnamespace::regnamespace::text as "schemaTo",
       array(select a.attname::text from unnest(k.conkey) with ordinality u(n,i)
         join pg_attribute a on a.attrelid=t.oid and a.attnum=u.n order by u.i) as columns,
       array(select a.attname::text from unnest(k.confkey) with ordinality u(n,i)
         join pg_attribute a on a.attrelid=p.oid and a.attnum=u.n order by u.i) as "columnsTo",
       case k.confdeltype when 'c' then 'CASCADE' when 'a' then 'NO ACTION' end as "onDelete",
       case k.confupdtype when 'a' then 'NO ACTION' end as "onUpdate"
       from pg_constraint k join pg_class t on k.conrelid=t.oid join pg_class p on k.confrelid=p.oid
       where t.relnamespace='app'::regnamespace and k.contype='f' and k.convalidated and k.conname=any($1)`,
    [references.map((k) => k.name)],
  );
  for (const fk of references) {
    expect(fk.columns[0], fk.name).toBe("organization_id");
    expect(fk.columnsTo[0], fk.name).toBe(fk.schemaTo === "auth" ? "id" : "organization_id");
    expect(
      keys.rows.find((row) => row.name === fk.name),
      fk.name,
    ).toEqual(fk);
  }
});

it("forces tenant policies, limits writes and keeps system lookups on the application role", async () => {
  const tables = additions("tables").map((t) => t.name);
  expect(tables).toHaveLength(8);
  const grants = await migrator.query(
    `select c.relname from pg_class c where c.relnamespace='app'::regnamespace and c.relname=any($1)
      and c.relrowsecurity and c.relforcerowsecurity
      and exists(select from pg_policy p where p.polrelid=c.oid and p.polname='tenant_isolation')
      and exists(select from pg_policy p where p.polrelid=c.oid and not p.polpermissive)
      and has_table_privilege('ocw_app',c.oid,'SELECT')
      and not has_table_privilege('ocw_app',c.oid,'DELETE,TRUNCATE')
      and not has_table_privilege('ocw_auth',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`,
    [tables],
  );
  expect(grants.rows.map((row) => row.relname).sort()).toEqual(tables.sort());
  const functions = [
    "work_host_authority",
    "work_session_template",
    "work_command_admission",
    "work_session_consent",
    "work_session_followers",
    "due_work_approval_orgs",
    "due_work_archive_orgs",
    "due_work_pause_orgs",
    "due_work_start_orgs",
  ];
  const usable = await migrator.query(
    `select p.proname from pg_proc p where p.pronamespace='app'::regnamespace and p.proname=any($1)
       and p.prosecdef and pg_get_userbyid(p.proowner)='ocw_migrator'
       and has_function_privilege('ocw_app',p.oid,'EXECUTE') and not has_function_privilege('ocw_auth',p.oid,'EXECUTE')
       and not exists(select from aclexplode(p.proacl) a where a.grantee=0)`,
    [functions],
  );
  expect(usable.rows.map((row) => row.proname).sort()).toEqual(functions.sort());
  expect(
    (
      await migrator.query(`select
      has_function_privilege('ocw_app','app._work_session_binding(uuid,uuid)','EXECUTE') as binding,
      has_function_privilege('ocw_app','app._work_host_authority(uuid,text,uuid)','EXECUTE') as authority`)
    ).rows,
  ).toEqual([{ binding: false, authority: false }]);
});

it("keeps private follows out of system reads and rejects cross-tenant references and history edits", async () => {
  const member = async () => {
    const organizationId = randomUUID(),
      userId = randomUUID(),
      device = randomUUID(),
      project = randomUUID(),
      conversation = randomUUID(),
      session = randomUUID();
    await migrator.query("insert into auth.organization(id,name,slug) values ($1,'Synthetic',$2)", [
      organizationId,
      organizationId,
    ]);
    await migrator.query("insert into auth.user(id,name,email) values ($1,'Owner',$2)", [
      userId,
      `${userId}@example.test`,
    ]);
    await migrator.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Owner','developer')",
      [organizationId, userId],
    );
    await migrator.query(
      "insert into app.devices(id,organization_id,owner_user_id,name,platform,token_hash) values ($1,$2,$3,'Host','linux',$4)",
      [device, organizationId, userId, randomUUID()],
    );
    await migrator.query(
      "insert into app.projects(id,organization_id,device_id,local_id,name) values ($1,$2,$3,'repo','Test')",
      [project, organizationId, device],
    );
    await migrator.query(
      "insert into app.conversations(id,organization_id,kind,name) values ($1,$2,'work_session','Test')",
      [conversation, organizationId],
    );
    await migrator.query(
      "insert into app.work_sessions(id,organization_id,conversation_id,device_id,project_id,created_by,title) values ($1,$2,$3,$4,$5,$6,'Test')",
      [session, organizationId, conversation, device, project, userId],
    );
    return { organizationId, userId, session };
  };
  const a = await member(),
    b = await member();
  const read = (actor: { organizationId: string; userId?: string | null }, query: ReturnType<typeof sql>) =>
    db.withTenant(actor, async (tx) => (await tx.execute(query)).rows);
  const followers = sql`select user_id from app.work_session_followers(${a.session})`;
  const direct = sql`select user_id from app.work_session_follows`;
  await read(
    a,
    sql`insert into app.work_session_follows(organization_id,work_session_id,user_id)
    values (${a.organizationId},${a.session},${a.userId})`,
  );
  const system = { organizationId: a.organizationId };
  expect(await read(a, direct)).toEqual([{ user_id: a.userId }]);
  expect(await read(system, direct)).toEqual([]);
  expect(await read(system, followers)).toEqual([{ user_id: a.userId }]);
  expect(await read(a, followers)).toEqual([]);
  expect(await read(b, direct)).toEqual([]);
  expect(await read({ organizationId: b.organizationId }, followers)).toEqual([]);
  // Exercise the composite keys as the migrator so a policy rejection cannot mask a missing FK.
  const link =
    "insert into app.work_session_follows(organization_id,work_session_id,user_id) values ($1,$2,$3)";
  await expect(migrator.query(link, [a.organizationId, b.session, a.userId])).rejects.toMatchObject({
    code: "23503",
    constraint: "work_follow_session_fk",
  });
  await expect(migrator.query(link, [a.organizationId, a.session, b.userId])).rejects.toMatchObject({
    code: "23503",
    constraint: "work_follow_member_fk",
  });
  for (const actor of [a, system]) {
    for (const statement of [
      sql`update app.audit_events set action=action`,
      sql`delete from app.audit_events`,
      sql`update app.stream_events set payload=payload`,
      sql`delete from app.stream_events`,
      sql`update app.work_prompts set origin_source=origin_source`,
      sql`update app.work_approvals set attempt_id=attempt_id`,
      sql`update app.work_session_follows set started_at=started_at`,
    ]) {
      await expect(read(actor, statement)).rejects.toMatchObject({ cause: { code: "42501" } });
    }
  }
});
