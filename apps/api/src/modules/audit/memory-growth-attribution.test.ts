import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { toAuditRow } from "./index";

it("distinguishes the scheduled system actor from the owner whose review ran", () => {
  const org = randomUUID();
  const owner = randomUUID();
  const agentId = randomUUID();
  const event = { action: "memory_growth.queued", agentId, userId: owner, resourceType: "memory_growth_run" };
  expect(toAuditRow(org, owner, { ...event, actorKind: "system", actorId: null })).toMatchObject({
    organizationId: org,
    actorKind: "system",
    actorId: null,
    userId: owner,
    agentId,
  });
  expect(toAuditRow(org, owner, { ...event, action: "memory_growth.enrolled" })).toMatchObject({
    actorKind: "user",
    actorId: owner,
    userId: owner,
    agentId,
  });
  expect(
    toAuditRow(org, owner, {
      ...event,
      action: "memory_growth.applied",
      actorKind: "agent",
      actorId: agentId,
    }),
  ).toMatchObject({
    actorKind: "agent",
    actorId: agentId,
    userId: owner,
    agentId,
  });
});
