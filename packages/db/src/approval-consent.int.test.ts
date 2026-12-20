import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase;
let migrator: pg.Client;
let app: pg.Client;
const a = randomUUID(),
  b = randomUUID(),
  member = randomUUID(),
  other = randomUUID();
const ownerTables = [
  "approval_consents",
  "connector_approval_preferences",
  "automation_tool_consents",
  "approval_push_subscriptions",
  "approval_subagent_turns",
];
beforeAll(async () => {
  db = await startTestDatabase();
  migrator = new pg.Client({ connectionString: db.migratorUrl });
  app = new pg.Client({ connectionString: db.appUrl });
  await migrator.connect();
  await app.connect();
  for (const org of [a, b])
    await migrator.query("insert into auth.organization(id,name,slug) values ($1,'Org',$2)", [org, org]);
  for (const user of [member, other]) {
    await migrator.query("insert into auth.user(id,name,email) values ($1,'Member',$2)", [
      user,
      `${user}@example.test`,
    ]);
    await migrator.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Member','admin')",
      [a, user],
    );
  }
});
afterAll(async () => {
  await app?.end();
  await migrator?.end();
  await db?.stop();
});
async function as(org: string, user: string | null, query: string, values: unknown[] = []) {
  await app.query("begin");
  try {
    await app.query("select set_config('app.organization_id',$1,true),set_config('app.user_id',$2,true)", [
      org,
      user ?? "",
    ]);
    return await app.query(query, values);
  } finally {
    await app.query("rollback");
  }
}
describe("standing consent and alerts", () => {
  it("forces owner and tenant policies on every private table", async () => {
    for (const table of ownerTables) {
      const policies = await migrator.query(
        "select permissive from pg_policies where schemaname='app' and tablename=$1 order by permissive",
        [table],
      );
      expect(policies.rows, table).toEqual([{ permissive: "PERMISSIVE" }, { permissive: "RESTRICTIVE" }]);
    }
  });
  it("keeps push subscriptions with their owner, even from admins and jobs", async () => {
    const key = randomUUID();
    await migrator.query(
      "insert into app.secrets (id,organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'Push','approval_push','opaque','i','t')",
      [key, a],
    );
    await migrator.query(
      "insert into app.approval_push_subscriptions(organization_id,user_id,session_id,endpoint_hash,secret_id) values ($1,$2,$3,$4,$5)",
      [a, member, randomUUID(), "1".repeat(64), key],
    );
    const read = "select id from app.approval_push_subscriptions";
    expect((await as(a, member, read)).rowCount).toBe(1);
    expect((await as(a, other, read)).rowCount).toBe(0);
    expect((await as(a, null, read)).rowCount).toBe(0);
    expect((await as(b, member, read)).rowCount).toBe(0);
    await expect(
      as(a, member, "update app.approval_push_subscriptions set user_id=$1", [other]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      migrator.query(
        "insert into app.approval_push_subscriptions(organization_id,user_id,session_id,endpoint_hash,secret_id) values ($1,$2,$3,$4,$5)",
        [b, member, randomUUID(), "2".repeat(64), key],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
  it("refuses unsupported standing scopes and third-party approval policies", async () => {
    const sql =
      "insert into app.tool_approval_policies (organization_id,tool_pattern,mode,approver_kind,reusable_scopes) values ($1,'m1234abcd__write_note','always',$2,$3)";
    for (const [who, durations] of [
      ["admins", ["hour"]],
      ["requester", ["week"]],
    ])
      await expect(migrator.query(sql, [a, who, durations])).rejects.toMatchObject({ code: "23514" });
  });
});
