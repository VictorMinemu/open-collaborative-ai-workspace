import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { evaluationFixture } from "../../testing-growth-evaluation";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { evaluateGrowthCandidate } from "./evaluate";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("edits between arms preserve usage for the first arm, invalidate the comparison and suppress the second", async () => {
  const { run, deps, item, update } = await evaluationFixture(s, "[[growth:delay]] Write an update");
  const evaluating = evaluateGrowthCandidate(deps, run, item.id);
  await eventually(() => Promise.resolve(s.requests("baseline").length === 1));
  await update(1);
  expect(await evaluating).toMatchObject({ ok: false });
  expect(s.requests("candidate")).toHaveLength(0);
  const proof = await s.su.query(
    `select t.purpose,t.state,u.kind from app.memory_growth_steps t left join app.ai_usage_records u on u.subject_id=t.id where t.run_id=$1 and t.purpose in ('baseline','candidate') order by t.purpose`,
    [run.id],
  );
  expect(proof.rows).toMatchObject([
    { purpose: "baseline", kind: "skill_evaluation" },
    { purpose: "candidate", kind: null },
  ]);
  expect(
    (
      await s.su.query(
        "select id from app.skill_growth_evaluations where suggestion_id=$1 and scores->>'status'='complete'",
        [item.id],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (await s.su.query("select id from app.skill_drafts where growth_suggestion_id=$1", [item.id])).rows,
  ).toEqual([]);
  await evaluateGrowthCandidate(deps, run, item.id);
  expect(s.requests("baseline")).toHaveLength(1);
  expect(s.requests("candidate")).toHaveLength(0);
});

it("revoking consent while the baseline runs stops the candidate and retains usage", async () => {
  const { run, deps, item, now, enroll } = await evaluationFixture(s, "[[growth:delay]] Write an update", 1);
  const previous = s.requests("baseline").length;
  const evaluating = evaluateGrowthCandidate(deps, run, item.id, { now });
  await eventually(() => Promise.resolve(s.requests("baseline").length === previous + 1));
  await enroll({ expectedVersion: 2, enabled: false });
  expect(await evaluating).toMatchObject({ ok: false });
  expect(s.requests("candidate")).toHaveLength(0);
  expect(
    (
      await s.su.query(
        "select t.purpose from app.memory_growth_steps t join app.ai_usage_records u on u.subject_id=t.id where t.run_id=$1 and t.purpose in ('baseline','candidate')",
        [run.id],
      )
    ).rows,
  ).toEqual([{ purpose: "baseline" }]);
  expect(
    (await s.su.query("select id from app.skill_growth_evaluations where suggestion_id=$1", [item.id])).rows,
  ).toEqual([]);
});
