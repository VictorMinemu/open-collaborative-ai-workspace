import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { growthWorker } from "../../testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { runGrowthWindow } from "./worker";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("uses three genuine observations from separate windows for exactly one private proposal and respects a decline", async () => {
  const { deps, enroll, queue, detail, asOwner } = growthWorker(s);
  await enroll({ memory: false, patterns: true });
  let start: string | undefined;
  async function observe(day: number) {
    await s.post("Write a daily briefing");
    const job = await queue();
    if (start)
      await s.su.query("update app.memory_growth_runs set window_start=$1 where id=$2", [start, job.runId]);
    const now = () => new Date(Date.now() + day * 86_400_000);
    await Promise.all([runGrowthWindow(deps, job, { now }), runGrowthWindow(deps, job, { now })]);
    const view = await detail(job.runId);
    start = view.window!.end;
    expect(view.changes).toEqual([]);
    return view;
  }
  expect((await observe(1)).suggestions).toEqual([]);
  expect((await observe(2)).suggestions).toEqual([]);
  const view = await observe(3);
  expect(view.suggestions).toMatchObject([
    {
      action: "skill",
      observations: 3,
      name: "Project briefing",
      state: "pending",
      conversationId: s.conv.dm,
    },
  ]);
  const approvalId = view.suggestions[0]!.approvalId!;
  expect(await asOwner((tx) => deps.approvals.hasPendingLink(tx, approvalId, null))).toBe(false);
  expect(await asOwner((tx) => deps.approvals.hasPendingLink(tx, approvalId, s.nova))).toBe(true);
  // A link in history must be checked live without constructing a complete second approval card.
  const render = vi.spyOn(deps.approvals, "get");
  try {
    expect((await detail(view.id)).suggestions).toEqual(view.suggestions);
    expect(render).not.toHaveBeenCalled();
  } finally {
    render.mockRestore();
  }
  const route = `/api/v1/approvals/${approvalId}`;
  const approval = await ok(s.ana.request("GET", route));
  expect(approval).toMatchObject({ kind: "skill.save", status: "pending" });
  await ok(
    s.ana.request("POST", `${route}/decision`, { outcome: "denied", actionHash: approval.actionHash }),
  );
  expect(await asOwner((tx) => deps.approvals.hasPendingLink(tx, approvalId, s.nova))).toBe(false);
  const closed = (await detail(view.id)).suggestions;
  expect(closed).toMatchObject([
    { state: "declined", observations: 0, conversationId: null, messageId: null, approvalId: null },
  ]);
  expect(JSON.stringify(closed)).not.toMatch(/briefing/i);
  expect((await observe(4)).suggestions).toEqual([]);
  expect(s.requests("private")).toHaveLength(4);
  expect(
    (await s.su.query("select id from app.skill_drafts where growth_suggestion_id is not null")).rows,
  ).toHaveLength(1);
  expect(
    (
      await s.su.query(
        "select id from app.memory_files where scope_id=$1 and lower(path) in ('memory.md','weekly-log.md')",
        [s.ids.anaScope],
      )
    ).rows,
  ).toEqual([]);
});

it("does not spend a review or create a destination when every private chat is archived", async () => {
  const { deps, queue, detail } = growthWorker(s);
  await s.su.query("update app.conversations set archived_at=now() where id=any($1::uuid[])", [
    [s.conv.dm, s.conv.agent],
  ]);
  for (let i = 0; i < 3; i++) await s.post("Write a weekly reminder.");
  const job = await queue();
  const before = s.requests().length;
  await runGrowthWindow(deps, job, { now: () => new Date(Date.now() + 5 * 86_400_000) });
  expect(await detail(job.runId)).toMatchObject({ calls: 0, changes: [], suggestions: [] });
  expect(s.requests()).toHaveLength(before);
  expect(
    (await s.su.query("select id from app.automations where organization_id=$1", [s.orgA])).rows,
  ).toHaveLength(0);
});
