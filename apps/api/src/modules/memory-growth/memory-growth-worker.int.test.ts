import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { growthSkill } from "../../testing-growth-evaluation";
import { salesChannel } from "../../testing-growth-review";
import { growthWorker } from "../../testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("runs a real tick, isolates all three audiences, meters the pair and ignores duplicate jobs", async () => {
  const { enroll, queue, drain, deliver, detail } = growthWorker(s);
  await salesChannel(s);
  await enroll({ style: true, skills: true, sharedScopeId: s.ids.teamScope });
  await s.post("Start the team update with a summary. [[growth:delay]]");
  await s.post("My private notebook is blue.", { conv: s.conv.dm });
  await growthSkill(s, "release-notes");
  const { runId } = await queue();
  const first = drain();
  await eventually(() => Promise.resolve(s.requests("private").length > 0));
  await deliver(runId);
  await drain();
  await first;
  await deliver(runId);
  await drain();
  const run = await detail(runId);
  expect(run).toMatchObject({ state: "completed", calls: 5 });
  expect(run.steps.map((x) => x.purpose).sort()).toEqual([
    "baseline",
    "candidate",
    "private",
    "shared",
    "style",
  ]);
  expect(run.steps.every((x) => x.state === "completed")).toBe(true);
  expect(s.requests()).toHaveLength(5);
  expect(JSON.stringify(s.requests("style"))).not.toMatch(
    /Start with pending|Lead with the next|template|MEMORY\.md|weekly-log/iu,
  );
  expect(JSON.stringify(s.requests("style"))).toContain("My private notebook");
  expect(JSON.stringify(s.requests("shared"))).not.toContain("My private notebook");
  expect(run.changes.map((c) => c.path).sort()).toEqual(["MEMORY.md", "weekly-log.md"]);
  const actions = await s.su.query(
    "select kind,status from app.approval_requests where kind in ('memory.write','memory.profile') order by kind",
  );
  expect(actions.rows).toEqual([
    { kind: "memory.profile", status: "pending" },
    { kind: "memory.write", status: "pending" },
  ]);
  expect(
    (
      await s.su.query("select id from app.memory_files where scope_id=$1 and lower(path)='memory.md'", [
        s.ids.teamScope,
      ])
    ).rows,
  ).toEqual([]);
  const paid = await s.su.query(
    "select u.requester_user_id as payer from app.ai_usage_records u join app.memory_growth_steps t on u.subject_id=t.id where t.run_id=$1",
    [runId],
  );
  expect(paid.rows).toHaveLength(5);
  expect(paid.rows.every((x) => x.payer === s.anaId)).toBe(true);
});
it("records per-purpose skips before reservation for an empty window", async () => {
  const { enroll, queue, drain, detail } = growthWorker(s);
  await enroll({ expectedVersion: 1, style: true });
  const previous = s.requests().length;
  const { runId } = await queue();
  await drain();
  const run = await detail(runId);
  expect(run).toMatchObject({
    state: "skipped",
    reason: "no_sources",
    calls: 0,
    changes: [],
    suggestions: [],
  });
  expect(run.steps.map((s) => s.purpose).sort()).toEqual(["private", "style"]);
  expect(run.steps.every((x) => x.reason === "no_sources" && x.state === "skipped")).toBe(true);
  expect(s.requests()).toHaveLength(previous);
});
