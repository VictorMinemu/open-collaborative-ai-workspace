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
const create = (path: string, content: string) =>
  s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, { path, content });
const disable = () =>
  s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.miaId]);
it("keeps a deactivated member's path and snippets out of direct and global search", async () => {
  const query = "zcobaltperson";
  const file = await ok(create(`people/${s.miaId}.md`, query));
  const results = async () => {
    const out = [];
    for (const path of ["/memory/search", "/search"]) {
      out.push(JSON.stringify(await ok(s.ana.request("GET", `/api/v1${path}?q=${query}`))));
    }
    return out;
  };
  for (const page of await results()) expect(page).toContain(file.path);
  await disable();
  for (const page of await results()) {
    expect(page).not.toContain(file.path);
    expect(page).not.toContain(query);
  }
  expect(JSON.stringify(await ok(s.leo.request("GET", `/api/v1/search?q=${query}`)))).not.toContain(
    file.path,
  );
});
