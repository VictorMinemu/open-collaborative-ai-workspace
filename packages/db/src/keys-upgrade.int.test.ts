import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR, runMigrations } from "./migrate";
import { POSTGRES_TEST_IMAGE } from "./testing";

it("upgrades existing keys, grants, mailbox and sign-ins without resealing or granting new rights", async () => {
  const migration = "20261216073500_keys";
  using before = mkdtempDisposableSync(join(tmpdir(), "ocw-key-upgrade-"));
  for (const entry of readdirSync(MIGRATIONS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name >= migration) continue;
    const dest = join(before.path, entry.name);
    mkdirSync(dest);
    copyFileSync(join(MIGRATIONS_DIR, entry.name, "migration.sql"), join(dest, "migration.sql"));
  }
  const container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE).start();
  const url = new URL(container.getConnectionUri());
  const passwords = { migrator: randomUUID(), app: randomUUID(), auth: randomUUID() };
  const superUrl = url.href;
  url.username = "ocw_migrator";
  url.password = passwords.migrator;
  const pool = new pg.Pool({ connectionString: url.href });
  try {
    await bootstrapRoles(superUrl, passwords);
    await migrate(drizzle({ client: pool }), { migrationsFolder: before.path });
    const q = (query: string, values: unknown[] = []) => pool.query(query, values);
    const org = randomUUID(),
      user = randomUUID(),
      disabled = randomUUID(),
      agent = randomUUID(),
      item = randomUUID(),
      unit = randomUUID(),
      secret = randomUUID(),
      oldSession = randomUUID(),
      mail = randomUUID(),
      conv = randomUUID(),
      request = randomUUID();
    await q("insert into auth.organization(id,name,slug) values ($1,'Org','legacy')", [org]);
    for (const id of [user, disabled]) {
      await q("insert into auth.user(id,name,email) values ($1,'Member',$2)", [id, `${id}@example.test`]);
      await q(
        "insert into app.org_members(organization_id,user_id,display_name,role,deactivated_at) values ($1,$2,'Member','standard',$3)",
        [org, id, id === disabled ? new Date() : null],
      );
    }
    const key = randomBytes(32),
      iv = randomBytes(12),
      aad = Buffer.from(`${org}:vault:${item}`),
      value = randomBytes(48);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
    await q(
      "insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'key','vault_item',$3,$4,$5),($6,$2,'state','browser_session','c','i','t')",
      [
        secret,
        org,
        encrypted.toString("base64"),
        iv.toString("base64"),
        cipher.getAuthTag().toString("base64"),
        oldSession,
      ],
    );
    await q(
      "insert into app.agents (id,organization_id,name,username,instructions,model_provider,model_id) values ($1,$2,'Bot','bot-test','test','mock','mock-1')",
      [agent, org],
    );
    for (const [id, scope, owner, handle] of [
      [item, "personal", user, "k_abcdefghij"],
      [unit, "unit", null, "k_unitkeyabc"],
    ]) {
      await q(
        `insert into app.vault_items (id,organization_id,scope,owner_user_id,name,handle,kind,injection,allowed_hosts,secret_ref,created_by)
        values ($1,$2,$3,$4,'Test',$5,'api_key','{"header":"Authorization","scheme":"bearer"}','{erp.example.test}',$6,$7)`,
        [id, org, scope, owner, handle, { provider: "db", secretId: secret, organizationId: org }, user],
      );
      await q(
        "insert into app.agent_vault_grants(organization_id,agent_id,vault_item_id,created_by) values ($1,$2,$3,$4)",
        [org, agent, id, user],
      );
    }
    await q(
      "insert into app.conversations(id,organization_id,kind,name,slug,created_by) values ($1,$2,'channel','News','news',$3)",
      [conv, org, user],
    );
    await q(
      "insert into app.automations(id,organization_id,name,agent_id,run_as_user_id,created_by,trigger_kind,target_kind,conversation_id,inbound_action,inbound_ask_bot) values ($1,$2,'Test',$3,$4,$4,'mail','channel',$5,'post',false)",
      [mail, org, agent, user, conv],
    );
    await q(
      "insert into app.mailboxes(organization_id,automation_id,owner_user_id,vault_item_id,host,port,folder,poll_interval_minutes) values ($1,$2,$3,$4,'imap.example.test',993,'INBOX',5)",
      [org, mail, user, unit],
    );
    await q(
      "insert into app.browser_sessions(organization_id,user_id,agent_id,site_key,secret_id,expires_at) values ($1,$2,$3,'example.test',$4,now()+interval '1 hour')",
      [org, disabled, agent, oldSession],
    );
    await q(
      "insert into app.tool_approval_policies(organization_id,tool_pattern,mode) values ($1,'ocw_http_request','always')",
      [org],
    );
    await q(
      "insert into app.approval_requests(id,organization_id,kind,mode,resource_type,resource_id,action_hash,requested_for_user_id,expires_at) values ($1,$2,'tool.call','grant','tool_call',$3,$4,$5,now()+interval '5 minutes')",
      [request, org, randomUUID(), "a".repeat(64), user],
    );
    await runMigrations({ migratorUrl: url.href, log: () => {} });
    expect((await q("select revision from app.vault_items")).rows).toEqual([
      { revision: 1 },
      { revision: 1 },
    ]);
    const sealed = (await q("select ciphertext,iv,tag from app.secrets where id=$1", [secret])).rows[0];
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    expect(
      Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]).equals(
        value,
      ),
    ).toBe(true);
    expect((await q("select vault_item_id from app.mailboxes")).rows).toEqual([{ vault_item_id: unit }]);
    expect((await q("select agent_id from app.agent_vault_grants")).rowCount).toBe(2);
    expect((await q("select status from app.approval_requests where id=$1", [request])).rows).toEqual([
      { status: "pending" },
    ]);
    expect((await q("select quorum from app.tool_approval_policies")).rows).toEqual([{ quorum: null }]);
    expect((await q("select profile_id from app.browser_sessions")).rows).toEqual([{ profile_id: null }]);
    for (const table of [
      "key_use_grants",
      "approval_votes",
      "signin_profile_grants",
      "mcp_subject_links",
      "mcp_user_consents",
    ])
      expect((await q(`select count(*)::int as n from app.${table}`)).rows[0].n).toBe(0);
  } finally {
    await pool.end();
    await container.stop();
  }
});
