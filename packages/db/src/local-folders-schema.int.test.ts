import { randomUUID } from "node:crypto";
import { FolderDisposition, FolderPhase } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

const org = randomUUID(),
  other = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID(),
  admin = randomUUID(),
  device = randomUUID(),
  service = randomUUID(),
  folder = randomUUID(),
  bot = randomUUID(),
  foreignBot = randomUUID();
const ctx = { organizationId: org, userId: owner };
let t: TestDatabase, db: pg.Client, tenant: TenantDb;
beforeAll(async () => {
  t = await startTestDatabase();
  db = new pg.Client({ connectionString: t.migratorUrl });
  await db.connect();
  tenant = createTenantDb(t.appUrl);
  for (const id of [org, other])
    await db.query("insert into auth.organization(id,name,slug) values ($1,'Synthetic',$2)", [
      id,
      "org-" + id,
    ]);
  for (const [person, role] of [
    [owner, "developer"],
    [peer, "standard"],
    [admin, "admin"],
  ]) {
    await db.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [
      person,
      person + "@example.test",
    ]);
    await db.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Test',$3)",
      [org, person, role],
    );
  }
  for (const [id, user, kind] of [
    [device, owner, "desktop"],
    [service, peer, "service"],
  ]) {
    await db.query(
      "insert into app.devices(id,organization_id,owner_user_id,name,platform,token_hash,host_kind) values($1,$2,$3,'Test','linux',$4,$5)",
      [id, org, user, "fixture-" + id, kind],
    );
  }
  for (const [id, tenantId] of [
    [bot, org],
    [foreignBot, other],
  ])
    await db.query(
      "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,status) values ($1,$2,'Bot','test','x','mock','fake','ready')",
      [id, tenantId],
    );
});
afterAll(async () => {
  await tenant?.close();
  await db?.end();
  await t?.stop();
});

function lease(id: string, generation = 1) {
  return tenant.withTenant(ctx, (tx) =>
    tx.execute(sql`insert into app.local_folder_leases(organization_id,owner_user_id,folder_id,origin_device_id,service_device_id,service_owner_id,preparation_id,generation,revision,start_id,baseline,runtime,model)
 values(${org},${owner},${folder},${device},${service},${peer},${id},${generation},1,uuidv7(),repeat('a',64),'codex','test') returning preparation_id,session_id`),
  );
}
async function bind(prep: string, project: string, id: string) {
  return tenant.withTenant(ctx, async (tx) => {
    const conv = randomUUID();
    await tx.execute(
      sql`insert into app.conversations(id,organization_id,kind,name) values(${conv},${org},'work_session','Private')`,
    );
    return await tx.execute(
      sql`insert into app.work_sessions(id,organization_id,conversation_id,project_id,device_id,title,created_by,visibility,runtime,model,folder_preparation_id) values(${id},${org},${conv},${project},${service},'Test',${owner},'owner','codex','test',${prep}) returning id`,
    );
  });
}
const tables = [
  "local_folders",
  "local_folder_grants",
  "local_folder_operations",
  "local_folder_leases",
  "local_folder_transfers",
  "local_folder_projects",
  "local_folder_results",
  "local_folder_receipts",
];
describe("owner-only local folders", () => {
  it("admits only matching owner, device, named bot and monotone revision", async () => {
    const root = (source: string, id: string) =>
      tenant.withTenant(ctx, (tx) =>
        tx.execute(
          sql`insert into app.local_folders(id,organization_id,owner_user_id,device_id,alias,nonce) values(${id},${org},${owner},${source},'Project files',uuidv7())`,
        ),
      );
    await root(device, folder);
    await expect(root(service, randomUUID())).rejects.toThrow();
    const grant = (id: string) =>
      tenant.withTenant(ctx, (tx) =>
        tx.execute(
          sql`insert into app.local_folder_grants(organization_id,owner_user_id,folder_id,origin_device_id,agent_id,rights) values(${org},${owner},${folder},${device},${id},array['read'])`,
        ),
      );
    await grant(bot);
    await expect(grant(foreignBot)).rejects.toThrow();
    await expect(
      tenant.withTenant(ctx, (tx) => tx.execute(sql`update app.local_folders set revision=revision-1`)),
    ).rejects.toThrow();
  });
  it("races two preparations, then permits exactly one matching private binding", async () => {
    const acquired = await Promise.allSettled([lease(randomUUID()), lease(randomUUID())]);
    const wins = acquired.filter((x) => x.status === "fulfilled");
    expect(wins).toHaveLength(1);
    const row = wins[0]!.value.rows[0] as { preparation_id: string; session_id: string | null };
    expect(row.session_id).toBeNull();
    const prep = row.preparation_id,
      project = randomUUID();
    await tenant.withTenant(ctx, async (tx) => {
      await tx.execute(
        sql`update app.local_folder_leases set dispatched_at=now(),frozen_at=now(),phase='staged',stage_id=uuidv7() where preparation_id=${prep}`,
      );
      await tx.execute(
        sql`insert into app.projects(id,organization_id,device_id,local_id,name,created_by,folder_preparation_id,git) values(${project},${org},${service},${"folder:" + prep},'Private folder',${owner},${prep},false)`,
      );
      await tx.execute(
        sql`insert into app.local_folder_projects(organization_id,owner_user_id,folder_id,origin_device_id,service_device_id,preparation_id,generation,project_id) values(${org},${owner},${folder},${device},${service},${prep},1,${project})`,
      );
    });
    const attempts = await Promise.allSettled([
      bind(prep, project, randomUUID()),
      bind(prep, project, randomUUID()),
    ]);
    expect(attempts.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const bound = await db.query(
      "select phase,session_id from app.local_folder_leases where preparation_id=$1",
      [prep],
    );
    expect(bound.rows[0]).toMatchObject({ phase: "executing", session_id: expect.any(String) });
    for (const query of [
      "update app.local_folder_leases set generation=2",
      "update app.local_folder_leases set phase='preparing'",
      "update app.work_sessions set visibility='project'",
      "update app.work_sessions set created_by='" + peer + "'",
      "delete from app.projects",
      "delete from app.work_sessions",
    ]) {
      await expect(
        tenant.withTenant(ctx, (tx) => tx.execute(sql.raw(query))),
        query,
      ).rejects.toThrow();
    }
    await tenant.withTenant(ctx, (tx) =>
      tx.execute(sql`update app.local_folder_leases set phase='closing',stop_id=uuidv7()`),
    );
    await expect(bind(prep, project, randomUUID())).rejects.toThrow();
    await expect(
      tenant.withTenant(ctx, (tx) =>
        tx.execute(
          sql`update app.local_folder_leases set phase='released',released_at=now(),release_id=uuidv7(),disposition='discarded'`,
        ),
      ),
    ).rejects.toThrow();
  });
  it("keeps private history until its entire organization is removed", async () => {
    const counts = async () =>
      (
        await db.query(
          `select
            (select count(*)::int from app.projects where organization_id=$1 and folder_preparation_id is not null) as projects,
            (select count(*)::int from app.work_sessions where organization_id=$1 and folder_preparation_id is not null) as sessions,
            (select count(*)::int from app.local_folder_leases where organization_id=$1) as leases,
            (select count(*)::int from app.agents where organization_id=$2 and id=$3) as foreign_bots`,
          [org, other, foreignBot],
        )
      ).rows[0];
    const live = { projects: 1, sessions: 1, leases: 1, foreign_bots: 1 };
    expect(await counts()).toEqual(live);
    await expect(db.query("delete from app.work_sessions where organization_id=$1", [org])).rejects.toThrow(
      /lf_lease_session_fk|private session history/,
    );
    await expect(db.query("delete from app.projects where organization_id=$1", [org])).rejects.toThrow(
      /private history/,
    );
    await db.query("begin");
    try {
      await db.query("delete from auth.organization where id=$1", [org]);
      expect(await counts()).toEqual({ projects: 0, sessions: 0, leases: 0, foreign_bots: 1 });
    } finally {
      await db.query("rollback");
    }
    expect(await counts()).toEqual(live);
  });
  it("applies restrictive policies and tenant isolation to every table, including workers", async () => {
    for (const table of tables) {
      const policy = await db.query(
        "select c.relrowsecurity,c.relforcerowsecurity,p.permissive from pg_class c join pg_policies p on p.tablename=c.relname where p.schemaname='app' and c.relname=$1 and p.permissive='RESTRICTIVE'",
        [table],
      );
      expect(policy.rows, table).toEqual([
        { relrowsecurity: true, relforcerowsecurity: true, permissive: "RESTRICTIVE" },
      ]);
      for (const actor of [
        { organizationId: org, userId: peer },
        { organizationId: org, userId: admin },
        { organizationId: other, userId: owner },
        { organizationId: org },
      ]) {
        for (const clause of ["select * from ", "update ", "delete from "]) {
          const statement =
            clause + "app." + table + (clause === "update " ? " set organization_id=organization_id" : "");
          const rows = await tenant
            .withTenant(actor, (tx) => tx.execute(sql.raw(statement)))
            .catch((err: unknown) => {
              expect(err).toMatchObject({ cause: { code: "42501" } });
              return { rowCount: 0 };
            });
          expect(rows?.rowCount, table).toBe(0);
        }
        await expect(
          tenant.withTenant(actor, (tx) =>
            tx.execute(
              sql`insert into app.local_folders(organization_id,owner_user_id,device_id,alias,nonce) values(${org},${owner},${device},'Forged',uuidv7())`,
            ),
          ),
        ).rejects.toThrow();
      }
    }
    const definitions = await db.query(
      "select pg_get_constraintdef(oid) as definition from pg_constraint where conrelid = 'app.local_folder_leases'::regclass",
    );
    for (const option of [...FolderPhase.options, ...FolderDisposition.options])
      expect(JSON.stringify(definitions.rows)).toContain("'" + option + "'");
  });
});
