import { expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { proposeSchedule } from "../../testing-growth-pattern";
import { growthWorker } from "../../testing-growth-worker";
import { startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

it("deactivation closes a held schedule, forgets only derived evidence, and still meters the in-flight answer", async () => {
  const s = await startGrowthWorld();
  try {
    const { enroll, queue, drain, deliver } = growthWorker(s);
    const note = await ok(
      s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, {
        path: "Keep.md",
        content: "My own note.",
      }),
    );
    await enroll({ patterns: true, style: true });
    const held = await proposeSchedule(s, "Before losing access");
    await s.post("Observe this direct request [[growth:delay]]");
    const { runId } = await queue();
    const response = drain();
    await eventually(() => Promise.resolve(s.requests("private").length === 1));
    const path = `/api/v1/members/${s.anaId}`;
    expect((await s.leo.request("POST", `${path}/deactivate`)).status).not.toBe(200);
    await ok(s.sam.request("POST", `${path}/deactivate`));
    await response;
    await ok(s.sam.request("POST", `${path}/reactivate`));
    await deliver(runId);
    await drain();
    const check = await s.su.query(
      `select enabled,model,revision,memory,patterns,allow_metered,enrolled_at,
  (select status from app.approval_requests where id=$2) as approval,
  (select count(*)::int from app.memory_growth_evidence where agent_id=$1) as evidence,
  (select count(*)::int from app.memory_growth_suggestions where agent_id=$1 and payload is not null) as drafts,
  (select count(*)::int from app.memory_growth_runs where agent_id=$1 and cleared_at is null) as history,
  (select count(*)::int from app.ai_usage_records u join app.memory_growth_steps t on t.id=u.subject_id where t.agent_id=$1) as billed,
  (select content from app.memory_files where id=$3) as note
  from app.memory_growth_settings where agent_id=$1`,
      [s.nova, held.approvalId, note.id],
    );
    expect(check.rows[0]).toMatchObject({
      enabled: false,
      model: null,
      revision: 2,
      memory: false,
      patterns: false,
      allow_metered: false,
      enrolled_at: null,
      approval: "failed",
      evidence: 0,
      drafts: 0,
      history: 0,
      billed: 1,
      note: "My own note.",
    });
    expect(s.requests()).toHaveLength(1);
  } finally {
    await s.stop();
  }
});
