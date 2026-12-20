import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { profileText, suggestStyle } from "./testing-growth-style";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("preserves custom profile bytes, forbids unrelated edits and gates user correction under the same hash", async () => {
  const { save, read, peek } = await suggestStyle(s, true);
  expect(JSON.stringify(s.requests("style"))).not.toMatch(/Incoming orders|Use prose|Final line/u);
  expect(JSON.stringify(await peek())).not.toContain("Incoming orders");
  for (const body of [
    "No heading",
    "## Goals\nChanged.",
    "## How to talk to you\nHello\n## Goals\nOther",
    `## How to talk to you\n${"x".repeat(1501)}`,
  ])
    expect((await save(body)).status).toBe(422);
  const result = await ok(await save("## How to talk to you\nUse a short list.\n"));
  expect(result).toMatchObject({ version: 2, path: "PROFILE.md" });
  expect((await ok(await read())).content).toBe(profileText.replace("Use prose.", "Use a short list."));
  expect((await save()).status).toBe(409);
  const revision = await s.su.query(
    `select r.author_kind,r.author_id from app.memory_file_revisions r join app.memory_files f on f.id=r.file_id where f.scope_id=$1 and f.path='PROFILE.md' and r.version=2`,
    [s.ids.anaScope],
  );
  expect(revision.rows).toEqual([{ author_kind: "user", author_id: s.anaId }]);
});
