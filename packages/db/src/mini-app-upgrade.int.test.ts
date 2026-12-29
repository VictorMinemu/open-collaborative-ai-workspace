import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR, runMigrations } from "./migrate";
import { seedMiniAppTenant } from "./mini-app-fixture";
import { startEmptyTestDatabase } from "./testing";

const names = readdirSync(MIGRATIONS_DIR)
  .filter((n) => /^\d{14}_/.test(n))
  .sort();
const target = names.findIndex((n) => n.endsWith("_mini_apps"));
function ancestry() {
  expect(target).toBeGreaterThan(0);
  const read = (index: number): { id: string; prevIds: string[] } =>
    JSON.parse(readFileSync(join(MIGRATIONS_DIR, names[index] ?? "", "snapshot.json"), "utf8"));
  const previous = read(target - 1);
  expect(read(target).prevIds).toEqual([previous.id]);
  expect(read(target).id).not.toBe(previous.id);
  expect(read(target).prevIds).not.toContain(read(target - 2).id);
}
it("has a single direct predecessor", ancestry);

it("upgrades the immediate predecessor without altering existing Files, questions, skills or approvals and reapplies policy SQL", async () => {
  ancestry();
  const container = await startEmptyTestDatabase();
  const passwords = { migrator: "mini-migrator-test", app: "mini-app-test", auth: "mini-auth-test" };
  const url = new URL(container.superuserUrl);
  url.username = "ocw_migrator";
  url.password = passwords.migrator;
  const migratorUrl = String(url);
  const pool = new pg.Pool({ connectionString: migratorUrl, max: 1 });
  const folder = mkdtempSync(join(tmpdir(), "mini-app-upgrade-"));
  const links: string[] = [];
  try {
    await bootstrapRoles(container.superuserUrl, passwords);
    for (const name of names.slice(0, target)) {
      const link = join(folder, name);
      symlinkSync(join(MIGRATIONS_DIR, name), link, "junction");
      links.push(link);
    }
    await migrate(drizzle({ client: pool }), { migrationsFolder: folder });
    const org = randomUUID(),
      user = randomUUID(),
      chat = randomUUID(),
      agent = randomUUID(),
      message = randomUUID(),
      event = randomUUID();
    const m = await pool.connect();
    try {
      await seedMiniAppTenant(m, org, user);
      await m.query(
        "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id) values($1,$2,'Helper','helper','x','mock','mock-1')",
        [agent, org],
      );
      await m.query(
        "insert into app.conversations(id,organization_id,kind,name,slug) values($1,$2,'channel','Visits','visits')",
        [chat, org],
      );
      await m.query(
        "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body) values($1,$2,$3,1,'agent',$4,'Question')",
        [message, org, chat, agent],
      );
      await m.query(
        "insert into app.message_cards(message_id,organization_id,conversation_id,agent_id,kind,title,status,platform_owned) values($1,$2,$3,$4,'question','Choose','pending',true)",
        [message, org, chat, agent],
      );
      await m.query(
        "insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id) values($1,$2,$3,$4,$5,'channel',$6)",
        [event, org, agent, user, chat, message],
      );
      await m.query(
        "insert into app.agent_questions(organization_id,agent_id,asked_user_id,conversation_id,card_message_id,event_id,question,options,expires_at) values($1,$2,$3,$4,$5,$6,'Where?', '[\"East\",\"West\"]',now()+interval '7 days')",
        [org, agent, user, chat, message, event],
      );
      await m.query(
        "insert into app.saved_files(organization_id,owner_user_id,name,object_key,size_bytes,content_type,sha256) values($1,$2,'visit.txt','k',1,'text/plain',repeat('a',64))",
        [org, user],
      );
      await m.query(
        "insert into app.skills(organization_id,owner_user_id,scope,name,title,description) values($1,$2,'personal','visit-log','Visits','Site visits')",
        [org, user],
      );
      await m.query(
        "insert into app.approval_requests(organization_id,kind,mode,resource_type,resource_id,action_hash,expires_at) values($1,'memory.write','server_apply','memory_proposal',$2,repeat('b',64),now()+interval '7 days')",
        [org, randomUUID()],
      );
    } finally {
      m.release();
    }
    const rows = () =>
      Promise.all(
        ["saved_files", "skills", "message_cards", "agent_questions", "approval_requests"].map(
          async (name) => (await pool.query("select * from app." + name)).rows,
        ),
      );
    const before = await rows();
    for (const records of before) expect(records).toHaveLength(1);
    // Existing files predate chat exports. The new nullable coordinates must stay empty.
    const expected = before.map((records, i) =>
      i === 0
        ? records.map((row) => ({ ...row, export_key: null, export_identity: null }))
        : i === 1
          ? // 07.45: catalog skills add two nullable columns; an existing skill keeps them empty.
            records.map((row) => ({ ...row, catalog_key: null, catalog_sha256: null }))
          : i === 4
            ? // ADR-0150: no message approved a request made before chat consent.
              records.map((row) => ({
                ...row,
                consent_message_id: null,
                consent_scope: null,
                consent_digest: null,
              }))
            : records,
    );
    for (let pass = 0; pass < 2; pass++) {
      await runMigrations({ migratorUrl, log: () => {} });
      expect(await rows()).toEqual(expected);
      expect((await pool.query("select * from app.mini_apps")).rowCount).toBe(0);
    }
  } finally {
    await pool.end();
    await container.stop();
    for (const link of links) unlinkSync(link);
    rmdirSync(folder);
  }
});
