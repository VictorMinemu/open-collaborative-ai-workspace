import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODULE_CATALOG } from "@ocw/contracts";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR, runMigrations } from "./migrate";
import { POSTGRES_TEST_IMAGE } from "./testing";

const migrations = readdirSync(MIGRATIONS_DIR)
  .filter((n) => /^\d{14}_/.test(n))
  .sort();
const phase = "20261216073800_delegation_sharing";
const previous = migrations.filter((n) => n < phase);
const snapshot = (name: string) =>
  JSON.parse(readFileSync(join(MIGRATIONS_DIR, name, "snapshot.json"), "utf8")) as {
    id: string;
    prevIds: string[];
  };
const catalog = async (db: pg.Pool) =>
  (
    await db.query(`select c.relname,c.relrowsecurity,c.relforcerowsecurity,
 array(select pg_get_constraintdef(k.oid) from pg_constraint k where k.conrelid=c.oid order by k.conname) as constraints,
 array(select indexdef from pg_indexes where schemaname='app' and tablename=c.relname order by indexname) as indexes
 from pg_class c where c.relnamespace='app'::regnamespace and c.relkind='r' and c.relname ~ '^(delegated_|adaptive_|transfer_|saved_folders$|saved_file_provenance$|file_share_|public_file_|personal_export)' order by c.relname`)
  ).rows;

it("upgrades the actual predecessor and matches a fresh install without inventing authority or authorship", async () => {
  const container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
    .withDatabase("upgrade")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();
  const passwords = {
    migrator: "local-migration-fixture",
    app: "local-app-fixture",
    auth: "local-auth-fixture",
  };
  const url = (db: string, user = "ocw_migrator", password = passwords.migrator) =>
    `postgres://${user}:${password}@${container.getHost()}:${container.getPort()}/${db}`;
  const old = new pg.Pool({ connectionString: url("upgrade"), max: 1 });
  const fresh = new pg.Pool({ connectionString: url("fresh"), max: 1 });
  const su = new pg.Client({ connectionString: url("upgrade", "postgres", "postgres") });
  const folder = mkdtempSync(join(tmpdir(), "ocw-delegation-upgrade-"));
  const links: string[] = [];
  try {
    await su.connect();
    await su.query("create database fresh");
    await bootstrapRoles(url("upgrade", "postgres", "postgres"), passwords);
    for (const n of previous) {
      const to = join(folder, n);
      symlinkSync(join(MIGRATIONS_DIR, n), to, "junction");
      links.push(to);
    }
    await migrate(drizzle({ client: old }), { migrationsFolder: folder });
    expect(await catalog(old)).toEqual([]);
    const org = randomUUID(),
      owner = randomUUID();
    await old.query("insert into auth.organization(id,name,slug) values ($1,'Workspace',$2)", [org, org]);
    await old.query("insert into auth.user(id,name,email) values ($1,'Owner','owner@fixture.test')", [owner]);
    await old.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Owner','admin')",
      [org, owner],
    );
    await old.query(
      "insert into app.saved_files(organization_id,owner_user_id,folder,name,object_key,size_bytes,content_type,sha256) values($1,$2,'Notes/Week/','item.md','old',5,'text/markdown',repeat('a',64))",
      [org, owner],
    );
    // Stored shadow holds may outlive both a request and the short advisory list.
    // Keep the original grant pending. A schema upgrade must never count this as consent.
    const bot = randomUUID(),
      event = randomUUID(),
      resource = randomUUID(),
      request = randomUUID();
    await old.query(
      "insert into app.agents(id,organization_id,name,username,status,scope,owner_user_id,instructions,model_provider,model_id) values ($1,$2,'Cedar','cedar','ready','personal',$3,'Fixture','mock','mock-1')",
      [bot, org, owner],
    );
    await old.query(
      `insert into app.tool_call_approvals
      (id,organization_id,agent_id,requested_for_user_id,conversation_id,event_id,tool,source_kind,arguments_canonical,arguments_sha256,action_hash,tainted)
      values ($1,$2,$3,$4,$5,$6,'read_record','mcp','{}',repeat('a',64),repeat('b',64),false)`,
      [resource, org, bot, owner, randomUUID(), event],
    );
    await old.query(
      `insert into app.approval_requests(id,organization_id,kind,mode,resource_type,resource_id,requested_by_agent_id,requested_for_user_id,event_id,action_hash,shadow_reason,expires_at)
      values($1,$2,'tool.call','grant','tool_call_approval',$3,$4,$5,$6,repeat('b',64),'incidents',clock_timestamp()+interval '1 hour')`,
      [request, org, resource, bot, owner, event],
    );
    // An outstanding independent review with no votes or requester confirmation.
    // The migration must not treat an eligible person as a signer.
    const reviewer = randomUUID();
    await old.query("insert into auth.user(id,name,email) values ($1,'Review','review@fixture.test')", [
      reviewer,
    ]);
    await old.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Review','standard')",
      [org, reviewer],
    );
    const obligations = [{ policyId: randomUUID(), groups: [{ seats: 1, eligibleIds: [reviewer] }] }];
    await old.query(
      `insert into app.approval_review_bindings(organization_id,user_id,approval_id,commitment,eligible_ids,obligations,requester_required)
       values ($1,$2,$3,repeat('c',64),array[$4::uuid],$5::jsonb,true)`,
      [org, owner, request, reviewer, JSON.stringify(obligations)],
    );
    const earlier = MODULE_CATALOG.bots.patterns.filter((p) => !p.startsWith("bot.delegate_"));
    for (const p of earlier)
      await old.query(
        "insert into app.permission_rules(organization_id,subject_kind,permission,effect) values ($1,'everyone',$2,'deny')",
        [org, p],
      );
    await old.query(
      "insert into app.permission_rules(organization_id,subject_kind,subject_id,permission,effect) values ($1,'user',$2,'bot.read','deny')",
      [org, owner],
    );
    expect(migrations.filter((n) => n.endsWith("_delegation_sharing"))).toEqual([phase]);
    expect(snapshot(phase).prevIds).toEqual([snapshot(previous.at(-1) ?? "").id]);
    const upgrade = () => runMigrations({ migratorUrl: url("upgrade"), log: () => {} });
    await upgrade();
    await upgrade();
    await runMigrations({
      superuserUrl: url("fresh", "postgres", "postgres"),
      migratorUrl: url("fresh"),
      passwords,
      log: () => {},
    });
    expect(
      (
        await old.query(
          "select status,shadow_reason,consumed_at,decided_by,action_hash from app.approval_requests where id=$1",
          [request],
        )
      ).rows,
    ).toEqual([
      {
        status: "pending",
        shadow_reason: "incidents",
        consumed_at: null,
        decided_by: null,
        action_hash: "b".repeat(64),
      },
    ]);
    expect(
      (await old.query("select path from app.saved_folders where owner_id=$1 order by path", [owner])).rows,
    ).toEqual([{ path: "Notes/" }, { path: "Notes/Week/" }]);
    expect(
      (
        await old.query(
          `select commitment,eligible_ids,obligations,requester_required,confirmed_at,invalidated_at,
      (select count(*)::int from app.approval_votes v where v.approval_id=b.approval_id) votes
      from app.approval_review_bindings b where organization_id=$1 and approval_id=$2`,
          [org, request],
        )
      ).rows,
    ).toEqual([
      {
        commitment: "c".repeat(64),
        eligible_ids: [reviewer],
        obligations,
        requester_required: true,
        confirmed_at: null,
        invalidated_at: null,
        votes: 0,
      },
    ]);
    const tables = await catalog(old);
    expect(tables).toEqual(await catalog(fresh));
    expect(tables.length).toBeGreaterThanOrEqual(39);
    for (const t of tables) {
      expect(t.relrowsecurity && t.relforcerowsecurity, t.relname).toBe(true);
      expect(
        t.constraints.filter(
          (c: string) => c.startsWith("FOREIGN KEY") && !c.startsWith("FOREIGN KEY (organization_id"),
        ),
      ).toEqual([]);
      expect(t.indexes.length).toBeGreaterThan(0);
    }
    for (const name of [
      "delegated_mandates",
      "adaptive_rules",
      "adaptive_activations",
      "file_share_items",
      "public_file_links",
      "personal_exports",
      "saved_file_provenance",
    ])
      expect((await old.query(`select 1 from app.${name} limit 1`)).rowCount).toBe(0);
    const rows = await old.query("select * from app.permission_rules where permission like 'bot.delegate_%'");
    expect(rows.rows.map((r) => r.permission).sort()).toEqual([
      "bot.delegate_configure",
      "bot.delegate_create",
      "bot.delegate_propose",
    ]);
    expect(rows.rows.every((r) => r.effect === "deny" && r.subject_kind === "everyone")).toBe(true);
    const marks = await old.query(
      `select resource_id from app.audit_events where organization_id=$1
       and resource_type='permission_rule' and action='permission_rule.created' and result='success'
       and actor_kind='system' and metadata->>'via'='module_access_backfill'
       and metadata->>'module'='bots'`,
      [org],
    );
    expect(marks.rows.map((r) => r.resource_id).sort()).toEqual(rows.rows.map((r) => r.id).sort());
  } finally {
    for (const link of links) unlinkSync(link);
    rmdirSync(folder);
    await su.end();
    await old.end();
    await fresh.end();
    await container.stop();
  }
}, 180_000);
