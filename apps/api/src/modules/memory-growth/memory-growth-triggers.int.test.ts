import { GrowthImprovement, GrowthImprovements } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { growthSkill, skillExample } from "../../testing-growth-evaluation";
import { growthWorker } from "../../testing-growth-worker";
import { type GrowthWorld, startGrowthDevice, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { runGrowthWindow } from "./worker";

let s: GrowthWorld;
let d: Awaited<ReturnType<typeof startGrowthDevice>>;
beforeAll(async () => {
  s = await startGrowthWorld({ storage: true });
  d = await startGrowthDevice(s);
});
afterAll(async () => {
  await d?.device.close();
  await s?.stop();
});
async function comparison(id: string) {
  const path = `/api/v1/skills/${id}/improvements`;
  const { items } = GrowthImprovements.parse(await ok(s.ana.request("GET", path)));
  expect(items).toHaveLength(1);
  const route = `${path}/${items[0]!.id}`;
  const result = GrowthImprovement.parse(await ok(s.ana.request("GET", route)));
  expect(result.skillId).toBe(id);
  expect(result.evaluation).toMatchObject({ status: "complete", wins: 1, regressions: 0 });
  expect(result.diff).toContain("Lead with Done");
  expect(result.approvalId).toBeTruthy();
  expect(result.messageId).toBeTruthy();
  expect(result.waiting).toBe(false);
  for (const actor of [s.mia, s.sam, s.leo]) expect((await actor.request("GET", route)).status).toBe(404);
  return result;
}

it("reaches both comparisons through registered queues and meters a single pair per day", async () => {
  const worker = growthWorker(s);
  const { enroll, deps, asOwner, queue, drain, detail, deliver } = worker;
  const personal = d.canaries.personal;
  await ok(
    s.ana.request("PUT", `/api/v1/skills/${personal.skillId}/examples`, {
      expectedVersion: 0,
      examples: [skillExample()],
    }),
  );
  await enroll({ memory: false, skills: true, completions: true });
  const { id } = await ok(d.send("Give the next step after the outcome.", personal.versionId));
  await d.run(id);
  const sequence = ++d.device.seq;
  d.device.event(d.sessionId, { type: "session.state", status: "completed" }, sequence);
  const receipt = async () =>
    (
      await s.su.query(
        "select id from app.memory_growth_completions where work_session_id=$1 and last_local_seq=$2",
        [d.sessionId, sequence],
      )
    ).rows[0];
  await eventually(async () => !!(await receipt()));
  const payload = { organizationId: s.orgA, workSessionId: d.sessionId, receiptId: (await receipt()).id };
  await asOwner((tx) => deps.core.jobs.sendInTx(tx, "memory_growth.completed", payload));
  await deps.core.jobs.drain("memory_growth.completed");
  await drain();
  const completions = await s.su.query(
    "select id from app.memory_growth_runs where work_session_id=$1 and trigger='completion'",
    [d.sessionId],
  );
  expect(completions.rows).toHaveLength(1);
  const completionId = String(completions.rows[0].id);
  expect(await detail(completionId)).toMatchObject({ trigger: "completion", calls: 3, state: "completed" });
  const first = await comparison(personal.skillId);
  expect(first.trigger).toBe("completion");
  expect(s.requests("completion")).toHaveLength(1);

  const next = await growthSkill(s, "daily-report");
  const job = await queue();
  await deliver(completionId);
  await drain();
  expect(await detail(job.runId)).toMatchObject({
    trigger: "nightly",
    calls: 1,
    state: "deferred",
    reason: "deferred",
  });
  expect(s.requests("baseline")).toHaveLength(1);
  expect(s.requests("candidate")).toHaveLength(1);
  expect(s.requests("private")).toHaveLength(1);
  await deliver(job.runId);
  await drain();
  expect(s.requests()).toHaveLength(4);
  const tomorrow = () => new Date(Date.now() + 86400000);
  await runGrowthWindow(deps, { ...job, ownerUserId: s.miaId }, { now: tomorrow });
  await runGrowthWindow(deps, { ...job, organizationId: s.orgB }, { now: tomorrow });
  expect(s.requests()).toHaveLength(4);
  await runGrowthWindow(deps, job, { now: tomorrow });
  const second = await comparison(next.skill.skillId);
  expect(second.trigger).toBe("nightly");
  expect(second.approvalId).not.toBe(first.approvalId);
  expect(await detail(job.runId)).toMatchObject({ state: "completed", calls: 3 });
  expect(s.requests()).toHaveLength(6);
  expect(s.requests("private")).toHaveLength(1);
  const billed = await s.su.query(
    `select day,count(*)::int as n from app.memory_growth_steps t join app.ai_usage_records u on u.subject_id=t.id where t.agent_id=$1 and t.purpose in ('baseline','candidate') group by day`,
    [s.nova],
  );
  expect(billed.rows.map((x) => x.n)).toEqual([2, 2]);
  expect(
    (
      await s.su.query(
        "select count(*)::int as n from app.skill_drafts where growth_suggestion_id is not null",
      )
    ).rows[0].n,
  ).toBe(2);
  await enroll({ expectedVersion: 1, enabled: false });
  await asOwner((tx) => deps.core.jobs.sendInTx(tx, "memory_growth.completed", payload));
  await deps.core.jobs.drain("memory_growth.completed");
  await deliver(job.runId);
  await drain();
  expect(s.requests()).toHaveLength(6);
  expect(
    (await s.su.query("select id from app.approval_requests where kind='skill.save' and status='pending'"))
      .rows,
  ).toHaveLength(0);
});
