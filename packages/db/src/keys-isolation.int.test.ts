import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTenantDb, type TenantDb } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

const org = randomUUID(),
  other = randomUUID(),
  owner = randomUUID(),
  recipient = randomUUID(),
  peer = randomUUID(),
  admin = randomUUID();
const profile = randomUUID(),
  secret = randomUUID(),
  digest = "e".repeat(64);
const restricted = [
  "key_use_requests",
  "key_use_grants",
  "key_use_events",
  "key_import_receipts",
  "signin_profiles",
  "signin_profile_grants",
  "signin_private_holds",
  "signin_mail_receipts",
  "approval_review_bindings",
  "approval_votes",
  "workspace_mcp_sources",
  "workspace_mcp_audience",
  "mcp_call_receipts",
  "mcp_client_policies",
  "mcp_subject_links",
  "mcp_user_consents",
];
let db: TestDatabase, migrator: pg.Client, app: TenantDb;
beforeAll(async () => {
  db = await startTestDatabase();
  app = createTenantDb(db.appUrl);
  migrator = new pg.Client({ connectionString: db.migratorUrl });
  await migrator.connect();
  for (const id of [org, other])
    await migrator.query("insert into auth.organization(id,name,slug) values ($1,'Same',$2)", [id, id]);
  for (const id of [owner, recipient, peer, admin]) {
    await migrator.query("insert into auth.user(id,name,email) values ($1,'Same',$2)", [
      id,
      `${id}@example.test`,
    ]);
    for (const tenant of [org, other])
      await migrator.query(
        "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Same',$3)",
        [tenant, id, id === admin ? "admin" : "standard"],
      );
  }
});
afterAll(async () => {
  await app?.close();
  await migrator?.end();
  await db?.stop();
});
describe("private actions and source ceilings", () => {
  it("requires a restrictive policy on every scoped relation and denies direct deployment state access", async () => {
    for (const name of restricted) {
      const r = await migrator.query(
        "select c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace join pg_policy p on p.polrelid=c.oid where n.nspname='app' and c.relname=$1 and not p.polpermissive",
        [name],
      );
      expect(r.rows[0], name).toEqual({ relforcerowsecurity: true });
    }
    await expect(
      app.withTenant({ organizationId: org, userId: admin }, (tx) =>
        tx.execute(sql`select * from app.mcp_installation_state`),
      ),
    ).rejects.toThrow();
  });
  it("never lets a peer, an admin, a job or the same owner in a second tenant read or change private rows", async () => {
    await migrator.query(
      "insert into app.secrets(id,organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'private','signin_profile','c','i','t')",
      [secret, org],
    );
    await migrator.query(
      "insert into app.signin_profiles(id,organization_id,user_id,kind,alias,origin,service_id,service_revision,secret_id,expires_at) values ($1,$2,$3,'shared','Work','https://example.test','demo',1,$4,now()+interval '1 day')",
      [profile, org, owner, secret],
    );
    await migrator.query(
      "insert into app.signin_profile_grants(organization_id,profile_id,user_id,recipient_id,revision,expires_at) values ($1,$2,$3,$4,1,now()+interval '1 hour')",
      [org, profile, owner, recipient],
    );
    const insert = sql`insert into app.key_import_receipts(organization_id,user_id,session_id,digest,selection,parser_revision,expires_at) values (${org},${owner},${randomUUID()},${digest},array['row-1'],1,now()+interval '1 minute')`;
    await app.withTenant({ organizationId: org, userId: owner }, async (tx) => {
      await tx.execute(insert);
      expect((await tx.execute(sql`select id from app.signin_profiles`)).rowCount).toBe(1);
      expect((await tx.execute(sql`select id from app.key_import_receipts`)).rowCount).toBe(1);
    });
    for (const [organizationId, userId] of [
      [org, recipient],
      [org, peer],
      [org, admin],
      [org, null],
      [other, owner],
    ] as const) {
      await app.withTenant({ organizationId, userId }, async (tx) => {
        for (const table of ["signin_profiles", "signin_profile_grants", "key_import_receipts"]) {
          const ref = sql.identifier(table);
          expect((await tx.execute(sql`select * from app.${ref}`)).rowCount).toBe(0);
          expect((await tx.execute(sql`update app.${ref} set user_id=${peer}`)).rowCount).toBe(0);
          expect((await tx.execute(sql`delete from app.${ref}`)).rowCount).toBe(0);
        }
        expect((await tx.execute(sql`select ciphertext from app.secrets where id=${secret}`)).rowCount).toBe(
          0,
        );
        const projection = await tx.execute(sql`select * from app.signin_profile_options()`);
        expect(projection.rowCount).toBe(userId === recipient ? 1 : 0);
        expect(JSON.stringify(projection.rows)).not.toContain(secret);
      });
      await expect(app.withTenant({ organizationId, userId }, (tx) => tx.execute(insert))).rejects.toThrow();
    }
    await expect(
      migrator.query(
        "insert into app.signin_profile_grants(organization_id,profile_id,user_id,recipient_id,revision,expires_at) values ($1,$2,$3,$4,1,now()+interval '1 hour')",
        [other, profile, owner, recipient],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await migrator.query(
      "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
      [org, recipient],
    );
    await app.withTenant({ organizationId: org, userId: recipient }, async (tx) =>
      expect((await tx.execute(sql`select * from app.signin_profile_options()`)).rowCount).toBe(0),
    );
  });
  it("accepts only one concurrent vote per eligible voter and rejects a foreign parent", async () => {
    const id = randomUUID();
    await migrator.query(
      "insert into app.approval_requests(id,organization_id,kind,mode,resource_type,resource_id,action_hash,requested_for_user_id,expires_at) values ($1,$2,'tool.call','grant','tool_call',$3,$4,$5,now()+interval '5 minutes')",
      [id, org, randomUUID(), digest, owner],
    );
    await migrator.query(
      "insert into app.approval_review_bindings(organization_id,approval_id,user_id,commitment,eligible_ids,obligations) values ($1,$2,$3,$4,array[$5]::uuid[],'[{}]')",
      [org, id, owner, digest, peer],
    );
    const vote = (userId: string) =>
      app.withTenant({ organizationId: org, userId }, (tx) =>
        tx.execute(
          sql`insert into app.approval_votes(organization_id,approval_id,user_id,decision) values (${org},${id},${userId},'approve')`,
        ),
      );
    await expect(vote(owner)).rejects.toThrow();
    await expect(vote(admin)).rejects.toThrow();
    const attempts = await Promise.allSettled([vote(peer), vote(peer)]);
    expect(attempts.filter((v) => v.status === "fulfilled")).toHaveLength(1);
    await expect(
      migrator.query(
        "insert into app.approval_votes(organization_id,approval_id,user_id,decision) values ($1,$2,$3,'approve')",
        [other, id, peer],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      app.withTenant({ organizationId: org, userId: peer }, (tx) =>
        tx.execute(sql`delete from app.approval_votes`),
      ),
    ).rejects.toThrow();
  });
});
