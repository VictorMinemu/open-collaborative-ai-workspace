import { randomBytes, randomUUID } from "node:crypto";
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

// Phase 07.40 (D-05, CC-05, success criterion 3): migration A must lose nothing. A real database is migrated to the
// folder just before `_connector_accounts`, seeded with every legacy account shape and every row that names an
// account id, then upgraded to head. Ids, secret references, connected_at, authorization ids and sealed bytes must be
// unchanged, and every reference must still join its account.

async function beforeConnectorAccounts(pool: pg.Pool) {
  const folders = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{14}_/.test(name));
  const phase = folders.filter((name) => name.endsWith("_connector_accounts"));
  expect(phase).toHaveLength(1);
  const root = mkdtempSync(join(import.meta.dirname, ".before-connector-accounts-"));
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

type Expected = {
  id: string;
  server: string;
  custody: "member" | "org" | "bot";
  audience: "owner" | "company" | "bot";
  method: "oauth" | "secret" | "client_credentials";
  aadForm: number;
  owner: string | null;
  agent: string | null;
  label: string;
  isDefault: boolean;
  status: string;
  secret: string | null;
  accountLabel: string | null;
  connectedAt: string;
  scopes: string[];
  /** Member rows keep their authorization id; organization and bot rows never had one. */
  authorization: string | null;
};

it("upgrades every legacy member, organization and bot account losslessly and keeps every reference joining", async () => {
  const container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE)
    .withDatabase("ocw")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();
  const passwords = {
    migrator: "accounts-migrator-test",
    app: "accounts-app-test",
    auth: "accounts-auth-test",
  };
  const url = (name: string, pw: string) =>
    `postgres://${name}:${pw}@${container.getHost()}:${container.getPort()}/ocw`;
  const migratorUrl = url("ocw_migrator", passwords.migrator);
  const pool = new pg.Pool({ connectionString: migratorUrl, max: 1 });
  try {
    await bootstrapRoles(url("postgres", "postgres"), passwords);
    await beforeConnectorAccounts(pool);
    const before = await pool.query("select to_regclass('app.connector_accounts') as t");
    expect(before.rows).toEqual([{ t: null }]);

    const org = randomUUID(),
      alice = randomUUID(),
      bruno = randomUUID(),
      agent = randomUUID(),
      chat = randomUUID();
    const q = (text: string, values: unknown[] = []) => pool.query(text, values);
    await q("insert into auth.organization(id,name,slug) values($1,'Test',$2)", [org, org]);
    for (const [user, name] of [
      [alice, "Alice"],
      [bruno, "Bruno"],
    ] as const) {
      await q("insert into auth.user(id,name,email) values($1,$2,$3)", [user, name, `${user}@ocw.test`]);
      await q(
        "insert into app.org_members(organization_id,user_id,role,display_name) values($1,$2,'standard',$3)",
        [org, user, name],
      );
    }
    await q(
      "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id) values($1,$2,'Ops','ops','Help','mock','mock-1')",
      [agent, org],
    );
    await q(
      "insert into app.conversations(id,organization_id,kind,name,slug) values ($1,$2,'channel','General','general')",
      [chat, org],
    );

    // One server per auth mode. `org_secret` renders headers in the cell and must produce no account (R-07).
    const servers = {
      memberOauth: randomUUID(),
      memberSecret: randomUUID(),
      orgOauth: randomUUID(),
      orgClient: randomUUID(),
      orgSecret: randomUUID(),
    };
    const server = (id: string, name: string, safe: string, mode: string, header: string | null) =>
      q(
        "insert into app.mcp_servers(id,organization_id,name,safe_name,transport,url,auth_mode,member_header_name) values ($1,$2,$3,$4,'streamable-http','https://example.test/mcp',$5,$6)",
        [id, org, name, safe, mode, header],
      );
    await server(servers.memberOauth, "Calendar", "m00000001", "per_member_oauth", null);
    await server(servers.memberSecret, "Ledger", "m00000002", "per_member_secret", "Authorization");
    await server(servers.orgOauth, "Helpdesk", "m00000003", "org_oauth", null);
    await server(servers.orgClient, "Billing", "m00000004", "org_client_credentials", null);
    await server(servers.orgSecret, "Search", "m00000005", "org_secret", null);

    // Sealed bundles with fixed random bytes: the upgrade must never open, copy or re-seal them.
    const sealed = async () => {
      const id = randomUUID();
      await q(
        "insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'Connector','connector_credential',$3,$4,$5)",
        [
          id,
          org,
          randomBytes(48).toString("base64"),
          randomBytes(12).toString("base64"),
          randomBytes(16).toString("base64"),
        ],
      );
      return id;
    };
    const secretRows = async () =>
      (
        await q(
          "select id,ciphertext,iv,tag,kind,name from app.secrets where organization_id=$1 order by id",
          [org],
        )
      ).rows;

    const expected: Expected[] = [];
    let minute = 0;
    const at = () => `2026-0${1 + (minute % 9)}-1${minute++ % 10} 08:0${minute % 10}:07.123456+00`;

    // Member accounts: AAD form 1 (legacy, default) and form 2 (named), plus a form-2 key on a secret server.
    const member = async (
      user: string,
      srv: string,
      label: string,
      isDefault: boolean,
      aadForm: 1 | 2,
      method: "oauth" | "secret",
      status: "connected" | "needs_reconnect",
    ) => {
      const id = randomUUID(),
        secret = await sealed(),
        authorization = randomUUID(),
        connectedAt = at();
      await q(
        `insert into app.connector_connections(id,organization_id,user_id,server_id,secret_id,label,label_key,is_default,aad_form,
           authorization_id,status,issuer,client_id,scopes,account_label,connected_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'https://issuer.test','client-1',$12,$13,$14)`,
        [
          id,
          org,
          user,
          srv,
          secret,
          label,
          connectorLabelKey(label),
          isDefault,
          aadForm,
          authorization,
          status,
          ["read", "write"],
          `${label.toLowerCase()}@example.test`,
          connectedAt,
        ],
      );
      expected.push({
        id,
        server: srv,
        custody: "member",
        audience: "owner",
        method,
        aadForm,
        owner: user,
        agent: null,
        label,
        isDefault,
        status,
        secret,
        accountLabel: `${label.toLowerCase()}@example.test`,
        connectedAt,
        scopes: ["read", "write"],
        authorization,
      });
      return id;
    };
    const aliceWork = await member(alice, servers.memberOauth, "Work", true, 1, "oauth", "connected");
    const alicePersonal = await member(
      alice,
      servers.memberOauth,
      "Personal",
      false,
      2,
      "oauth",
      "needs_reconnect",
    );
    const brunoKey = await member(bruno, servers.memberSecret, "Ledger key", true, 2, "secret", "connected");

    // Organization accounts: an OAuth one with a provider name needing cleaning, a client-credentials one whose
    // display name is reserved ("Default"), so it falls back to "Company".
    const orgAccount = async (
      srv: string,
      method: "oauth" | "client_credentials",
      accountLabel: string | null,
      label: string,
    ) => {
      const id = randomUUID(),
        secret = await sealed(),
        connectedAt = at();
      await q(
        `insert into app.connector_org_connections(id,organization_id,server_id,method,status,secret_id,issuer,client_id,token_endpoint,
           scopes,account_label,connected_by,connected_at)
         values ($1,$2,$3,$4,'connected',$5,'https://issuer.test','client-org',$6,$7,$8,$9,$10)`,
        [
          id,
          org,
          srv,
          method,
          secret,
          method === "client_credentials" ? "https://issuer.test/token" : null,
          ["tickets"],
          accountLabel,
          alice,
          connectedAt,
        ],
      );
      expected.push({
        id,
        server: srv,
        custody: "org",
        audience: "company",
        method,
        aadForm: 3,
        owner: null,
        agent: null,
        label,
        isDefault: false,
        status: "connected",
        secret,
        accountLabel,
        connectedAt,
        scopes: ["tickets"],
        authorization: null,
      });
      return id;
    };
    const orgOauth = await orgAccount(
      servers.orgOauth,
      "oauth",
      "  Info@Example.com\u2066 ",
      "Info@Example.com",
    );
    await orgAccount(servers.orgClient, "client_credentials", "Default", "Company");

    // Bot accounts: one pending (no secret, no name yet) and one connected with a zero-width character in its name.
    const botAccount = async (
      srv: string,
      method: "oauth" | "secret",
      status: "pending" | "connected",
      connectedAs: string | null,
      label: string,
    ) => {
      const id = randomUUID(),
        secret = status === "connected" ? await sealed() : null,
        connectedAt = at();
      await q(
        `insert into app.connector_bot_connections(id,organization_id,agent_id,server_id,status,secret_id,connected_by,connected_as,
           scopes,connected_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, org, agent, srv, status, secret, bruno, connectedAs, ["mail"], connectedAt],
      );
      expected.push({
        id,
        server: srv,
        custody: "bot",
        audience: "bot",
        method,
        aadForm: 5,
        owner: null,
        agent,
        label,
        isDefault: false,
        status,
        secret,
        accountLabel: connectedAs,
        connectedAt,
        scopes: ["mail"],
        authorization: null,
      });
      return id;
    };
    await botAccount(servers.memberOauth, "oauth", "pending", null, "Bot account");
    const botConnected = await botAccount(
      servers.memberSecret,
      "secret",
      "connected",
      " Soporte\u200B Bot ",
      "Soporte Bot",
    );

    // R-07: stray rows on an org_secret server (left over from an earlier auth mode) must not become accounts.
    const strayOrgSecret = randomUUID();
    await q(
      "insert into app.connector_org_connections(id,organization_id,server_id,method,status,secret_id,connected_at) values ($1,$2,$3,'oauth','connected',$4,now())",
      [strayOrgSecret, org, servers.orgSecret, await sealed()],
    );

    // Every table that names an account id.
    await q(
      "insert into app.member_account_shares(organization_id,user_id,conversation_id,resource_kind,resource_id,readers_at_grant) values($1,$2,$3,'connector',$4,2)",
      [org, alice, chat, aliceWork],
    );
    for (const [connection, tool] of [
      [alicePersonal, "m00000001__list_events"],
      [orgOauth, "m00000003__create_ticket"],
      [botConnected, "m00000002__post_entry"],
    ] as const) {
      await q(
        `insert into app.tool_call_approvals(organization_id,connection_id,agent_id,requested_for_user_id,conversation_id,event_id,tool,
           source_kind,source_id,target,arguments_canonical,arguments_sha256,action_hash,tainted)
         values ($1,$2,$3,$4,$5,uuidv7(),$6,'mcp',$7,'example.test','{}',repeat('a',64),repeat('b',64),false)`,
        [org, connection, agent, alice, chat, tool, servers.memberOauth],
      );
    }
    await q(
      `insert into app.meeting_intakes(organization_id,owner_user_id,server_id,connection_id,source,source_version,login_id,external_id,
         revision,expires_at)
       values ($1,$2,$3,$4,'recording',repeat('c',64),'session','rec-1','r1',now()+interval '1 hour')`,
      [org, alice, servers.memberOauth, aliceWork],
    );
    await q(
      "insert into app.meeting_calendars(organization_id,owner_user_id,server_id,connection_id,calendar_id,source_version) values ($1,$2,$3,$4,'primary',repeat('d',64))",
      [org, alice, servers.memberOauth, alicePersonal],
    );
    const column = randomUUID(),
      card = randomUUID();
    await q("update app.conversations set layout='board' where id=$1", [chat]);
    await q(
      "insert into app.boards(conversation_id,organization_id,prefix,naming_rule,fields,last_number) values($1,$2,'ORD','{summary}','[]',0)",
      [chat, org],
    );
    await q(
      "insert into app.board_columns(id,organization_id,conversation_id,name,rank,category) values($1,$2,$3,'Open','a0','backlog')",
      [column, org, chat],
    );
    await q(
      "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body) values($1,$2,$3,1,'user',$4,'Order')",
      [card, org, chat, bruno],
    );
    await q(
      "insert into app.board_cards(message_id,organization_id,conversation_id,column_id,rank,title,title_source,description,number,fields) values($1,$2,$3,$4,'a1','Order','auto','Order',1,'{}')",
      [card, org, chat, column],
    );
    await q(
      `insert into app.watched_records(organization_id,card_message_id,conversation_id,agent_id,mcp_server_id,external_ref,read_tool,id_arg,fields,
         check_as_user_id,check_connection_id,check_interval_minutes,created_by)
       values($1,$2,$3,$4,$5,'SO-1','get_order','id','[{"pointer":"/status","label":"Status"}]',$6,$7,60,$6)`,
      [org, card, chat, agent, servers.memberSecret, bruno, brunoKey],
    );
    const automation = randomUUID();
    await q(
      `insert into app.automations(id,organization_id,name,agent_id,run_as_user_id,created_by,instructions,trigger_kind,schedule_cron,time_zone,
         target_kind,next_run_at)
       values($1,$2,'Daily',$3,$4,$4,'Check','schedule','0 9 * * 1-5','UTC','dm',now()+interval '1 hour')`,
      [automation, org, agent, alice],
    );
    const failure = async (kind: "member" | "organization" | "bot", srv: string, connection: string) => {
      const run = randomUUID();
      await q(
        "insert into app.automation_runs(id,organization_id,automation_id,trigger,status) values ($1,$2,$3,'manual','failed')",
        [run, org, automation],
      );
      await q(
        `insert into app.background_failures(organization_id,user_id,agent_id,automation_id,run_id,cause,connection_kind,server_id,connection_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          org,
          alice,
          agent,
          automation,
          run,
          kind === "member" ? "connection_lost" : "managed_connection_lost",
          kind,
          srv,
          connection,
        ],
      );
    };
    await failure("member", servers.memberOauth, aliceWork);
    await failure("organization", servers.orgOauth, orgOauth);
    await failure("bot", servers.memberSecret, botConnected);

    // Snapshot everything the upgrade must leave untouched.
    const legacy = async () => ({
      member: (await q("select * from app.connector_connections where organization_id=$1 order by id", [org]))
        .rows,
      organization: (
        await q("select * from app.connector_org_connections where organization_id=$1 order by id", [org])
      ).rows,
      bot: (
        await q("select * from app.connector_bot_connections where organization_id=$1 order by id", [org])
      ).rows,
    });
    const references = async () => ({
      shares: (
        await q("select id,resource_id from app.member_account_shares where organization_id=$1 order by id", [
          org,
        ])
      ).rows,
      approvals: (
        await q("select id,connection_id from app.tool_call_approvals where organization_id=$1 order by id", [
          org,
        ])
      ).rows,
      intakes: (
        await q("select id,connection_id from app.meeting_intakes where organization_id=$1 order by id", [
          org,
        ])
      ).rows,
      calendars: (
        await q("select id,connection_id from app.meeting_calendars where organization_id=$1 order by id", [
          org,
        ])
      ).rows,
      watches: (
        await q(
          "select id,check_connection_id from app.watched_records where organization_id=$1 order by id",
          [org],
        )
      ).rows,
      failures: (
        await q(
          "select id,connection_kind,server_id,connection_id from app.background_failures where organization_id=$1 order by id",
          [org],
        )
      ).rows,
    });
    const secretsBefore = await secretRows();
    const legacyBefore = await legacy();
    const referencesBefore = await references();
    expect(legacyBefore.member).toHaveLength(3);
    expect(legacyBefore.organization).toHaveLength(3);
    expect(legacyBefore.bot).toHaveLength(2);
    expect(referencesBefore.failures).toHaveLength(3);

    // Head runs both 07.40 migrations: the backfill (A), then the drop of the earlier tables and their functions (B).
    await runMigrations({ migratorUrl, log: () => {} });

    // The sealed bytes and every reference are byte-identical.
    expect(await secretRows()).toEqual(secretsBefore);
    expect(await references()).toEqual(referencesBefore);

    // The earlier tables, their clearing functions and their mirror functions are gone (D-05, migration B).
    expect(
      (
        await q(
          `select to_regclass('app.connector_connections')::text as member,
                  to_regclass('app.connector_org_connections')::text as organization,
                  to_regclass('app.connector_bot_connections')::text as bot,
                  to_regprocedure('app.clear_connector_connections(uuid)')::text as clear_member,
                  to_regprocedure('app.clear_connector_bot_connections(uuid,uuid)')::text as clear_bot,
                  to_regprocedure('app.mirror_connector_connection()')::text as mirror_member,
                  to_regprocedure('app.mirror_connector_org_connection()')::text as mirror_org,
                  to_regprocedure('app.mirror_connector_bot_connection()')::text as mirror_bot`,
        )
      ).rows,
    ).toEqual([
      {
        member: null,
        organization: null,
        bot: null,
        clear_member: null,
        clear_bot: null,
        mirror_member: null,
        mirror_org: null,
        mirror_bot: null,
      },
    ]);

    // Every column the earlier rows held survives on the account with the same id (org_secret rows never had one).
    const survivors = (
      await q("select * from app.connector_accounts where organization_id=$1 order by id", [org])
    ).rows as Record<string, unknown>[];
    const kept = (row: Record<string, unknown>) => {
      const got = survivors.find((account) => account.id === row.id);
      expect(got, `account ${String(row.id)}`).toBeDefined();
      return got;
    };
    const common = (row: Record<string, unknown>) => ({
      server_id: row.server_id,
      secret_id: row.secret_id,
      status: row.status,
      issuer: row.issuer,
      client_id: row.client_id,
      scopes: row.scopes,
      access_expires_at: row.access_expires_at,
      last_error: row.last_error,
      connected_at: row.connected_at,
      last_used_at: row.last_used_at,
    });
    for (const row of legacyBefore.member) {
      expect(kept(row)).toMatchObject({
        ...common(row),
        custody: "member",
        owner_user_id: row.user_id,
        label: row.label,
        is_default: row.is_default,
        aad_form: row.aad_form,
        authorization_id: row.authorization_id,
        account_label: row.account_label,
        updated_at: row.updated_at,
      });
    }
    const orgRows = legacyBefore.organization.filter((row) => row.server_id !== servers.orgSecret);
    expect(orgRows).toHaveLength(2);
    for (const row of orgRows) {
      expect(kept(row)).toMatchObject({
        ...common(row),
        custody: "org",
        method: row.method,
        token_endpoint: row.token_endpoint,
        account_label: row.account_label,
        created_by: row.connected_by,
        updated_at: row.updated_at,
      });
    }
    for (const row of legacyBefore.bot) {
      expect(kept(row)).toMatchObject({
        ...common(row),
        custody: "bot",
        agent_id: row.agent_id,
        account_label: row.connected_as,
        created_by: row.connected_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
      });
    }

    // One account per legacy row (org_secret excluded), with the same identity and the mapped custody.
    const accounts = (
      await q(
        `select id,server_id,custody,audience_kind,method,aad_form,owner_user_id,agent_id,label,label_key,is_default,status,secret_id,
           account_label,connected_at::text as connected_at,scopes,authorization_id
         from app.connector_accounts where organization_id=$1 order by id`,
        [org],
      )
    ).rows;
    expect(accounts).toHaveLength(expected.length);
    for (const want of expected) {
      const got = accounts.find((row) => row.id === want.id);
      expect(got, `account ${want.id} (${want.custody} ${want.label})`).toBeDefined();
      expect(got).toMatchObject({
        server_id: want.server,
        custody: want.custody,
        audience_kind: want.audience,
        method: want.method,
        aad_form: want.aadForm,
        owner_user_id: want.owner,
        agent_id: want.agent,
        label: want.label,
        label_key: connectorLabelKey(want.label),
        is_default: want.isDefault,
        status: want.status,
        secret_id: want.secret,
        account_label: want.accountLabel,
        connected_at: (await q("select $1::timestamptz::text as t", [want.connectedAt])).rows[0].t,
        scopes: want.scopes,
      });
      if (want.authorization) expect(got.authorization_id).toBe(want.authorization);
      expect(ConnectorAccountLabel.safeParse(got.label).success).toBe(true);
    }
    expect(
      (
        await q("select count(*)::int as n from app.connector_accounts where server_id=$1", [
          servers.orgSecret,
        ])
      ).rows,
    ).toEqual([{ n: 0 }]);
    expect(accounts.some((row) => row.id === strayOrgSecret)).toBe(false);
    expect(
      (await q("select * from app.connector_account_audiences where organization_id=$1", [org])).rows,
    ).toEqual([]);

    // Every reference still joins its account by id, with the matching custody and owner.
    const joined = async (sql: string) => (await q(sql, [org])).rows[0]?.n;
    expect(
      await joined(
        "select count(*)::int as n from app.member_account_shares s join app.connector_accounts a on a.organization_id=s.organization_id and a.id=s.resource_id and a.owner_user_id=s.user_id where s.organization_id=$1",
      ),
    ).toBe(1);
    expect(
      await joined(
        "select count(*)::int as n from app.tool_call_approvals t join app.connector_accounts a on a.organization_id=t.organization_id and a.id=t.connection_id where t.organization_id=$1",
      ),
    ).toBe(3);
    expect(
      await joined(
        "select count(*)::int as n from app.meeting_intakes i join app.connector_accounts a on (a.organization_id,a.owner_user_id,a.server_id,a.id)=(i.organization_id,i.owner_user_id,i.server_id,i.connection_id) where i.organization_id=$1",
      ),
    ).toBe(1);
    expect(
      await joined(
        "select count(*)::int as n from app.meeting_calendars c join app.connector_accounts a on (a.organization_id,a.owner_user_id,a.server_id,a.id)=(c.organization_id,c.owner_user_id,c.server_id,c.connection_id) where c.organization_id=$1",
      ),
    ).toBe(1);
    expect(
      await joined(
        "select count(*)::int as n from app.watched_records w join app.connector_accounts a on a.organization_id=w.organization_id and a.id=w.check_connection_id and a.owner_user_id=w.check_as_user_id and a.server_id=w.mcp_server_id where w.organization_id=$1",
      ),
    ).toBe(1);
    expect(
      await joined(
        `select count(*)::int as n from app.background_failures f join app.connector_accounts a on a.organization_id=f.organization_id
           and a.server_id=f.server_id and a.id=f.connection_id
           and ((f.connection_kind='member' and a.custody='member' and a.owner_user_id=f.user_id)
             or (f.connection_kind='organization' and a.custody='org')
             or (f.connection_kind='bot' and a.custody='bot' and a.agent_id=f.agent_id))
         where f.organization_id=$1`,
      ),
    ).toBe(3);

    // Both meeting foreign keys now target the one account table.
    expect(
      (
        await q(
          "select conname, confrelid::regclass::text as target from pg_constraint where conname in ('meeting_intakes_account_fk','meeting_calendars_account_fk') order by conname",
        )
      ).rows,
    ).toEqual([
      { conname: "meeting_calendars_account_fk", target: "app.connector_accounts" },
      { conname: "meeting_intakes_account_fk", target: "app.connector_accounts" },
    ]);

    // The upgraded identity check accepts a new failure naming a preserved account id and refuses a wrong custody.
    const run = randomUUID();
    await q(
      "insert into app.automation_runs(id,organization_id,automation_id,trigger,status) values ($1,$2,$3,'manual','failed')",
      [run, org, automation],
    );
    const insertFailure = (kind: string, srv: string, connection: string, runId: string) =>
      q(
        `insert into app.background_failures(organization_id,user_id,agent_id,automation_id,run_id,cause,connection_kind,server_id,connection_id)
         values ($1,$2,$3,$4,$5,'managed_connection_lost',$6,$7,$8)`,
        [org, alice, agent, automation, runId, kind, srv, connection],
      );
    await expect(insertFailure("organization", servers.memberSecret, botConnected, run)).rejects.toThrow(
      /connection not found/,
    );
    await insertFailure("bot", servers.memberSecret, botConnected, run);
  } finally {
    await pool.end();
    await container.stop();
  }
}, 240000);
