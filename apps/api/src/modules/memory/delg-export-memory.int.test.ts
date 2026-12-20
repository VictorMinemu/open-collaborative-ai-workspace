import { expect, it } from "vitest";
import { exportMemory, exportPersona, withExportOwner } from "../../testing-exports";
import { sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { ownedMemoryExport } from "./export-owned";

const get = sharingFixture();
it("requires personal memory access, exact revisions and uninterrupted human authorship", async () => {
  const f = get(),
    { agentId } = await exportPersona(f);
  const { add, scopeId } = await exportMemory(f, agentId);
  const id = await add("notes/Tuesday.md");
  const find = (fileId: string, userId: string | null = f.samId, org = f.orgA) =>
    withExportOwner(f, (tx) => ownedMemoryExport(tx, f.stack.built.memory, fileId), userId, org);
  const first = await find(id);
  expect(first).toMatchObject({
    sourceId: id,
    sourceKind: "memory",
    revision: 1,
    entries: [{ name: "Tuesday.md" }],
  });
  const root = (
    await f.su.query("select id from app.memory_files where scope_id=$1 and lower(path)='memory.md'", [
      scopeId,
    ])
  ).rows[0]?.id;
  if (!root) throw new Error("Missing memory root");
  expect(await find(root)).toBeNull();
  for (const user of [f.alexId, f.victorId, null]) expect(await find(id, user)).toBeNull();
  expect(await find(id, f.eveId, f.orgB)).toBeNull();
  const edited = await ok(
    f.sam.request("PUT", `/api/v1/memory/files/${id}`, { expectedVersion: 1, content: "New priorities." }),
  );
  expect(edited.version).toBe(2);
  expect((await find(id))?.revisionDigest).not.toBe(first?.revisionDigest);
  await f.su.query(
    "update app.memory_file_revisions set outside_content=true where file_id=$1 and version=1",
    [id],
  );
  expect(await find(id)).toBeNull();
  const mixed = await add("Mixed.md");
  await f.su.query("update app.memory_file_revisions set author_id=$2 where file_id=$1", [mixed, f.alexId]);
  expect(await find(mixed)).toBeNull();
  const stale = await add("Archive.md");
  await f.su.query("update app.memory_files set content='Altered' where id=$1", [stale]);
  expect(await find(stale)).toBeNull();
});
