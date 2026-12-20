import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TenantDb;
let test: TestDatabase;
const first = { organizationId: randomUUID() };
const second = { organizationId: randomUUID() };

beforeAll(async () => {
  test = await startTestDatabase();
  db = createTenantDb(test.appUrl);
  const seed = new pg.Client({ connectionString: test.migratorUrl });
  await seed.connect();
  try {
    for (const { organizationId } of [first, second]) {
      await seed.query("insert into auth.organization(id,name,slug) values ($1,'Synthetic',$2)", [
        organizationId,
        organizationId,
      ]);
    }
  } finally {
    await seed.end();
  }
}, 180_000);

afterAll(async () => {
  await db?.close();
  await test?.stop();
});

const run = (statement: ReturnType<typeof sql>, actor = first) =>
  db.withTenant(actor, async (tx) => (await tx.execute(statement)).rows);

it("leaves completed-session archiving off and keeps the policy private to its tenant", async () => {
  for (const actor of [first, second]) {
    expect(
      await run(
        sql`insert into app.work_zone_policies(organization_id) values (${actor.organizationId})
     returning completed_archive_days, scratch_retention_days`,
        actor,
      ),
    ).toEqual([{ completed_archive_days: null, scratch_retention_days: 14 }]);
  }
  for (const age of [1, 3650, null]) {
    expect(
      await run(sql`update app.work_zone_policies set completed_archive_days=${age}
       returning organization_id,completed_archive_days`),
    ).toEqual([{ organization_id: first.organizationId, completed_archive_days: age }]);
    expect(
      await run(sql`select organization_id,completed_archive_days from app.work_zone_policies`, second),
    ).toEqual([{ organization_id: second.organizationId, completed_archive_days: null }]);
  }
  for (const age of [-1, 0, 3651]) {
    const failure = await run(sql`update app.work_zone_policies set completed_archive_days=${age}`).then(
      () => null,
      (error: unknown) => (error instanceof Error ? (error.cause ?? error) : error),
    );
    expect(failure).toMatchObject({ code: "23514", constraint: "work_zone_policies_completed_archive_ck" });
  }
  expect(
    await run(sql`select current_user, relrowsecurity, relforcerowsecurity
    from pg_class where oid='app.work_zone_policies'::regclass`),
  ).toEqual([{ current_user: "ocw_app", relrowsecurity: true, relforcerowsecurity: true }]);
});

it("indexes only known completed sessions in tenant, time and session order", async () => {
  const [index] = await run(sql`select pg_get_indexdef(indexrelid) as definition,
    pg_get_expr(indpred,indrelid) as predicate from pg_index
    where indrelid='app.work_sessions'::regclass and indexrelid=to_regclass('app.work_sessions_archive_due_idx')
      and indisvalid and indisready`);
  expect(index?.definition).toContain("(organization_id, completed_at, id)");
  expect(index?.predicate).toMatch(/status = 'completed'.* AND .*completed_at IS NOT NULL/);
});
