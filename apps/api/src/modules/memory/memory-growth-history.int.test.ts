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

it("checks the original version's person as well as its current name for ID reads, restores, moves and Files", async () => {
  const card = await write(`people/${s.miaId}.md`, "A previous card");
  const route = `/api/v1/memory/files/${card.id}`;
  expect(
    (await s.ana.request("POST", `${route}/rename`, { path: "public.md", expectedVersion: 1 })).status,
  ).toBe(404);
  const normal = await write("other.md");
  expect(
    (
      await s.ana.request("POST", `/api/v1/memory/files/${normal.id}/rename`, {
        path: `people/${randomUUID()}.md`,
        expectedVersion: 1,
      })
    ).status,
  ).toBe(404);
  // An old installation could rename a person card to an ordinary file. Its original revision stays protected.
  await s.su.query(
    "update app.memory_files set path='ordinary.md',content='new',bytes=3,version=2 where id=$1",
    [card.id],
  );
  expect((await ok(s.ana.request("GET", `${route}/revisions/1`))).content).toBe("A previous card");
  await s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.miaId]);
  expect((await ok(s.ana.request("GET", `${route}/revisions`))).revisions).toEqual([]);
  expect((await s.ana.request("GET", `${route}/revisions/1`)).status).toBe(404);
  expect((await s.ana.request("POST", `${route}/restore`, { version: 1, expectedVersion: 2 })).status).toBe(
    404,
  );
  expect((await ok(s.ana.request("GET", route))).content).toBe("new");
});
