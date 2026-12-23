import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

const org = randomUUID(),
  other = randomUUID(),
  owner = randomUUID(),
  peer = randomUUID(),
  admin = randomUUID(),
  server = randomUUID(),
  department = randomUUID(),
  unit = randomUUID(),
  file = randomUUID();
let db: TestDatabase, m: pg.Client, app: pg.Client;
async function as(user: string, tenant = org) {
  await app.query("select set_config('app.organization_id',$1,false),set_config('app.user_id',$2,false)", [
    tenant,
    user,
  ]);
}
beforeAll(async () => {
  db = await startTestDatabase();
  m = new pg.Client(db.migratorUrl);
  app = new pg.Client(db.appUrl);
  await Promise.all([m.connect(), app.connect()]);
  for (const id of [org, other])
    await m.query("insert into auth.organization(id,name,slug) values($1,'Workspace',$2)", [id, id]);
  for (const user of [owner, peer, admin]) {
    await m.query("insert into auth.user(id,name,email) values($1,'Test',$2)", [
      user,
      `${user}@example.test`,
    ]);
    await m.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values($1,$2,'Member',$3)",
      [org, user, user === admin ? "admin" : "standard"],
    );
  }
  await m.query(
    "insert into app.mcp_servers (id,organization_id,name,safe_name,transport,url) values($1,$2,'Tool','m01234567','streamable-http','https://mcp.example.test')",
    [server, org],
  );
  await m.query(
    "insert into app.org_units(id,organization_id,kind,name,path) values ($1,$2,'department','Dept',ARRAY[$1]::uuid[])",
    [department, org],
  );
  await m.query(
    "insert into app.org_units(id,organization_id,kind,name,path,parent_id) values ($1,$2,'team','Team',ARRAY[$3,$1]::uuid[],$3)",
    [unit, org, department],
  );
  await m.query("insert into app.unit_memberships(organization_id,unit_id,user_id) values($1,$2,$3)", [
    org,
    unit,
    owner,
  ]);
  await m.query(
    "insert into app.saved_files(id,organization_id,owner_user_id,name,object_key,size_bytes,content_type,sha256) values($1,$2,$3,'x.txt','x',2,'text/plain',repeat('b',64))",
    [file, org, owner],
  );
});
afterAll(async () => {
  await Promise.all([app?.end(), m?.end()]);
  await db?.stop();
});
describe("Files and activity data boundaries", () => {
  it("uses tenant membership, direct audience and subtree membership, including for admins", async () => {
    const can = async (user: string, tenant = org) => {
      await as(user, tenant);
      return (await app.query("select app.mcp_server_usable($1,$2) as ok", [server, user])).rows[0].ok;
    };
    expect(await can(owner)).toBe(true);
    expect(await can(peer)).toBe(true);
    expect(await can(randomUUID())).toBe(false);
    expect(await can(owner, other)).toBe(false);
    await m.query(
      "insert into app.mcp_server_audiences(organization_id,server_id,kind,target_id,created_by) values($1,$2,'unit',$3,$4)",
      [org, server, department, admin],
    );
    expect(await can(owner)).toBe(true);
    expect(await can(peer)).toBe(false);
    expect(await can(admin)).toBe(false);
    await m.query(
      "insert into app.mcp_server_audiences(organization_id,server_id,kind,target_id,created_by) values($1,$2,'user',$3,$4)",
      [org, server, peer, admin],
    );
    expect(await can(peer)).toBe(true);
    expect(await can(peer, other)).toBe(false);
  });
  it("isolates revision bytes, notes, proposals and rules from admins and other people", async () => {
    await as(owner);
    await app.query(
      "insert into app.saved_file_revisions(organization_id,saved_file_id,owner_user_id,version,object_key,bytes,sha256) values($1,$2,$3,1,'old',1,repeat('a',64))",
      [org, file, owner],
    );
    await app.query(
      "insert into app.connector_member_notes(organization_id,user_id,server_id,body) values($1,$2,$3,'Private')",
      [org, owner, server],
    );
    await app.query(
      "insert into app.tool_approval_policies(organization_id,scope_user_id,tool_pattern,mode) values($1,$2,'ocw_http_request','always')",
      [org, owner],
    );
    await app.query(
      "insert into app.work_project_proposals(organization_id,requested_by,agent_id,event_id,conversation_id,payload) values ($1,$2,$3,$4,$5,'{}')",
      [org, owner, randomUUID(), randomUUID(), randomUUID()],
    );
    for (const table of [
      "saved_file_revisions",
      "connector_member_notes",
      "tool_approval_policies",
      "work_project_proposals",
    ]) {
      for (const [user, tenant, n] of [
        [owner, org, 1],
        [peer, org, 0],
        [admin, org, 0],
        [owner, other, 0],
        ["", org, 0],
      ] as const) {
        await as(user, tenant);
        expect((await app.query(`select * from app.${table}`)).rowCount, table).toBe(n);
      }
    }
    await as(admin);
    expect((await app.query("select * from app.personal_rule_counts()")).rows).toEqual([
      { tool_pattern: "ocw_http_request", people: 1 },
    ]);
    await expect(app.query("select * from app.purge_saved_file_revisions_of($1)", [owner])).rejects.toThrow(
      /member_active/,
    );
    await as(owner);
    for (const [mode, approver] of [
      ["never", "requester"],
      ["always", "admins"],
    ])
      await expect(
        app.query(
          "insert into app.tool_approval_policies(organization_id,scope_user_id,tool_pattern,mode,approver_kind) values($1,$2,'test',$3,$4)",
          [org, owner, mode, approver],
        ),
      ).rejects.toThrow(/personal_mode/);
  });
  it("permits a second account, counts people and enforces a single default", async () => {
    await as(owner);
    const insert = (label: string, isDefault: boolean) =>
      app.query(
        "insert into app.connector_accounts(organization_id,owner_user_id,server_id,custody,method,audience_kind,aad_form,label,label_key,is_default,status) values ($1,$2,$3,'member','oauth','owner',2,$4,lower($4),$5,'connected')",
        [org, owner, server, label, isDefault],
      );
    await insert("Sales", true);
    await insert("Support", false);
    await expect(insert("Other", true)).rejects.toThrow(/connector_accounts_member_default_uq/);
    await expect(insert("sales", false)).rejects.toThrow(/connector_accounts_member_label_uq/);
    await as(admin);
    expect(
      (await app.query("select * from app.connector_connection_counts($1)", [server])).rows[0].connections,
    ).toBe(1);
    expect((await app.query("select * from app.connector_accounts")).rowCount).toBe(0);
  });
});
