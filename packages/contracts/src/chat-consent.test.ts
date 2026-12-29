import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { AgentChannelApprovalAnswer, formatChatConsent, parseChatConsent } from "./chat-consent";

it("reads exactly one well-formed claim and refuses everything else", () => {
  const claim = { eventId: randomUUID(), message: "current" as const, scope: "once" as const };
  expect(parseChatConsent(formatChatConsent(claim))).toEqual(claim);
  const earlier = { ...claim, message: randomUUID(), scope: "ongoing" as const };
  expect(parseChatConsent(formatChatConsent(earlier))).toEqual(earlier);
  for (const raw of [
    undefined,
    "",
    ["a"],
    `${claim.eventId};current`,
    `${claim.eventId};current;always`,
    `${claim.eventId};last;once`,
    `${formatChatConsent(claim)};extra`,
    `${formatChatConsent(claim)}, ${formatChatConsent(claim)}`,
  ])
    expect(parseChatConsent(raw), String(raw)).toBeNull();
});

it("the answer tool takes no message text and no stated authority", () => {
  const body = { eventId: randomUUID(), agentId: randomUUID(), outcome: "approved" };
  expect(AgentChannelApprovalAnswer.safeParse(body).success).toBe(true);
  expect(AgentChannelApprovalAnswer.safeParse({ ...body, userId: randomUUID() }).success).toBe(false);
  expect(AgentChannelApprovalAnswer.safeParse({ ...body, outcome: "always" }).success).toBe(false);
});
