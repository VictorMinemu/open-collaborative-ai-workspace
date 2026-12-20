import { randomUUID } from "node:crypto";
import { FollowUpView } from "@ocw/contracts";
export function followFixture(status: FollowUpView["status"] = "active") {
  const id = randomUUID(),
    agentId = randomUUID(),
    source = randomUUID(),
    criteria = [{ id: randomUUID(), label: "Receipt matches the order", test: "review" }];
  const now = "2026-12-14T15:00:00.000Z";
  return FollowUpView.parse({
    id,
    agentId,
    version: 4,
    revision: 2,
    actionHash: "a".repeat(64),
    status,
    model: null,
    terms: {
      objective: "Confirm the delivery",
      timeZone: "America/Bogota",
      reviewDays: 2,
      reminderDays: 7,
      criteria,
      actions: ["read", "compare", "record", "remind"],
      requiresApproval: ["close", "external_action"],
      assessment: "deterministic",
    },
    source: { kind: "webhook", id: source },
    sourceLabel: "Supplier updates",
    sourceVersion: randomUUID(),
    sourceLink: { kind: "automation", id: source },
    nextReviewAt: now,
    nextReminderAt: "2026-12-19T15:00:00.000Z",
    criteria: [
      {
        id: criteria[0]?.id,
        label: criteria[0]?.label,
        outcome: "review",
        checkedAt: now,
        evidence: [{ label: "Verified receipt", link: { kind: "automation", id: source } }],
      },
    ],
    lastResult: "needs_review",
    history: [{ cause: "event", outcome: "needs_review", at: now }],
  });
}
