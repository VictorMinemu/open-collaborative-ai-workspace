import { GrowthHistory, GrowthRunDetail } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { dispatchGrowth } from "./dispatch";
import { applyPersonalReview } from "./personal";
import { reviewRecipe } from "./review-request";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("pages the owner's history, checks revision links live, and restores only against the latest version", async () => {
  const { deps, enroll, night } = growthContext(s);
  const path = `/api/v1/me/agents/${s.nova}/memory-review/runs`;
  const file = await ok(
    s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, {
      path: "MEMORY.md",
      content: "Original",
    }),
  );
  await enroll();
  await s.post("Synthetic source signal");
  const run = await night();
  const sent = await dispatchGrowth(deps, run, reviewRecipe("private"));
  if (!sent.ok) throw Error(sent.reason);
  expect((await applyPersonalReview(deps, run, sent)).ok).toBe(true);
  const detail = async () => GrowthRunDetail.parse(await ok(s.ana.request("GET", `${path}/${run.id}`)));
  const item = await detail();
  expect(item).toMatchObject({ id: run.id, calls: 1, steps: [{ purpose: "private", state: "completed" }] });
  expect(item.changes).toContainEqual({
    fileId: file.id,
    scopeId: s.ids.anaScope,
    path: "MEMORY.md",
    version: 2,
  });
  expect(item.model).toMatchObject({ backend: "mock" });
  expect(item.changes.find((c) => c.path === "weekly-log.md")?.week).toMatch(/^\d{4}-W\d{2}$/u);
  expect(JSON.stringify(item)).not.toContain("Synthetic");
  for (const actor of [s.mia, s.sam, s.leo])
    for (const q of [path, `${path}/${run.id}`]) expect((await actor.request("GET", q)).status).toBe(404);
  const restore = `/api/v1/memory/files/${file.id}/restore`;
  expect((await ok(s.ana.request("POST", restore, { version: 1, expectedVersion: 2 }))).content).toBe(
    "Original",
  );
  expect((await s.ana.request("POST", restore, { version: 1, expectedVersion: 2 })).status).toBe(409);
  await s.su.query("update app.memory_files set deleted_at=now() where id=$1", [file.id]);
  expect((await detail()).changes.some((f) => f.fileId === file.id)).toBe(false);
  await s.su.query(
    `insert into app.memory_growth_runs (organization_id,owner_user_id,agent_id,revision,trigger,window_start,window_end,state,reason)
 select $1,$2,$3,1,'nightly',now()-interval '1 second',now()+i*interval '1 second','skipped','no_sources' from generate_series(1,25)i`,
    [s.orgA, s.anaId, s.nova],
  );
  const first = GrowthHistory.parse(await ok(s.ana.request("GET", path)));
  expect(first.runs).toHaveLength(25);
  const next = GrowthHistory.parse(await ok(s.ana.request("GET", `${path}?cursor=${first.cursor}`)));
  expect(next.runs.map((r) => r.id)).toEqual([run.id]);
  expect(next.cursor).toBeNull();
});
