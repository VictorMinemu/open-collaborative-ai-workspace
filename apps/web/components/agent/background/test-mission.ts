import { randomUUID } from "node:crypto";
import { MissionView } from "@ocw/contracts";
export function missionFixture(accepted = false) {
  const criteria = ["Count cartons", "Check receipt", "Confirm delivery"].map((label) => ({
    id: randomUUID(),
    label,
  }));
  const rootMessageId = randomUUID(),
    conversationId = randomUUID();
  const startedAt = "2026-12-13T10:00:00.000Z";
  const taskMessageId = accepted ? randomUUID() : null;
  return MissionView.parse({
    agentId: randomUUID(),
    id: randomUUID(),
    agentName: "Scout",
    conversationKind: "channel",
    conversationId,
    rootMessageId,
    requester: true,
    occupied: false,
    taskMessageId,
    plan: {
      criteria,
      objective: "Verify supplier release",
      steps: ["Read manifest", "Check totals"],
      assumptions: ["Manifest is current"],
    },
    version: 1,
    revision: 1,
    actionHash: "a".repeat(64),
    audience: "Three people in this thread",
    maxTurns: 40,
    maxHours: 8,
    status: accepted ? "accepted" : "draft",
    canDecide: !accepted,
    step: 1,
    taskId: accepted ? randomUUID() : null,
    taskStatus: accepted ? "running" : null,
    outcome: null,
    startedAt: accepted ? startedAt : null,
    deadline: accepted ? "2026-12-13T18:00:00.000Z" : null,
    finishedAt: null,
    remainingTurns: accepted ? 37 : 40,
    criteria: criteria.map((c, i) => ({
      ...c,
      outcome: accepted && i !== 2 ? "met" : "pending",
      checkedAt: accepted ? startedAt : null,
      evidence:
        accepted && i !== 2
          ? [
              {
                label: "Verified manifest",
                link: {
                  kind: "message",
                  messageId: rootMessageId,
                  conversationId,
                  conversationKind: "channel",
                  threadRootId: null,
                },
              },
            ]
          : [],
    })),
  });
}
