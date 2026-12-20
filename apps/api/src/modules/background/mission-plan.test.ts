import { randomUUID } from "node:crypto";
import { MissionPlan } from "@ocw/contracts";
import { expect, it } from "vitest";
import { exampleMission } from "../../testing-missions";
import { missionHash } from "./mission-plan";

it("requires three to five distinct, meaningful criteria and at least one ordered step", () => {
  for (const count of [2, 3, 5, 6])
    expect(MissionPlan.safeParse(exampleMission(count)).success).toBe(count === 3 || count === 5);
  const plan = exampleMission();
  for (const label of ["  check   1 ", "Ｃheck 1"])
    expect(
      MissionPlan.safeParse({ ...plan, criteria: [...plan.criteria, { id: randomUUID(), label }] }).success,
    ).toBe(false);
  expect(MissionPlan.safeParse({ ...plan, steps: ["   "] }).success).toBe(false);
});
it("canonicalizes readers and binds every term, lane, limit and ordinal to the person reviewing", () => {
  const base = {
    organizationId: randomUUID(),
    userId: randomUUID(),
    agentId: randomUUID(),
    conversationId: randomUUID(),
    rootMessageId: null,
    id: randomUUID(),
    revision: 1,
    plan: exampleMission(),
    maxTurns: 5,
    maxHours: 2,
    audience: { unbounded: false, userIds: [randomUUID(), randomUUID()] },
  };
  const hash = missionHash(base);
  expect(
    missionHash({ ...base, audience: { ...base.audience, userIds: [...base.audience.userIds].reverse() } }),
  ).toBe(hash);
  for (const patch of [
    { userId: randomUUID() },
    { agentId: randomUUID() },
    { organizationId: randomUUID() },
    { id: randomUUID() },
    { conversationId: randomUUID() },
    { rootMessageId: randomUUID() },
    { revision: 2 },
    { maxTurns: 6 },
    { maxHours: 3 },
    { audience: { unbounded: true, userIds: [] } },
    { plan: { ...base.plan, assumptions: [] } },
    { plan: { ...base.plan, steps: [...base.plan.steps].reverse() } },
    { plan: { ...base.plan, criteria: [...base.plan.criteria].reverse() } },
  ])
    expect(missionHash({ ...base, ...patch })).not.toBe(hash);
});
