import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, it } from "vitest";
import { startTestDatabase } from "./testing";

it("isolates links, credentials, immutable receipts and private text under forced RLS", async () => {
  const db = await startTestDatabase();
  const admin = new pg.Client({ connectionString: db.migratorUrl });
  const app = new pg.Client({ connectionString: db.appUrl });
  const org = randomUUID(),
    other = randomUUID(),
    owner = randomUUID(),
    manager = randomUUID(),
    foreign = randomUUID(),
    link = randomUUID(),
    thread = randomUUID();
  async function as(tenant: string, user: string, statement: string, params: unknown[] = []) {
    await app.query("begin");
    try {
      await app.query("select set_config('app.organization_id',$1,true),set_config('app.user_id',$2,true)", [
        tenant,
        user,
      ]);
      const result = await app.query(statement, params);
      await app.query("commit");
      return result;
    } finally {
      await app.query("rollback");
    }
  }
  try {
    await admin.connect();
    await app.connect();
    for (const id of [org, other])
      await admin.query("insert into auth.organization(id,name,slug) values ($1,'Test',$2)", [id, id]);
    for (const id of [owner, manager, foreign]) {
      await admin.query("insert into auth.user(id,name,email) values ($1,'Test',$2)", [
        id,
        `${id}@example.test`,
      ]);
      await admin.query(
        "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Member','admin')",
        [id === foreign ? other : org, id],
      );
    }
    const insert =
      "insert into app.messaging_links(id,organization_id,provider,mode,label,created_by,fingerprint,claimed) values($1,$2,'telegram','shared','Test',$3,'opaque',true)";
    await as(org, manager, insert, [link, org, manager]);
    expect((await as(org, manager, "select enabled from app.messaging_links")).rows).toEqual([
      { enabled: false },
    ]);
    expect((await as(other, foreign, "select * from app.messaging_links")).rowCount).toBe(0);
    expect((await app.query("select * from app.messaging_links")).rowCount).toBe(0);
    await expect(as(other, foreign, insert, [randomUUID(), other, foreign])).rejects.toThrow(/unique/);
    const acl = "insert into app.messaging_acl(organization_id,link_id,user_id,inbox) values($1,$2,$3,true)";
    await expect(as(org, manager, acl, [org, link, foreign])).rejects.toThrow(/foreign key/);
    await as(org, manager, acl, [org, link, owner]);
    await admin.query(
      "insert into app.messaging_threads(organization_id,link_id,id,peer,assignee) values ($1,$2,$3,'digest',$4)",
      [org, link, thread, owner],
    );
    await admin.query(
      "insert into app.messaging_messages(organization_id,link_id,thread_id,direction,body,expires_at) values ($1,$2,$3,'in','fixture',now()+interval '1 day')",
      [org, link, thread],
    );
    const read = "select body from app.messaging_messages";
    expect((await as(org, owner, read)).rowCount).toBe(1);
    expect((await as(org, manager, read)).rowCount).toBe(0);
    expect((await as(other, foreign, read)).rowCount).toBe(0);
    await admin.query("delete from app.messaging_acl where user_id=$1", [owner]);
    expect((await as(org, owner, read)).rowCount).toBe(0);
    for (const table of ["receipts", "usage", "commands", "key_receipts"]) {
      await expect(as(org, owner, `delete from app.messaging_${table}`)).rejects.toThrow(/permission denied/);
    }
  } finally {
    await app.end();
    await admin.end();
    await db.stop();
  }
}, 180000);
