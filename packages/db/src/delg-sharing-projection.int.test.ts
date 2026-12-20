import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { delgDatabase } from "./delg-fixture";

const setup = delgDatabase();
it("resolves only the approved reader's current item with neither raw folder nor storage key", async () => {
  const { a, b, as, m } = setup();
  const read = async (viewer: string | null, id = a.item) =>
    as(
      viewer,
      async (tx) => (await tx.execute(sql`select * from app.shared_file_candidates(${id},null,1)`)).rows,
    );
  for (const other of [a.peer, a.admin, null, b.reader, a.owner]) expect(await read(other)).toEqual([]);
  expect(await read(a.reader, b.item)).toEqual([]);
  const rows = await read(a.reader);
  expect(rows).toEqual([
    expect.objectContaining({
      item_id: a.item,
      role: "editor",
      version: 1,
      generation: 1,
      relative_folder: "",
    }),
  ]);
  expect(JSON.stringify(rows)).not.toMatch(/object_key|Notes\/|\/saved\/|owner_user_id/);
  expect((await as(a.reader, (tx) => tx.execute("select * from app.saved_files"))).rowCount).toBe(0);
  await m.query("update app.file_share_grants set role='viewer' where id=$1", [a.grant]);
  expect(await read(a.reader)).toEqual([expect.objectContaining({ role: "viewer" })]);
  const intent = (await m.query("select id from app.file_share_edits where item_id=$1", [a.item])).rows[0].id;
  const apply = () =>
    as(
      a.reader,
      async (tx) =>
        (await tx.execute(sql`select app.commit_shared_edit(${intent},1048576,0,0) as v`)).rows[0]?.v,
    );
  expect(await apply()).toBeNull();
  await m.query("update app.file_share_grants set revoked_at=now() where id=$1", [a.grant]);
  expect(await read(a.reader)).toEqual([]);
  expect(await apply()).toBeNull();
});
it("only the exact editor may publish once under the quota lock, create history and retire old handles", async () => {
  const { b, as, m } = setup();
  const { id } = (await m.query("select id from app.file_share_edits where item_id=$1", [b.item])).rows[0];
  const apply = (userId: string, max: number) =>
    as(
      userId,
      async (tx) => (await tx.execute(sql`select app.commit_shared_edit(${id},${max},0,0) as v`)).rows[0]?.v,
      b,
    );
  expect(await apply(b.peer, 1048576)).toBeNull();
  expect(await apply(b.reader, 1)).toBeNull();
  expect(await apply(b.reader, 1048576)).toBe(2);
  expect(await apply(b.reader, 1048576)).toBeNull();
  const visible = await as(
    b.reader,
    (tx) => tx.execute(sql`select generation,version from app.shared_file_candidates(${b.item},null,1)`),
    b,
  );
  expect(visible.rows).toEqual([{ generation: 2, version: 2 }]);
  expect(
    (
      await m.query(
        "select editor_id,origin,trusted from app.saved_file_provenance where saved_file_id=$1 and version=2",
        [b.saved],
      )
    ).rows,
  ).toEqual([{ editor_id: b.reader, origin: "shared_edit", trusted: false }]);
  expect(
    (await m.query("select version from app.saved_file_revisions where saved_file_id=$1", [b.saved])).rows,
  ).toEqual([{ version: 1 }]);
});
it("maps an eligible public digest to opaque IDs only before tenant selection", async () => {
  const { a, app, m, as } = setup();
  const lookup = async (digest: string) =>
    (await app.pool.query("select * from app.lookup_public_file($1)", [digest])).rows;
  expect(await lookup(a.tokenDigest)).toEqual([]);
  expect(await lookup(randomUUID())).toEqual([]);
  await m.query("update app.public_file_policies set enabled=true where organization_id=$1", [a.org]);
  await m.query("update app.public_file_links set revoked_at=null where id=$1", [a.link]);
  expect(await lookup(a.tokenDigest)).toEqual([{ organization_id: a.org, link_id: a.link }]);
  expect(
    (await as(a.owner, (tx) => tx.execute(sql`select * from app.lookup_public_file(${a.tokenDigest})`)))
      .rowCount,
  ).toBe(0);
  await m.query("update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2", [
    a.org,
    a.owner,
  ]);
  expect(await lookup(a.tokenDigest)).toEqual([]);
});
