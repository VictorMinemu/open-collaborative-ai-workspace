import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ConnectorAccountLabel, connectorLabelKey } from "@ocw/contracts";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR, runMigrations } from "./migrate";
import { POSTGRES_TEST_IMAGE } from "./testing";

async function beforeAccounts(pool: pg.Pool) {
  const folders = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{14}_/.test(name));
  const phase = folders.filter((name) => name.endsWith("_files_activity"));
  expect(phase).toHaveLength(1);
  const root = mkdtempSync(join(import.meta.dirname, ".before-accounts-"));
  const links: string[] = [];
  try {
    for (const name of folders.filter((name) => name < (phase[0] ?? ""))) {
      const target = join(root, name);
      symlinkSync(join(MIGRATIONS_DIR, name), target, "junction");
      links.push(target);
    }
    await migrate(drizzle({ client: pool }), { migrationsFolder: root });
  } finally {
    for (const link of links) unlinkSync(link);
    rmdirSync(root);
  }
}

it("upgrades real single-account rows and their shares, keeping labels usable and sealed bytes unchanged", async () => {
  const container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
    .withDatabase("ocw")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();
  const passwords = { migrator: "files-migrator-test", app: "files-app-test", auth: "files-auth-test" };
  const url = (name: string, pw: string) =>
    "postgres://" + name + ":" + pw + "@" + container.getHost() + ":" + container.getPort() + "/ocw";
  const migratorUrl = url("ocw_migrator", passwords.migrator);
  const pool = new pg.Pool({ connectionString: migratorUrl, max: 1 });
  try {
    await bootstrapRoles(url("postgres", "postgres"), passwords);
    await beforeAccounts(pool);
    const org = randomUUID(),
      server = randomUUID(),
      chat = randomUUID();
    await pool.query("insert into auth.organization(id,name,slug) values($1,'Test',$2)", [org, org]);
    await pool.query(
      "insert into app.mcp_servers(id,organization_id,name,safe_name,transport,url,auth_mode,member_header_name) values ($1,$2,'Ledger','mabcd1234','streamable-http','https://example.test/mcp','per_member_secret','Authorization')",
      [server, org],
    );
    await pool.query(
      "insert into app.conversations(id,organization_id,kind,name,slug) values ($1,$2,'channel','General','general')",
      [chat, org],
    );
    const agent = randomUUID(),
      column = randomUUID();
    await pool.query(
      "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id) values($1,$2,'Watch','watch','Check records','mock','mock-1')",
      [agent, org],
    );
    await pool.query("update app.conversations set layout='board' where id=$1", [chat]);
    await pool.query(
      "insert into app.boards(conversation_id,organization_id,prefix,naming_rule,fields,last_number) values($1,$2,'ORD','{summary}','[]',0)",
      [chat, org],
    );
    await pool.query(
      "insert into app.board_columns(id,organization_id,conversation_id,name,rank,category) values($1,$2,$3,'Open','a0','backlog')",
      [column, org, chat],
    );
    const fixtures = [
      { source: "  Montréal  ", name: "Montréal" },
      { source: null, name: "Account 1" },
      { source: "Défault", name: "Account 1" },
      { source: "\u2066Personal\u2069", name: "Personal" },
      { source: "Ops".repeat(25), name: "Ops".repeat(20) },
    ];
    const rows = [];
    for (const fixture of fixtures) {
      const user = randomUUID(),
        account = randomUUID(),
        secret = randomUUID(),
        sealed = randomUUID();
      await pool.query("insert into auth.user(id,name,email) values($1,'Test',$2)", [
        user,
        user + "@ocw.test",
      ]);
      await pool.query(
        "insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'Demo','connector_credential',$3,'iv','tag')",
        [secret, org, sealed],
      );
      await pool.query(
        "insert into app.connector_connections(id,organization_id,user_id,server_id,secret_id,account_label,status) values ($1,$2,$3,$4,$5,$6,'connected')",
        [account, org, user, server, secret, fixture.source],
      );
      await pool.query(
        "insert into app.member_account_shares(organization_id,user_id,conversation_id,resource_kind,resource_id,readers_at_grant) values($1,$2,$3,'connector',$4,2)",
        [org, user, chat, server],
      );
      const message = randomUUID(),
        seq = rows.length + 1;
      await pool.query(
        "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body) values($1,$2,$3,$4,'user',$5,'Order')",
        [message, org, chat, seq, user],
      );
      await pool.query(
        "insert into app.board_cards(message_id,organization_id,conversation_id,column_id,rank,title,title_source,description,number,fields) values($1,$2,$3,$4,$5,'Order','auto','Order',$6,'{}')",
        [message, org, chat, column, `a${seq}`, seq],
      );
      await pool.query(
        `insert into app.watched_records(organization_id,card_message_id,conversation_id,agent_id,mcp_server_id,external_ref,read_tool,id_arg,fields,check_as_user_id,check_interval_minutes,created_by)
        values($1,$2,$3,$4,$5,'SO-1','get_order','id','[{"pointer":"/status","label":"Status"}]',$6,60,$6)`,
        [org, message, chat, agent, server, user],
      );
      rows.push({ ...fixture, user, account, secret, sealed, message });
    }
    await runMigrations({ migratorUrl, log: () => {} });
    // The pre-migration seeds above run on the earlier schema; at head the account is read where every account lives now
    // (07.40): a member-custody row of connector_accounts with the same id.
    for (const row of rows) {
      const [saved] = (
        await pool.query(
          "select c.custody,c.audience_kind,c.method,c.owner_user_id,c.label,c.label_key,c.account_label,c.is_default,c.aad_form,c.secret_id,s.ciphertext,h.resource_id from app.connector_accounts c join app.secrets s on s.id=c.secret_id join app.member_account_shares h on h.user_id=c.owner_user_id and h.resource_kind='connector' where c.id=$1",
          [row.account],
        )
      ).rows;
      expect(saved).toEqual({
        custody: "member",
        audience_kind: "owner",
        method: "secret",
        owner_user_id: row.user,
        label: row.name,
        label_key: connectorLabelKey(row.name),
        account_label: row.source,
        is_default: true,
        aad_form: 1,
        secret_id: row.secret,
        ciphertext: row.sealed,
        resource_id: row.account,
      });
      expect(ConnectorAccountLabel.safeParse(saved.label).success).toBe(true);
      const watches = await pool.query(
        "select check_connection_id from app.watched_records where card_message_id=$1",
        [row.message],
      );
      expect(watches.rows).toEqual([{ check_connection_id: row.account }]);
    }
  } finally {
    await pool.end();
    await container.stop();
  }
}, 180000);
