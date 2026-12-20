import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const rootRoute = () => `/api/v1/memory/scopes/${s.ids.anaScope}`;
const write = async (path: string, content = "Markdown") =>
  ok(s.ana.request("POST", `${rootRoute()}/files`, { path, content }));

it("keeps related links outside editable bytes and resolves moved, deleted and hidden files on each read", async () => {
  const card = await write(`people/${s.miaId}.md`);
  await write("weekly-log.md");
  const source = "Original text ".repeat(650);
  const root = await write("MEMORY.md", source);
  const read = () => ok(s.ana.request("GET", `${rootRoute()}/file?path=MEMORY.md`));
  expect(root.references).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "index", path: "topics/INDEX.md" }),
      expect.objectContaining({ kind: "index", path: "people/INDEX.md" }),
      expect.objectContaining({ kind: "file", path: "weekly-log.md" }),
      expect.objectContaining({ kind: "person", path: card.path, personId: s.miaId }),
    ]),
  );
  const link = root.references.find((r: { kind: string }) => r.kind === "continuation");
  const topic = await ok(s.ana.request("GET", `${rootRoute()}/file?path=${link.path}`));
  expect(root.content + topic.content).toBe(source);
  const route = `/api/v1/memory/files/${topic.id}`;
  await ok(s.ana.request("POST", `${route}/rename`, { path: "other/Title.md", expectedVersion: 1 }));
  expect((await read()).references).toContainEqual(
    expect.objectContaining({ kind: "continuation", path: "other/Title.md" }),
  );
  await ok(s.ana.request("DELETE", `${route}?expectedVersion=2`));
  await s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.miaId]);
  const remaining = await read();
  expect(JSON.stringify(remaining.references)).not.toContain(s.miaId);
  expect(remaining.references.map((r: { kind: string }) => r.kind)).not.toContain("continuation");
  expect(remaining.content).toBe(root.content);
  const refs = s.stack.built.core.fileRefs;
  expect(
    await refs?.describe({ organizationId: s.orgA, userId: s.anaId }, { root: "memory", fileId: card.id }),
  ).toBeNull();
});
it("returns a legacy root in full with no rewrite and no synthetic search document", async () => {
  const text = "é".repeat(6090);
  await s.su.query(
    "update app.memory_files set content=$1,bytes=octet_length($1::text) where scope_id=$2 and path='MEMORY.md'",
    [text, s.ids.anaScope],
  );
  const file = await ok(s.ana.request("GET", `${rootRoute()}/file?path=MEMORY.md`));
  expect(file).toMatchObject({ content: text, overflow: true, version: 1 });
  expect(
    (await s.su.query("select count(*)::int n from app.memory_file_revisions where file_id=$1", [file.id]))
      .rows[0].n,
  ).toBe(1);
});
