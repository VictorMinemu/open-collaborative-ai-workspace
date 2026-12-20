import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { growthWorker } from "../../testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("does no work for a revoked job and settles the one paid reply when consent changes during a later job", async () => {
  const { enroll, queue, drain, deliver, detail } = growthWorker(s);
  await enroll({ patterns: true, style: true });
  await s.post("Before the pause.");
  const stopped = await queue();
  await enroll({ expectedVersion: 1, enabled: false });
  await drain();
  expect(s.requests()).toHaveLength(0);
  expect(await detail(stopped.runId)).toMatchObject({ state: "stale", calls: 0 });
  await enroll({ patterns: true, style: true, expectedVersion: 2 });
  for (let i = 0; i < 3; i++) await s.post("Please write a briefing. [[growth:delay]]");
  const { runId } = await queue();
  const pending = drain();
  await eventually(() => Promise.resolve(s.requests("private").length === 1));
  await enroll({ expectedVersion: 3, enabled: false });
  await pending;
  await deliver(runId);
  await drain();
  expect(await detail(runId)).toMatchObject({
    state: "stale",
    reason: "consent_changed",
    calls: 1,
    changes: [],
    suggestions: [],
  });
  expect(s.requests()).toHaveLength(1);
  expect(
    (
      await s.su.query(
        "select u.subject_id from app.ai_usage_records u join app.memory_growth_steps t on t.id=u.subject_id where t.run_id=$1",
        [runId],
      )
    ).rows,
  ).toHaveLength(1);
  expect(
    (await s.su.query("select id from app.skill_drafts where growth_suggestion_id is not null")).rows,
  ).toEqual([]);
});
it("does not perform a model call after the owner is deactivated", async () => {
  const { enroll, queue, drain } = growthWorker(s);
  await enroll({ expectedVersion: 4 });
  await s.post("Ignore stale enrollment.");
  const { runId } = await queue();
  const before = s.requests().length;
  await s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.anaId]);
  await drain();
  expect(s.requests()).toHaveLength(before);
  const { rows } = await s.su.query("select state,reason from app.memory_growth_runs where id=$1", [runId]);
  expect(rows[0]).toMatchObject({ state: "stale", reason: "access_lost" });
});
