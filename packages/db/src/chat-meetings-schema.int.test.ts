import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

let db: TestDatabase;
let c: pg.Client;
const org = randomUUID(),
  owner = randomUUID();
beforeAll(async () => {
  db = await startTestDatabase();
  c = new pg.Client({ connectionString: db.migratorUrl });
  await c.connect();
  await c.query("insert into auth.organization(id,name,slug) values($1,'Test',$2)", [org, org]);
  await c.query("insert into auth.user(id,name,email) values($1,'Test',$2)", [
    owner,
    `${owner}@example.test`,
  ]);
  await c.query(
    "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Test','standard')",
    [org, owner],
  );
});
afterAll(async () => {
  await c?.end();
  await db?.stop();
});
it("rejects cross-channel quote references and self loops", async () => {
  const a = randomUUID(),
    b = randomUUID(),
    id = randomUUID();
  await c.query(
    "insert into app.conversations(id,organization_id,kind,visibility,created_by) values ($1,$3,'dm','private',$4),($2,$3,'dm','private',$4)",
    [a, b, org, owner],
  );
  const add = (target: string, quote: string | null, key = randomUUID()) =>
    c.query(
      "insert into app.messages(id,organization_id,conversation_id,seq,author_kind,author_id,body,quoted_message_id) values($1,$2,$3,1,'user',$4,'test',$5)",
      [key, org, target, owner, quote],
    );
  await add(a, null, id);
  await add(a, id);
  await expect(add(b, id)).rejects.toMatchObject({ code: "23503" });
  const self = randomUUID();
  await expect(add(a, self, self)).rejects.toMatchObject({ code: "23514" });
});
it("requires the exact lease duration, cannot extend, and never stores content or usage amounts twice", async () => {
  const row = await c.query(
    "insert into app.private_sessions(organization_id,owner_user_id,login_id,model_ref,review_id) values($1,$2,'login','mock/test','local') returning id, extract(epoch from expires_at-opened_at)::int seconds",
    [org, owner],
  );
  expect(row.rows[0].seconds).toBe(1800);
  await expect(
    c.query(
      "update app.private_sessions set opened_at=opened_at+interval '1 hour', expires_at=expires_at+interval '1 hour' where id=$1",
      [row.rows[0].id],
    ),
  ).rejects.toThrow();
  const columns = await c.query(
    "select column_name from information_schema.columns where table_schema='app' and table_name in ('private_sessions','usage_attempts','meeting_segments','meeting_intakes')",
  );
  expect(columns.rows.length).toBeGreaterThan(20);
  expect(columns.rows.map((r) => r.column_name).join(",")).not.toMatch(
    /prompt|body|audio_bytes|transcript|file_name|input_tokens|output_tokens|price|cost_micros/,
  );
});
