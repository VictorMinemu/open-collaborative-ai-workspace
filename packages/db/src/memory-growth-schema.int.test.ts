import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase;
let client: pg.Client;
beforeAll(async () => {
  db = await startTestDatabase();
  client = new pg.Client({ connectionString: db.migratorUrl });
  await client.connect();
});
afterAll(async () => {
  await client?.end();
  await db?.stop();
});
it("installs the growth tables and both usage shapes, with no default opt-in", async () => {
  const names = (
    await client.query(`select relname, relrowsecurity,relforcerowsecurity,pg_get_userbyid(relowner) owner
 from pg_class where relnamespace='app'::regnamespace and relkind='r' and (relname like 'memory_growth_%' or relname like 'skill_growth_%' or relname='memory_spill_links')`)
  ).rows;
  expect(names).toHaveLength(9);
  for (const name of names)
    expect(name).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true, owner: "ocw_migrator" });
  expect((await client.query("select * from app.memory_growth_settings")).rows).toEqual([]);
  const constraint = (
    await client.query(
      "select pg_get_constraintdef(oid) as c from pg_constraint where conname='ai_usage_records_kind_check'",
    )
  ).rows[0].c;
  for (const kind of ["memory_review", "skill_evaluation", "agent_chat_title", "session_summary"])
    expect(constraint).toContain(kind);
  await client.query(readFileSync(new URL("../sql/post-migrate.sql", import.meta.url), "utf8"));
  expect((await client.query("select * from app.memory_growth_due(20,now())")).rows).toEqual([]);
});
it("keeps legacy origins unknown and enforces one real source per automation draft", async () => {
  const cols = (
    await client.query(`select table_name,column_name,is_nullable,column_default from information_schema.columns where table_schema='app' and
   ((table_name in ('messages','work_prompts') and column_name='learning_input') or
     (table_name in ('memory_proposals','skill_drafts','automation_drafts','skill_reviews') and column_name='growth_suggestion_id')
     or (table_name='automation_drafts' and column_name='event_id'))`)
  ).rows;
  expect(cols).toHaveLength(7);
  for (const c of cols) expect(c).toMatchObject({ is_nullable: "YES", column_default: null });
  const constraints = (
    await client.query("select conname from pg_constraint where conrelid='app.automation_drafts'::regclass")
  ).rows.map((r) => r.conname);
  expect(constraints).toContain("automation_drafts_origin_ck");
});
it("accepts the subscription pool as a growth model with its account kept once, never metered (ADR-0115)", async () => {
  const def = async (name: string) =>
    (await client.query("select pg_get_constraintdef(oid) as c from pg_constraint where conname=$1", [name]))
      .rows[0]?.c as string;
  for (const name of ["growth_settings_model_ck", "growth_step_shape_ck", "growth_eval_shape_ck"])
    expect(await def(name)).toContain("'pool'");
  expect(await def("growth_settings_consent_ck")).toMatch(/'mock'.*'pool'.*allow_metered/su);
  const pool = await def("growth_step_pool_ck");
  for (const part of ["pool_account_id", "pool_model_id", "usage IS NOT NULL"]) expect(pool).toContain(part);
  expect(await def("ai_usage_records_kind_check")).toMatch(/'pool_chatgpt'.*pool_account_id IS NOT NULL/su);
  await client.query(readFileSync(new URL("../sql/post-migrate.sql", import.meta.url), "utf8"));
  const guard = (await client.query("select prosrc from pg_proc where proname='growth_step_guard'")).rows[0]
    .prosrc;
  expect(guard).toContain("OLD.pool_account_id");
});
