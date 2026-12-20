import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { InboxItem } from "../../../packages/contracts/src/approvals-inbox";
import { approvalLine, displayText, instant, quorumLines, readerLabel } from "./presentation";

it("does not derive inaccessible origin names, context, chips, or a conversation marker from a headline", () => {
  const row = InboxItem.parse({
    type: "approval",
    decision: "open",
    pointer: null,
    approval: {
      id: randomUUID(),
      kind: "memory.write",
      mode: "server_apply",
      status: "pending",
      actionHash: "0".repeat(64),
      requestedBy: { agentId: null, userId: null, displayName: "A member" },
      createdAt: "2026-10-11T02:05:00Z",
      expiresAt: "2026-12-31T21:45:00-05:00",
      decidedAt: null,
      decidedBy: null,
      decisionNote: null,
      resultCode: null,
      viewerCan: ["decide"],
      headline: {
        title: "Review changes",
        requester: "A member",
        origin: { kind: "channel", name: "Private channel" },
        context: "Private context",
        tags: [],
        chips: [{ kind: "device", label: "Private machine" }],
      },
    },
  });
  expect(approvalLine(row)).toEqual({
    title: "Review changes",
    kind: "memory.write",
    actor: "A member",
    origin: null,
    expires: "1 Jan 2027, 02:45 UTC",
    agent: null,
  });
  expect(instant("2026-10-11T02:05:00Z")).toBe("11 Oct 2026, 02:05 UTC");
  expect(instant("invalid")).toBe("Time unavailable");
});
it("isolates untrusted controls visibly, keeps plain text inert and uses current audience facts", () => {
  expect(displayText("one\\ntwo")).toBe("one\\ntwo");
  expect(displayText("A\u202e\u200b\u0000B")).toBe("A⟨U+202E⟩⟨U+200B⟩⟨U+0000⟩B");
  expect(displayText("https://example.test/?user=1")).toBe("https://example.test/?user=1");
  expect(readerLabel(1, "detail")).toBe("1 person can read this review.");
  expect(readerLabel(2, "conversation")).toBe("2 people can read the conversation.");
});
it("keeps the exact USD cents, distinct group counts and personal confirmation separate from a vote", () => {
  const lines = quorumLines({
    required: 4,
    completed: 2,
    groups: [
      { required: 1, completed: 0 },
      { required: 3, completed: 2 },
    ],
    ownDecision: null,
    canDecide: true,
    state: "pending",
    amount: { currency: "USD", amountMinor: Number.MAX_SAFE_INTEGER },
    requesterConfirmation: { confirmed: false, canConfirm: true },
  });
  expect(lines).toContain("USD 90071992547409.91");
  expect(lines).toContain("Group 1 · 0 of 1");
  expect(lines).toContain("Group 2 · 2 of 3");
  expect(lines).toContain("Confirm use of your signed-in session. This is separate from reviewer votes.");
  expect(lines).toContain("One rejection ends the request.");
});
