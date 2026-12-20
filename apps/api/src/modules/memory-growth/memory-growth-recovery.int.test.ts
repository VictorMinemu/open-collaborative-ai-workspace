import { afterAll, beforeAll, expect, it } from "vitest";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { reserveGrowthCalls } from "./claims";
import { dispatchGrowth } from "./dispatch";
import { reconcileGrowthRun } from "./recovery";
import { reviewRecipe } from "./review-request";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("recovers only durable token measurements and never redelivers an ambiguous request", async () => {
  const { deps, asOwner, night, enroll } = growthContext(s);
  await enroll({ style: true });
  await s.post("Clearly state one next step.");
  const run = await night();
  for (const stage of ["private", "style"] as const) {
    const reserved = await asOwner((tx) =>
      reserveGrowthCalls(tx, deps, run, reviewRecipe(stage), new Date()),
    );
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) throw new Error("reservation failed");
    const usage = stage === "style" ? { inputTokens: 14, outputTokens: 9, estimated: false } : null;
    await s.su.query(
      "update app.memory_growth_steps set state='dispatching',usage=$1,updated_at=now()-interval '10 minutes' where id=$2",
      [usage, reserved.steps[0]!.id],
    );
  }
  await reconcileGrowthRun(deps, run);
  await reconcileGrowthRun(deps, run);
  for (const stage of ["private", "style"] as const)
    expect((await dispatchGrowth(deps, run, reviewRecipe(stage))).ok).toBe(false);
  expect(s.requests()).toHaveLength(0);
  const { rows } = await s.su.query(
    `select g.purpose,g.state,u.input_tokens from app.memory_growth_steps g left join app.ai_usage_records u on u.subject_id=g.id where g.run_id=$1 order by purpose`,
    [run.id],
  );
  expect(rows).toEqual([
    { purpose: "private", state: "incomplete", input_tokens: null },
    { purpose: "style", state: "incomplete", input_tokens: 14 },
  ]);
});
