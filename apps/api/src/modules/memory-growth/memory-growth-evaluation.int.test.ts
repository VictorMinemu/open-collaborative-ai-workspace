import { afterAll, beforeAll, expect, it } from "vitest";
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
it("compares the same authorized prompt on two exact manifests and retains decisions and usage without output", async () => {
  const { run, deps, item, example, skill, prefix, extra } = await evaluationFixture(s);
  const fire = () => evaluateGrowthCandidate(deps, run, item.id);
  expect(await fire()).toMatchObject({
    ok: true,
    score: {
      status: "complete",
      revision: 1,
      cases: [{ id: example.id, label: example.label, baseline: false, candidate: true }],
      wins: 1,
      regressions: 0,
    },
    recommend: true,
  });
  await fire();
  for (const arm of ["baseline", "candidate"]) {
    const calls = s.requests(arm);
    expect(calls).toHaveLength(1);
    const request = JSON.stringify(calls[0]!.body);
    expect(request).toContain(example.id);
    expect(request).toContain(example.prompt);
    expect(request).toContain("license: MIT");
    expect(request).toContain(extra.trim());
    expect(request).not.toMatch(/Outcome first|private check|forbidden|required|Please give/iu);
    expect(calls[0]!.body).not.toHaveProperty("tools");
    expect(calls[0]!.body).not.toHaveProperty("tool_choice");
    expect(request).toContain(arm === "baseline" ? "Start with pending." : "Lead with Done.");
  }
  const usage = await s.su.query(
    `select t.id,t.purpose,t.model,u.requester_user_id as payer,u.kind from app.memory_growth_steps t join app.ai_usage_records u on u.subject_id=t.id where t.run_id=$1 and t.purpose in ('baseline','candidate') order by t.purpose`,
    [run.id],
  );
  expect(usage.rows).toHaveLength(2);
  expect(usage.rows[0].id).not.toBe(usage.rows[1].id);
  expect(usage.rows[0].model).toEqual(usage.rows[1].model);
  expect(usage.rows.every((r) => r.payer === s.anaId && r.kind === "skill_evaluation")).toBe(true);
  const row = (
    await s.su.query("select * from app.skill_growth_evaluations where suggestion_id=$1", [item.id])
  ).rows[0];
  expect(row).toMatchObject({
    skill_id: skill.skillId,
    base_version_id: skill.versionId,
    example_revision: 1,
    example_ids: [example.id],
    base_hash: skill.manifestSha256,
    baseline_step_id: usage.rows[0].id,
    candidate_step_id: usage.rows[1].id,
  });
  expect(row.candidate_hash).not.toBe(row.base_hash);
  expect(JSON.stringify(row)).not.toMatch(/Done\. Next|private check|Draft a short update|Pending\./u);
  expect(JSON.stringify(row)).not.toContain(prefix);
  expect(
    (
      await s.su.query("select stable_version_id,candidate_version_id from app.skills where id=$1", [
        skill.skillId,
      ])
    ).rows[0],
  ).toEqual({ stable_version_id: skill.versionId, candidate_version_id: null });
});

it("has no paid comparison and no recommendation without human examples", async () => {
  const previous = s.requests().length;
  const { run, deps, item, now } = await evaluationFixture(s, null, 1);
  expect(await evaluateGrowthCandidate(deps, run, item.id, { now })).toMatchObject({
    ok: true,
    score: { status: "no_examples", cases: [] },
    recommend: false,
  });
  expect(s.requests()).toHaveLength(previous + 1);
});
it("accounts for an invalid baseline once without starting the candidate or recording a win", async () => {
  const previous = s.requests("candidate").length;
  const { run, deps, item, now } = await evaluationFixture(s, "[[growth:mismatch]] Write an update", 2);
  expect(await evaluateGrowthCandidate(deps, run, item.id, { now })).toMatchObject({
    ok: false,
    reason: "invalid_output",
  });
  await evaluateGrowthCandidate(deps, run, item.id, { now });
  expect(s.requests("candidate")).toHaveLength(previous);
  const usage = await s.su.query(
    "select t.purpose from app.memory_growth_steps t join app.ai_usage_records u on u.subject_id=t.id where t.run_id=$1 and t.purpose in ('baseline','candidate')",
    [run.id],
  );
  expect(usage.rows).toEqual([{ purpose: "baseline" }]);
  expect(
    (
      await s.su.query(
        "select scores->>'status' as status from app.skill_growth_evaluations where suggestion_id=$1",
        [item.id],
      )
    ).rows,
  ).toEqual([{ status: "incomplete" }]);
});
