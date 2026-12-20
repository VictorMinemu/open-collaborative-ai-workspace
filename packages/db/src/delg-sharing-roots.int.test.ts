import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import pg from "pg";
import { expect, it } from "vitest";
import { delgDatabase, seedDelgTenant } from "./delg-fixture";

const setup = delgDatabase();

it("materializes exact Saved segments by tenant and owner, retires empty paths and never reuses an identity", async () => {
  const { m, a, b } = setup();
  const add = async (org: string, owner: string, folder: string) => {
    const id = randomUUID();
    await m.query(
      `insert into app.saved_files(id,organization_id,owner_user_id,folder,name,object_key,size_bytes,content_type,sha256)
    values ($1,$2,$3,$4,'file.md',$5,1,'text/markdown',repeat('b',64))`,
      [id, org, owner, folder, id],
    );
    return id;
  };
  const folder = async (org: string, owner: string, path: string) =>
    (
      await m.query(
        "select * from app.saved_folders where organization_id=$1 and owner_id=$2 and path=$3 and retired_at is null",
        [org, owner, path],
      )
    ).rows;
  const first = await add(a.org, a.owner, "Notes/2026/Q1/");
  await add(a.org, a.owner, "Notes/2026/Q10/");
  await add(a.org, a.reader, "Notes/2026/Q1/");
  await add(b.org, b.owner, "Notes/2026/Q1/");
  const path = "Notes/2026/Q1/";
  const [row] = await folder(a.org, a.owner, path);
  expect(row?.ancestors).toHaveLength(2);
  expect(row.ancestors[0]).toBe(a.folder);
  expect((await folder(a.org, a.reader, path))[0].id).not.toBe(row.id);
  expect((await folder(b.org, b.owner, path))[0].id).not.toBe(row.id);
  await m.query("delete from app.saved_files where id=$1", [first]);
  expect(await folder(a.org, a.owner, path)).toHaveLength(0);
  expect(await folder(a.org, a.owner, "Notes/2026/Q10/")).toHaveLength(1);
  await add(a.org, a.owner, path);
  const [replacement] = await folder(a.org, a.owner, path);
  expect(replacement.id).not.toBe(row.id);
  await m.query(readFileSync(join(import.meta.dirname, "../sql/post-migrate.sql"), "utf8"));
  expect(await folder(a.org, a.owner, path)).toEqual([replacement]);
});

it("a removed direct member cannot regain the old edge on rejoin, while independent paths survive", async () => {
  const { m, a, b } = setup();
  const edge = async (itemId: string) =>
    (await m.query("select removed_at from app.file_share_edges where item_id=$1", [itemId])).rows[0]
      ?.removed_at;
  expect(await edge(a.item)).toBeNull();
  await m.query("delete from app.unit_memberships where organization_id=$1 and unit_id=$2 and user_id=$3", [
    a.org,
    a.unit,
    a.reader,
  ]);
  await m.query("insert into app.unit_memberships(organization_id,unit_id,user_id) values ($1,$2,$3)", [
    a.org,
    a.unit,
    a.reader,
  ]);
  expect(await edge(a.item)).toBeTruthy();
  expect(await edge(b.item)).toBeNull();
  const rule = randomUUID();
  await m.query(
    "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values($1,$2,'user',$3,'bot.read','deny')",
    [rule, b.org, b.reader],
  );
  await m.query("delete from app.permission_rules where id=$1", [rule]);
  expect(await edge(b.item)).toBeTruthy();
});

it("locks the exact source before publication and rejects a stale concurrent writer after a move", async () => {
  const { m, db, as } = setup();
  const a = await seedDelgTenant(m);
  const writer = new pg.Client(db.migratorUrl);
  await writer.connect();
  try {
    await writer.query("begin");
    await writer.query("update app.saved_files set folder='Moved/' where organization_id=$1 and id=$2", [
      a.org,
      a.saved,
    ]);
    const replacement = await m.query("select pg_backend_pid() as pid");
    const waiting = m.query(
      "update app.file_share_items set generation=generation+1 where id=$1 and retired_at is null returning id",
      [a.item],
    );
    const outcome = waiting
      .then((r) => r.rowCount)
      .catch((e: unknown) =>
        e instanceof Error && /stale_projection/.test(e.message) ? 0 : Promise.reject(e),
      );
    await expect
      .poll(
        async () =>
          (await writer.query("select cardinality(pg_blocking_pids($1)) n", [replacement.rows[0].pid]))
            .rows[0].n,
        { timeout: 5000 },
      )
      .toBeGreaterThan(0);
    await writer.query("commit");
    expect(await outcome).toBe(0);
    expect(
      (await m.query("select retired_at from app.file_share_items where id=$1", [a.item])).rows[0].retired_at,
    ).toBeTruthy();
    expect(
      (await m.query("select * from app.file_share_documents where item_id=$1", [a.item])).rowCount,
    ).toBe(0);
    expect((await m.query("select * from app.file_share_chunks where item_id=$1", [a.item])).rowCount).toBe(
      0,
    );
    expect(
      (await as(a.reader, (tx) => tx.execute(sql`select * from app.saved_files where id=${a.saved}`)))
        .rowCount,
    ).toBe(0);
  } finally {
    await writer.query("rollback");
    await writer.end();
  }
});
