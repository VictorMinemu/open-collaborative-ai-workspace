import { afterAll, beforeAll, expect, it } from "vitest";
import { reserveGrowthCalls } from "./modules/memory-growth/claims";
import { dispatchGrowth } from "./modules/memory-growth/dispatch";
import { applyPersonalReview } from "./modules/memory-growth/personal";
import { reviewRecipe } from "./modules/memory-growth/review-request";
import { growthContext } from "./testing-growth-review";
import { growthWorker } from "./testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "./testing-memory-growth";
import { ok } from "./testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("does not reuse a reserved input after a source revision, or a reply after access changes", async () => {
  const { enroll, deps, asOwner, night } = growthContext(s);
  await enroll();
  const id = await s.post("Use the short checklist.");
  const run = await night();
  const recipe = reviewRecipe("private");
  const claim = await asOwner((tx) => reserveGrowthCalls(tx, deps, run, recipe, new Date()));
  expect(claim).toMatchObject({ ok: true, steps: [{ purpose: "private", state: "reserved" }] });
  await ok(
    s.ana.request("PATCH", `/api/v1/messages/${id}`, {
      body: "Use a timeline instead.",
      learningInput: { kind: "typed" },
    }),
  );
  const stale = await dispatchGrowth(deps, run, recipe);
  expect(stale.ok).toBe(false);
  expect(s.requests()).toEqual([]);

  const latest = await night();
  const paid = await dispatchGrowth(deps, latest, recipe, { now: () => new Date(Date.now() + 86_400_000) });
  if (!paid.ok) throw Error(paid.reason);
  expect(s.requests()).toHaveLength(1);
  expect(JSON.stringify(s.requests())).toContain("Use a timeline instead.");
  expect(JSON.stringify(s.requests())).not.toContain("Use the short checklist.");
  const rule = await ok(
    s.sam.request("POST", "/api/v1/permission-rules", {
      scopeUnitId: null,
      subjectKind: "user",
      subjectId: s.anaId,
      permission: "memory.write",
      effect: "deny",
    }),
  );
  expect(rule.id).toBeTruthy();
  expect((await applyPersonalReview(deps, latest, paid)).ok).toBe(false);
  expect((await dispatchGrowth(deps, latest, recipe)).ok).toBe(false);
  const { queue, drain } = growthWorker(s);
  const job = await queue();
  await drain();
  expect(
    (await s.su.query("select state,reason from app.memory_growth_runs where id=$1", [job.runId])).rows,
  ).toEqual([{ state: "stale", reason: "access_lost" }]);
  expect(s.requests()).toHaveLength(1);
  expect(
    (
      await s.su.query(
        "select id from app.memory_files where scope_id=$1 and lower(path) in ('memory.md','weekly-log.md')",
        [s.ids.anaScope],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await s.su.query(
        "select u.subject_id from app.ai_usage_records u join app.memory_growth_steps t on u.subject_id=t.id where t.agent_id=$1",
        [s.nova],
      )
    ).rows,
  ).toHaveLength(1);
});
