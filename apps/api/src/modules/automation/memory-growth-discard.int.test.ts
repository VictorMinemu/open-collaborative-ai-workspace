import { afterAll, beforeAll, expect, it } from "vitest";
import { observePattern, proposeSchedule, scheduleProposal } from "../../testing-growth-pattern";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
  await growthContext(s).enroll({ memory: false, patterns: true });
});
afterAll(async () => {
  await s?.stop();
});

it("discard persists, obsolete evidence and changed consent invalidate both direct and edited actions", async () => {
  const d = await proposeSchedule(s, "Practice weekly");
  await ok(d.decide("denied"));
  expect(await d.state()).toBe("declined");
  expect((await d.edit()).status).toBe(409);
  expect(await (await observePattern(s, scheduleProposal("Practice weekly"), 2)).stage()).toBeNull();
  const old = await proposeSchedule(s, "Practice twice");
  await ok(s.ana.request("DELETE", `/api/v1/messages/${old.messageIds[1]}`));
  expect(JSON.stringify((await old.detail()).body)).not.toMatch(/Practice twice|upcoming topics/i);
  expect((await old.edit()).status).toBeGreaterThanOrEqual(400);
  expect((await old.decide()).status).toBeGreaterThanOrEqual(400);
  const off = await proposeSchedule(s, "Practice again");
  await s.su.query(
    "update app.memory_growth_settings set enabled=false,revision=revision+1,next_run=null where agent_id=$1",
    [s.nova],
  );
  expect((await off.edit()).status).toBeGreaterThanOrEqual(400);
  expect((await off.decide()).status).toBeGreaterThanOrEqual(400);
  expect((await s.su.query("select id from app.automations where agent_id=$1", [s.nova])).rows).toHaveLength(
    0,
  );
});
