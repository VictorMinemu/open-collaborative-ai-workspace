import { randomUUID } from "node:crypto";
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

import { MemoryIndexPage } from "@ocw/contracts";

const read = async (folder = "", cursor?: string) =>
  MemoryIndexPage.parse(
    await ok(
      s.ana.request(
        "GET",
        `${rootRoute()}/index?folder=${encodeURIComponent(folder)}${cursor ? `&cursor=${cursor}` : ""}`,
      ),
    ),
  );
it("projects relative children, visible names and a separate physical index without persisting navigation", async () => {
  const made = await write("INDEX.md", "Authoritative");
  await write("TopiCs/E\u0301quipe/Notes.md");
  await write("topics/Manual.md");
  await write(`people/${s.miaId}.md`);
  await write("people/Old name.md");
  const before = await s.su.query("select count(*) from app.memory_files");
  const page = await read();
  expect(page.entries.filter((e) => e.kind === "folder")).toHaveLength(2);
  expect(page.entries).toContainEqual({ kind: "file", path: "INDEX.md", label: "INDEX.md" });
  expect((await read("topics/")).entries.map((e) => e.path)).toEqual(["Manual.md", "Équipe/INDEX.md"]);
  expect((await read("topics/Équipe/")).entries).toEqual([
    { kind: "file", path: "Notes.md", label: "Notes.md" },
  ]);
  expect((await read("people/")).entries).toContainEqual(
    expect.objectContaining({
      kind: "person",
      path: `${s.miaId}.md`,
      label: expect.stringMatching(/Mia/i),
      personId: s.miaId,
    }),
  );
  expect((await read("people/")).entries).toContainEqual({
    kind: "file",
    path: "Old name.md",
    label: "Old name.md",
  });
  const file = await ok(s.ana.request("GET", `${rootRoute()}/file?path=INDEX.md`));
  expect(file).toMatchObject({ id: made.id, content: "Authoritative" });
  expect((await s.su.query("select count(*) from app.memory_files")).rows).toEqual(before.rows);
});
it("bounds entries and bytes with a cursor invalidated by a visible move", async () => {
  await s.su.query(
    `insert into app.memory_files (id,organization_id,scope_id,path,content,bytes,updated_by_kind)
 select gen_random_uuid(),$1,$2,'long/'||repeat('界',51)||lpad(i::text,3,'0')||'.md','note',4,'system' from generate_series(1,86) i`,
    [s.orgA, s.ids.anaScope],
  );
  const initial = await read("long/");
  expect(initial.cursor).toBeTruthy();
  expect(initial.entries.length).toBeLessThan(50);
  let page = initial;
  const paths = new Set<string>();
  for (let i = 0; i < 10; i++) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
    for (const entry of page.entries) {
      expect(paths.has(entry.path)).toBe(false);
      paths.add(entry.path);
    }
    if (!page.cursor) break;
    page = await read("long/", page.cursor);
  }
  expect(paths.size).toBe(86);
  await write("long/A.md");
  const stale = await s.ana.request("GET", `${rootRoute()}/index?folder=long/&cursor=${initial.cursor}`);
  expect(stale.status).toBe(409);
});
it("has a single unavailable shape for a denied folder, an empty child, another owner and another tenant", async () => {
  const missing = await s.ana.request("GET", `/api/v1/memory/scopes/${randomUUID()}/index`);
  expect(missing.status).toBe(404);
  // The HTTP Date is generated per response and can roll over between requests.
  // Compare the complete error and every other header, including cache and size.
  const comparable = ({ headers, ...response }: typeof missing) => {
    const date = headers.get("date");
    expect(date).toBeTruthy();
    expect(new Date(date ?? "").toUTCString()).toBe(date);
    const fields = Object.fromEntries(headers);
    delete fields.date;
    return { ...response, headers: fields };
  };
  const absent = comparable(missing);
  for (const viewer of [s.leo, s.sam, s.mia])
    expect(comparable(await viewer.request("GET", `${rootRoute()}/index`))).toStrictEqual(absent);
  const team = `/api/v1/memory/scopes/${s.ids.teamScope}/index`;
  await s.denyFolder("HR/");
  expect(comparable(await s.ana.request("GET", `${team}?folder=HR/`))).toStrictEqual(absent);
  expect(comparable(await s.ana.request("GET", `${team}?folder=Missing/`))).toStrictEqual(absent);
  expect(JSON.stringify(await ok(s.ana.request("GET", team)))).not.toContain("HR");
  expect((await s.ana.request("GET", `${team}?folder=../`)).status).toBe(400);
});
