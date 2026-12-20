import { GrowthImprovement, GrowthImprovements } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runGrowthWindow } from "./modules/memory-growth/worker";
import { growthSkill } from "./testing-growth-evaluation";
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

it("attributes public review facts and failures without keeping prompts, names, paths or model errors in operational records", async () => {
  const { deps, enroll, queue, drain, detail } = growthWorker(s);
  await enroll();
  const input = await s.post("zqprivateaudit [[growth:malformed]]");
  const failed = await queue();
  await drain();
  expect(await detail(failed.runId)).toMatchObject({
    state: "incomplete",
    reason: "invalid_output",
    calls: 1,
  });
  await ok(s.ana.request("DELETE", `/api/v1/messages/${input}`));

  await enroll({ expectedVersion: 1, memory: false, skills: true });
  const { skill } = await growthSkill(s, "weekly-delivery", "zqexampleaudit");
  const done = await queue();
  await runGrowthWindow(deps, done, { now: () => new Date(Date.now() + 86_400_000) });
  expect(await detail(done.runId)).toMatchObject({ calls: 3, state: "completed" });
  const base = `/api/v1/skills/${skill.skillId}/improvements`;
  const { items } = GrowthImprovements.parse(await ok(s.ana.request("GET", base)));
  expect(items).toHaveLength(1);
  const report = GrowthImprovement.parse(await ok(s.ana.request("GET", `${base}/${items[0]!.id}`)));
  expect(report.baseVersionId).toBe(skill.versionId);
  const card = `/api/v1/cards/${report.messageId}`;
  const { approval } = await ok(s.ana.request("GET", card));
  await ok(
    s.ana.request("POST", `${card}/decision`, { outcome: "approved", actionHash: approval.actionHash }),
  );
  const stable = await s.su.query(
    "select v.manifest_sha256 from app.skills s join app.skill_versions v on v.id=s.stable_version_id where s.id=$1",
    [skill.skillId],
  );
  expect(stable.rows).toEqual([{ manifest_sha256: report.candidateHash }]);

  const drift = await queue();
  await s.su.query(
    `update app.memory_growth_settings set model=jsonb_set(model,'{modelId}','"removed"'::jsonb) where agent_id=$1`,
    [s.nova],
  );
  await drain();
  expect(await detail(drift.runId)).toMatchObject({ state: "stale", reason: "model_unavailable", calls: 0 });
  expect(s.requests()).toHaveLength(4);
  const audit = (
    await s.su.query(
      "select organization_id,actor_id,actor_kind,user_id,agent_id,action,resource_id,metadata,result from app.audit_events where action like 'memory_growth.%' order by occurred_at",
    )
  ).rows;
  const keys: Record<string, string[]> = {
    enrolled: ["revision", "policyId"],
    queued: ["skipped"],
    reserved: ["stepIds", "purposes"],
    proposed: ["suggestionId", "approvalId", "draftId"],
    evaluated: ["suggestionId", "evaluationId", "status", "cases", "wins", "regressions"],
    finished: ["state", "reason", "steps"],
    skipped: ["reason"],
  };
  expect(new Set(audit.map((row) => row.action))).toEqual(
    new Set(Object.keys(keys).map((action) => `memory_growth.${action}`)),
  );
  for (const row of audit) {
    const action = row.action.split(".")[1];
    const actor = action === "enrolled";
    expect(row).toMatchObject({
      organization_id: s.orgA,
      actor_id: actor ? s.anaId : null,
      actor_kind: actor ? "user" : "system",
      user_id: s.anaId,
      agent_id: s.nova,
    });
    expect(Object.keys(row.metadata).sort()).toEqual(keys[action]!.toSorted());
    if (row.metadata.steps)
      for (const step of row.metadata.steps)
        expect(Object.keys(step).sort()).toEqual(["purpose", "reason", "state"]);
    if (action === "skipped") expect(row.result).toBe("denied");
    if (action === "finished")
      expect(row.result).toBe(row.resource_id === failed.runId ? "error" : "success");
  }
  expect(
    audit.some(
      (row) => row.action === "memory_growth.proposed" && row.metadata.approvalId === report.approvalId,
    ),
  ).toBe(true);
  expect(
    (
      await s.su.query(
        "select actor_id from app.audit_events where action='approval.decided' and resource_id=$1",
        [report.approvalId],
      )
    ).rows,
  ).toContainEqual({ actor_id: s.anaId });
  const jobs = (
    await s.su.query("select data from pgboss.job where name='memory_growth.run' and data->>'agentId'=$1", [
      s.nova,
    ])
  ).rows;
  expect(jobs.length).toBeGreaterThan(0);
  for (const job of jobs)
    expect(Object.keys(job.data).sort()).toEqual(["agentId", "organizationId", "ownerUserId", "runId"]);
  const usage = (
    await s.su.query(
      "select u.subject_id,u.requester_user_id,t.purpose from app.ai_usage_records u join app.memory_growth_steps t on t.id=u.subject_id where t.agent_id=$1",
      [s.nova],
    )
  ).rows;
  expect(new Set(usage.map((row) => row.subject_id)).size).toBe(4);
  expect(usage.map((row) => row.purpose).sort()).toEqual(["baseline", "candidate", "private", "private"]);
  expect(usage.every((row) => row.requester_user_id === s.anaId)).toBe(true);
  const infrastructure = JSON.stringify({ audit, jobs, usage });
  expect(infrastructure).not.toMatch(
    /weekly-delivery|SKILL\.md|MEMORY\.md|private check|Lead with Done|Nova|Ana Gil|provider error/iu,
  );
  expect(JSON.stringify(s.requests())).toMatch(/zqexampleaudit/);
  expect(s.logs.length).toBeGreaterThan(1);
  expect(infrastructure + s.logs.join("")).not.toMatch(
    /zqprivateaudit|zqexampleaudit|\[\[growth:malformed\]\]/iu,
  );
});
