import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase;
let admin: pg.Client;
let app: pg.Client;
const org = randomUUID(),
  other = randomUUID(),
  owner = randomUUID();
beforeAll(async () => {
  db = await startTestDatabase();
  admin = new pg.Client({ connectionString: db.migratorUrl });
  app = new pg.Client({ connectionString: db.appUrl });
  await Promise.all([admin.connect(), app.connect()]);
  for (const id of [org, other])
    await admin.query("insert into auth.organization(id,name,slug) values($1,'Org',$2)", [id, `org-${id}`]);
});
afterAll(async () => {
  await app?.end();
  await admin?.end();
  await db?.stop();
});

it("separates provider handles from local credentials and validates both hosted columns", async () => {
  const insert = (mode: string, provider: string | null, slug: string | null) =>
    admin.query(
      "insert into app.mcp_servers(organization_id,name,safe_name,transport,url,auth_mode,connection_provider,provider_toolkit) values($1,'Gmail',$2,'streamable-http','https://mcp.example.test',$3,$4,$5) returning id",
      [org, `m${randomUUID().slice(0, 8)}`, mode, provider, slug],
    );
  for (const wrong of [
    [null, "gmail"],
    ["composio", null],
    ["other", "gmail"],
    ["composio", "Gmail!"],
  ] as const)
    await expect(insert("provider_hosted", wrong[0], wrong[1])).rejects.toThrow(/mcp_servers_provider_ck/);
  await expect(insert("org_secret", "composio", null)).rejects.toThrow(/mcp_servers_provider_ck/);
  const server = (await insert("provider_hosted", "composio", "gmail")).rows[0].id;
  await expect(insert("provider_hosted", "composio", "gmail")).rejects.toThrow(/mcp_servers_provider_uq/);
  const account = (method: string, aad: number | null, external: string | null) =>
    admin.query(
      "insert into app.connector_accounts(organization_id,server_id,custody,method,audience_kind,owner_user_id,label,label_key,status,aad_form,provider_external_id) values($1,$2,'member',$3,'owner',$4,'Gmail',$5,'connected',$6,$7)",
      [org, server, method, owner, randomUUID(), aad, external],
    );
  await expect(account("oauth", null, null)).rejects.toThrow(/check constraint/);
  await expect(account("provider", 1, "ext_1")).rejects.toThrow(/connector_accounts_provider_ck/);
  await expect(account("provider", null, null)).rejects.toThrow(/connector_accounts_provider_ck/);
  await account("provider", null, "ext_1");
  await expect(account("provider", null, "ext_1")).rejects.toThrow(/provider_external_uq/);
});

it("coalesces asks, limits projections to this tenant and keeps each member's rows private until expiry", async () => {
  const open = () =>
    admin.query("insert into app.advanced_connection_requests(organization_id) values($1) returning id", [
      org,
    ]);
  const id = (await open()).rows[0].id;
  await expect(open()).rejects.toThrow(/advanced_connection_requests_open/);
  const wait = (user: string, toolkit: string) =>
    admin.query(
      "insert into app.advanced_connection_waiters(organization_id,request_id,user_id,toolkit) values($1,$2,$3,$4)",
      [org, id, user, toolkit],
    );
  await wait(owner, "gmail");
  await expect(wait(owner, "gmail")).rejects.toThrow(/unique/);
  await expect(wait(owner, "Git Hub")).rejects.toThrow(/toolkit/);
  for (let i = 0; i < 5; i++) await wait(randomUUID(), `service_${i}`);
  const scope = (tenant: string, user: string) =>
    app.query("select set_config('app.organization_id',$1,false),set_config('app.user_id',$2,false)", [
      tenant,
      user,
    ]);
  const summary = () => app.query("select * from app.advanced_request_summary($1,$2)", [org, id]);
  const live = () => app.query("select * from app.advanced_request_waiters($1,$2)", [org, id]);
  await scope(org, owner);
  expect((await app.query("select * from app.advanced_connection_waiters")).rows).toHaveLength(1);
  await scope(org, randomUUID());
  expect((await app.query("select * from app.advanced_connection_waiters")).rows).toHaveLength(0);
  const row = (await summary()).rows[0];
  expect(row.waiting_count).toBe(6);
  expect(row.user_ids).toHaveLength(2);
  expect(row.user_ids[0]).toBe(owner);
  expect(row.toolkits).toHaveLength(4);
  expect((await live()).rows).toHaveLength(6);
  await scope(other, owner);
  expect((await live()).rows).toHaveLength(0);
  expect((await summary()).rows).toHaveLength(0);
  await scope("", "");
  const expire = () => app.query("select * from app.expire_advanced_waiters(now()+interval '15 days')");
  expect((await expire()).rows.filter((r) => r.waiter_id)).toHaveLength(6);
  expect((await expire()).rows).toHaveLength(0);
  expect(
    (await admin.query("select closed_reason from app.advanced_connection_requests where id=$1", [id])).rows,
  ).toEqual([{ closed_reason: "no_waiters" }]);
  await scope(org, owner);
  const closed = (await summary()).rows[0];
  expect(closed.waiting_count).toBe(0);
  expect(closed.toolkits[0]).toBe("gmail");
  expect(closed.user_ids[0]).toBe(owner);
  await open();
});
