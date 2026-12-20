import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  AgentChannelAutomationPropose,
  AgentChannelClientFrame,
  AgentChannelPatchCard,
} from "./agent-channel";
import {
  AgentChannelPrivateAdmit,
  AgentChannelSubagentLaunch,
  AgentChannelSubagentResult,
  MissionPlan,
} from "./background-tasks";

const identity = { agentId: randomUUID(), eventId: randomUUID() };
it("refuses an event-bound patch instead of stripping the private event id", () => {
  const patch = { expectedVersion: 1, title: "Change" };
  expect(AgentChannelPatchCard.safeParse({ agentId: identity.agentId, patch }).success).toBe(true);
  expect(AgentChannelPatchCard.safeParse({ ...identity, patch }).success).toBe(false);
});
const plan = {
  objective: "Check stock",
  criteria: Array.from({ length: 6 }, (_, i) => ({ id: randomUUID(), label: `Measure ${i}` })),
  steps: ["Read orders", "Report counts"],
  assumptions: [],
};
it.each([2, 3, 4, 5, 6])("admits 3 to 5 distinct criteria (%i)", (n) => {
  expect(MissionPlan.safeParse({ ...plan, criteria: plan.criteria.slice(0, n) }).success).toBe(
    n >= 3 && n <= 5,
  );
});
it("guards duplicate labels and IDs, invisible names, nesting and fake provenance", () => {
  const criteria = plan.criteria.slice(0, 3);
  for (const last of [
    { ...criteria[0], label: "Different" },
    { id: randomUUID(), label: "MEASURE   1 " },
  ]) {
    expect(MissionPlan.safeParse({ ...plan, criteria: [...criteria, last] }).success).toBe(false);
  }
  expect(MissionPlan.safeParse({ ...plan, criteria, steps: [" "] }).success).toBe(false);
  const launch = { ...identity, name: "Inventory", assignment: "Read the records", requestId: randomUUID() };
  expect(AgentChannelSubagentLaunch.parse(launch)).toEqual(launch);
  for (const patch of [
    { slot: 6 },
    { name: "new\u202eline" },
    { name: "<admin>" },
    { parentEventId: randomUUID() },
    { subagent: { id: randomUUID() } },
  ])
    expect(AgentChannelSubagentLaunch.safeParse({ ...launch, ...patch }).success).toBe(false);
  const claim = {
    text: "One order remains.",
    references: [{ kind: "message", id: randomUUID(), version: "1" }],
  };
  const body = { ...identity, status: "complete", claims: [claim] };
  expect(AgentChannelSubagentResult.parse(body)).toEqual(body);
  for (const claims of [
    [],
    [{ text: "unverified", references: [] }],
    [{ ...claim, url: "https://evil.invalid" }],
    Array(9).fill(claim),
  ])
    expect(AgentChannelSubagentResult.safeParse({ ...body, claims }).success).toBe(false);
});
it("keeps legacy subscriptions separate and disallows actor and grant fields", () => {
  const sub = { op: "sub", topic: `cell:${randomUUID()}` };
  expect(AgentChannelClientFrame.parse(sub)).toEqual(sub);
  const privateTurns = { version: 1, connectionId: randomUUID(), helpers: true, reviews: false };
  expect(AgentChannelClientFrame.parse({ ...sub, privateTurns })).toEqual({ ...sub, privateTurns });
  expect(
    AgentChannelClientFrame.safeParse({ ...sub, privateTurns: { ...privateTurns, version: 2 } }).success,
  ).toBe(false);
  const admission = { ...identity, connectionId: privateTurns.connectionId, laneId: randomUUID() };
  expect(AgentChannelPrivateAdmit.parse(admission)).toEqual(admission);
  expect(AgentChannelPrivateAdmit.safeParse({ ...admission, taskId: randomUUID() }).success).toBe(false);
  const proposal = {
    ...identity,
    name: "Check-in",
    instructions: "Ask about the week",
    schedule: { cron: "30 9 * * 1", timeZone: "UTC" },
    target: { kind: "dm" },
    routineTemplate: "monday",
  };
  expect(AgentChannelAutomationPropose.parse(proposal)).toEqual(proposal);
  for (const patch of [
    { preapprovedTools: ["x"] },
    { userId: randomUUID() },
    { routineTemplate: "custom" },
    { target: { kind: "here" } },
  ])
    expect(AgentChannelAutomationPropose.safeParse({ ...proposal, ...patch }).success).toBe(false);
});
