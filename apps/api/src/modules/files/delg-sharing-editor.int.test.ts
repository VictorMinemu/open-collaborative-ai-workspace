import { SharedFile } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import {
  incomingApi,
  makeNote,
  replaceNote,
  sendShare,
  shareApi,
  shareFile,
  sharingFixture,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("publishes a single winning version across two grants, retaining provenance, owner history and conflict privacy", async () => {
  const f = get();
  const note = await makeNote(f.sam);
  const grant = await sendShare(f.sam, shareFile(note, { kind: "person", id: f.alexId }, "editor"));
  await sendShare(f.sam, shareFile(note, { kind: "person", id: f.victorId }, "editor"));
  const read = async (who: typeof f.alex) =>
    SharedFile.parse((await ok(who.request("GET", incomingApi))).items[0]);
  const [a, b] = await Promise.all([read(f.alex), read(f.victor)]);
  const write = (who: typeof f.alex, file: SharedFile, content: string) =>
    who.request("PATCH", `${incomingApi}/${file.ref.itemId}`, {
      expectedVersion: file.ref.version,
      ref: file.ref,
      content,
    });
  const outcomes = await Promise.all([
    write(f.alex, a, "Alex changed this."),
    write(f.victor, b, "Victor changed this."),
  ]);
  expect(outcomes.map((x) => x.status).sort()).toEqual([200, 409]);
  expect(outcomes.find((x) => x.status === 409)?.body?.error).toMatchObject({
    code: "saved_version_conflict",
    details: { currentVersion: 2 },
  });
  for (const who of [f.alex, f.victor])
    expect((await read(who)).ref).toMatchObject({ version: 2, generation: 2 });
  const winner = outcomes[0]?.status === 200 ? f.alexId : f.victorId;
  const evidence = await f.su.query(
    "select editor_id,author_id,trusted,origin from app.saved_file_provenance where saved_file_id=$1 and version=2",
    [note.id],
  );
  expect(evidence.rows).toEqual([
    { editor_id: winner, author_id: f.samId, trusted: false, origin: "shared_edit" },
  ]);
  expect(
    (await f.su.query("select version from app.saved_file_revisions where saved_file_id=$1", [note.id])).rows,
  ).toEqual([{ version: 1 }]);
  expect(
    (
      await f.su.query(
        "select id from app.file_share_edits where saved_file_id=$1 and committed_at is null and deleted_at is null",
        [note.id],
      )
    ).rowCount,
  ).toBe(0);
  expect((await write(f.alex, a, "Stale.")).status).toBe(409);
  await ok(f.sam.request("POST", `${shareApi}/revoke`, grant));
  const stale = await write(f.alex, a, "No longer authorized.");
  expect(stale.status).toBe(404);
  expect(JSON.stringify(stale.body)).not.toContain("currentVersion");
  await replaceNote(f.sam, note.id, 2, "Owner edited the outside version.");
  expect((await ok(f.victor.request("GET", incomingApi))).items).toEqual([]);
  expect(
    (await f.sam.request("POST", `${shareApi}/source`, { ref: { root: "saved", savedFileId: note.id } }))
      .status,
  ).toBe(404);
}, 120000);

it("deletes only the losing staged object when revocation commits during the real upload", async () => {
  const f = get(),
    store = f.stack.built.storage;
  if (!store) throw new Error("Expected local Garage");
  const file = await makeNote(f.sam, "Release.txt");
  const grant = await sendShare(f.sam, shareFile(file, { kind: "person", id: f.alexId }, "editor"));
  const item = SharedFile.parse((await ok(f.alex.request("GET", incomingApi))).items[0]);
  const put = store.put.bind(store);
  let staged = "";
  const hook = vi.spyOn(store, "put").mockImplementationOnce(async (key, body, type) => {
    await put(key, body, type);
    staged = key;
    await ok(f.sam.request("POST", `${shareApi}/revoke`, grant));
  });
  try {
    const attempt = await f.alex.request("PATCH", `${incomingApi}/${item.ref.itemId}`, {
      ref: item.ref,
      expectedVersion: 1,
      content: "Discard.",
    });
    expect(attempt.status).toBe(404);
    expect(staged.length).toBeGreaterThan(0);
    expect(await store.head(staged)).toBeNull();
    const row = (
      await f.su.query("select committed_at,deleted_at from app.file_share_edits where saved_file_id=$1", [
        file.id,
      ])
    ).rows[0];
    expect(row.committed_at).toBeNull();
    expect(row.deleted_at).toBeTruthy();
    expect((await f.su.query("select version from app.saved_files where id=$1", [file.id])).rows).toEqual([
      { version: 1 },
    ]);
  } finally {
    hook.mockRestore();
  }
}, 120000);
