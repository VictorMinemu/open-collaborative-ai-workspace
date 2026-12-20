import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startGrowthWorld({ env: { OCW_RERANKER_URL: tei.url } });
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});
const create = (path: string, content: string) =>
  s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, { path, content });
const disable = () =>
  s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.miaId]);

import { searchCall, searchTurn } from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";

it("checks the directory before ranking and again when the reranker returns without revealing a hidden count", async () => {
  const query = "zmagnetperson";
  const personal = await ok(create(`people/${s.miaId}.md`, `${query} person-only`));
  const args = { ...(await searchTurn(s)), query };
  expect(JSON.stringify(await ok(searchCall(s, "/search/memory", args)))).toContain(personal.path);
  const run = () => ok(searchCall(s, "/search", { ...args, kinds: ["memory"] }));
  expect(JSON.stringify(await run())).toContain(personal.id);
  const normal = await ok(create("notes.md", `${query} public`));
  tei.state.beforeReply = async (path) => {
    if (path.endsWith("/rerank")) {
      tei.state.beforeReply = undefined;
      await disable();
    }
  };
  const race = await run();
  expect(JSON.stringify(race)).toContain(normal.id);
  expect(JSON.stringify(race)).not.toContain(personal.id);
  expect(JSON.stringify(await ok(searchCall(s, "/search/memory", args)))).not.toContain(personal.path);
  const result = await run();
  expect(result.hidden).toBe(0);
  expect(JSON.stringify(result)).not.toContain("person-only");
});
