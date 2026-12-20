import { afterAll, beforeAll, expect, it } from "vitest";
import { proposeSchedule, skillProposal } from "./testing-growth-pattern";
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

it("binds immutable approvals to the actual owner and rejects borrowed credentials, duplicate saves and withdrawn sources", async () => {
  const { enroll } = growthWorker(s);
  await enroll({ memory: false, patterns: true });
  const skill = await skillProposal(s, "shipping-overview");
  const schedule = await proposeSchedule(s, "Release notes reminder");
  const href = `/api/v1/cards/${skill.messageId}`;
  const { approval } = await ok(s.ana.request("GET", href));
  const automation = await ok(schedule.detail());
  expect(automation.id).toBe(schedule.approvalId);
  expect(automation.actionHash).not.toBe(approval.actionHash);
  for (const user of [s.mia, s.lia, s.sam, s.leo]) {
    expect((await skill.view(user)).status).toBe(404);
    expect((await schedule.detail(user)).status).toBe(404);
    expect((await skill.edit(user)).status).toBeGreaterThanOrEqual(400);
    expect((await schedule.edit({}, user)).status).toBeGreaterThanOrEqual(400);
    expect((await skill.decide("approved", user)).status).toBeGreaterThanOrEqual(400);
    expect((await schedule.decide("approved", user)).status).toBeGreaterThanOrEqual(400);
  }
  const wrong = await s.ana.request("POST", `${href}/decision`, {
    outcome: "approved",
    actionHash: automation.actionHash,
  });
  expect(wrong.status).toBeGreaterThanOrEqual(400);
  expect(await skill.state()).toBe("pending");
  expect(await schedule.state()).toBe("pending");
  const wins = await Promise.all([skill.edit(), skill.decide()]);
  expect(wins.filter((response) => response.status >= 200 && response.status < 300)).toHaveLength(1);
  expect(wins.every((response) => response.status < 500)).toBe(true);
  expect(await skill.state()).toBe("applied");
  expect((await skill.edit()).status).toBeGreaterThanOrEqual(400);
  expect((await skill.decide()).status).toBeGreaterThanOrEqual(400);
  const saved = await s.su.query(
    "select id,stable_version_id from app.skills where name='shipping-overview' and owner_user_id=$1",
    [s.anaId],
  );
  expect(saved.rows).toHaveLength(1);
  expect(saved.rows[0].stable_version_id).toBeTruthy();
  await ok(s.ana.request("DELETE", `/api/v1/messages/${schedule.messageIds[0]}`));
  const withheld = await ok(schedule.detail());
  expect(withheld.viewerCan).toEqual([]);
  expect(withheld.view).toEqual({
    type: "fields",
    title: "This proposal is no longer available",
    fields: [],
  });
  expect(JSON.stringify(withheld)).not.toMatch(/Release notes reminder|upcoming topics|0 9 \* \* 1/u);
  expect((await schedule.edit()).status).toBeGreaterThanOrEqual(400);
  expect((await schedule.decide()).status).toBeGreaterThanOrEqual(400);
  const summary = await s.ana.request("GET", `/api/v1/cards/${schedule.messageId}`);
  expect(JSON.stringify(summary)).not.toMatch(/Release notes reminder|upcoming topics|0 9 \* \* 1/u);
  expect((await s.su.query("select id from app.automations where agent_id=$1", [s.nova])).rows).toEqual([]);
  expect(s.requests()).toEqual([]);
});
