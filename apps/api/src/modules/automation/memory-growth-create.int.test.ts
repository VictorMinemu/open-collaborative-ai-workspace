import { afterAll, beforeAll, expect, it } from "vitest";
import { proposeSchedule } from "../../testing-growth-pattern";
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

it("only the run-as owner may save, once, through the existing decision or checked editor", async () => {
  const item = await proposeSchedule(s, "Monday review");
  for (const peer of [s.sam, s.mia, s.leo]) {
    expect((await item.detail(peer)).status).toBe(404);
    expect((await item.decide("approved", peer)).status).toBeGreaterThanOrEqual(400);
    expect((await item.edit({}, peer)).status).toBeGreaterThanOrEqual(400);
  }
  const responses = await Promise.all([item.decide(), item.decide()]);
  expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
  expect(await item.state()).toBe("applied");
  expect((await item.edit()).status).toBe(409);
  const changed = await proposeSchedule(s, "Friday review");
  for (const bad of [
    { agentId: s.scout },
    { target: { kind: "channel", conversationId: s.conv.ventas } },
    { trigger: { kind: "webhook" } },
    { trigger: { kind: "schedule", schedule: { cron: "* * * * *", timeZone: "UTC" } } },
  ])
    expect((await changed.edit(bad)).status).toBeGreaterThanOrEqual(400);
  const created = await ok(changed.edit(), 201);
  expect(created.automation).toMatchObject({
    name: "Edited meeting",
    runAs: { id: s.anaId },
    target: { kind: "dm" },
    trigger: { schedule: { cron: "0 10 * * 1", timeZone: "Europe/Paris" } },
  });
  expect((await changed.decide()).status).toBe(409);
  expect(await changed.state()).toBe("applied");
  expect((await s.su.query("select id from app.automations where agent_id=$1", [s.nova])).rows).toHaveLength(
    2,
  );
  expect(
    (await s.su.query("select id from app.automation_runs where organization_id=$1", [s.orgA])).rows,
  ).toHaveLength(0);
});
