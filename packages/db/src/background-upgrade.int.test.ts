import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR, runMigrations } from "./migrate";
import { POSTGRES_TEST_IMAGE } from "./testing";

it("upgrades a waiting ordinary task, checked research, an unconsumed approval and a scheduled automation with no implicit enrollment", async () => {
  const container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
    .withDatabase("ocw")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();
  const directory = mkdtempSync(join(tmpdir(), "ocw-bg-upgrade-"));
  const superuserUrl = container.getConnectionUri();
  const passwords = { migrator: randomUUID(), app: randomUUID(), auth: randomUUID() };
  const url = new URL(superuserUrl);
  url.username = "ocw_migrator";
  url.password = passwords.migrator;
  const migratorUrl = url.toString();
  const pool = new pg.Pool({ connectionString: migratorUrl, max: 1 });
  try {
    const migrations = readdirSync(MIGRATIONS_DIR)
      .filter((n) => /^[0-9]{14}_/.test(n))
      .sort();
    const at = migrations.findIndex((n) => n.endsWith("_background"));
    expect(at).toBeGreaterThan(0);
    for (const name of migrations.slice(0, at)) {
      mkdirSync(join(directory, name));
      copyFileSync(join(MIGRATIONS_DIR, name, "migration.sql"), join(directory, name, "migration.sql"));
    }
    await bootstrapRoles(superuserUrl, passwords);
    await migrate(drizzle({ client: pool }), { migrationsFolder: directory });
    const org = randomUUID(),
      user = randomUUID(),
      agent = randomUUID(),
      conv = randomUUID(),
      task = randomUUID(),
      research = randomUUID(),
      source = randomUUID(),
      question = randomUUID();
    const query = (text: string, values: unknown[] = []) => pool.query(text, [org, ...values]);
    await query("insert into auth.organization(id,name,slug) values ($1,'Example','example')");
    await pool.query("insert into auth.user(id,name,email) values ($1,'Tester','u@example.test')", [user]);
    await query(
      "insert into app.org_members(organization_id,user_id,role,display_name) values ($1,$2,'standard','Tester')",
      [user],
    );
    await query(
      "insert into app.agents(organization_id,id,name,username,instructions,model_provider,model_id) values($1,$2,'Test','test','test','mock','mock-1')",
      [agent],
    );
    await query(
      "insert into app.conversations(organization_id,id,kind,visibility) values($1,$2,'channel','private')",
      [conv],
    );
    await query(
      `insert into app.bot_tasks (organization_id,id,agent_id,conversation_id,requester_user_id,started_event_id,current_event_id,goal,max_turns,deadline_at,status,wait_kind,kind,thread_root_id)
   values($1,$2,$3,$4,$5,uuidv7(),uuidv7(),'Wait',40,now()+interval '1 day','waiting','timer','task',uuidv7()),
   ($1,$6,$3,$4,$5,uuidv7(),uuidv7(),'Research',10,now()+interval '1 day','running',null,'research',uuidv7())`,
      [task, agent, conv, user, research],
    );
    await query(
      "insert into app.web_sources (id,organization_id,scope_kind,scope_key,n,url,url_hash,host,title,provider) values ($2,$1,'task',$3,1,'https://a.test/',repeat('a',64),'a.test','Title','direct')",
      [source, research],
    );
    await query(
      "insert into app.research_runs (organization_id,task_id,question,depth,phase,max_turns,max_searches,max_reads,max_minutes) values ($1,$2,'Current?', 'quick','researching',4,5,10,5)",
      [research],
    );
    await query(
      "insert into app.research_subquestions (id,organization_id,task_id,ord,text,state,added_in) values ($2,$1,$3,1,'Date?', 'pending', 'plan')",
      [question, research],
    );
    await query(
      "insert into app.research_notes (organization_id,task_id,sub_question_id,web_source_id,quote,finding,verified) values ($1,$2,$3,$4,'Due today','Today',true)",
      [research, question, source],
    );
    await query(
      `insert into app.approval_requests (organization_id,kind,mode,resource_type,resource_id,action_hash,requested_by_agent_id,requested_for_user_id,expires_at)
    values ($1,'automation.create','server_apply','automation',uuidv7(),repeat('b',64),$2,$3,now()+interval '1 day')`,
      [agent, user],
    );
    await query(
      `insert into app.automations(organization_id,name,agent_id,run_as_user_id,created_by,instructions,trigger_kind,schedule_cron,time_zone,target_kind,next_run_at)
    values($1,'Daily',$2,$3,$3,'Check','schedule','0 9 * * 1-5','UTC','dm',now()+interval '1 hour')`,
      [agent, user],
    );
    const snapshot = async () =>
      (
        await query(`select b.id,b.current_event_id,b.wait_kind,b.kind,b.status,r.verified,a.status as decision,a.action_hash,t.next_run_at
   from app.bot_tasks b join app.research_notes r using (organization_id)
   join app.approval_requests a using (organization_id) join app.automations t using (organization_id)
   where b.organization_id=$1 order by b.id`)
      ).rows;
    const before = await snapshot();
    expect(before).toHaveLength(2);
    await runMigrations({ migratorUrl, log: () => {} });
    expect(await snapshot()).toEqual(before);
    expect((await pool.query("select * from app.pulse_enrollments")).rows).toEqual([]);
    expect((await pool.query("select * from app.routine_bindings")).rows).toEqual([]);
  } finally {
    await pool.end();
    await container.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
