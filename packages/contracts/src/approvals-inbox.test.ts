import { describe, expect, it } from "vitest";
import { INBOX_LIMIT, InboxAgent, InboxItem, InboxList, InboxPointer, InboxWhere } from "./approvals-inbox";

const ID = "6f1c3b8e-2d4a-4b7c-9e1f-0a2b3c4d5e6f";
const ID2 = "0190f8a4-1b2c-7d3e-8f40-5a6b7c8d9e0f";
const now = "2026-12-10T09:00:00.000Z";

it("exposes only the pending connection count and dates with an optional in-app pointer", () => {
  const request = { id: ID, waitingCount: 1, openedAt: now, expiresAt: now };
  const item = { type: "connection_request", request, pointer: null };
  expect(InboxItem.parse(item)).toEqual(item);
  for (const extra of [{ service: "Gmail" }, { name: "Lee" }, { key: "bad" }, { waitingCount: 0 }]) {
    expect(InboxItem.safeParse({ ...item, request: { ...request, ...extra } }).success).toBe(false);
  }
  expect(
    InboxItem.safeParse({
      ...item,
      pointer: {
        conversationId: ID,
        cardMessageId: ID2,
        where: { kind: "dm", name: null },
        route: "//outside",
      },
    }).success,
  ).toBe(false);
});
const approval = {
  id: ID,
  kind: "tool.call",
  mode: "grant",
  status: "pending",
  actionHash: "a".repeat(64),
  requestedBy: { agentId: ID2, userId: ID, displayName: "Nova" },
  createdAt: now,
  expiresAt: now,
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  resultCode: null,
  viewerCan: ["decide"],
};

const question = {
  id: ID2,
  agentId: ID2,
  askedUserId: ID,
  question: "Which supplier first?",
  options: ["Acme", "Globex"],
  allowOther: false,
  state: "pending",
  answer: null,
  answeredBy: null,
  answeredAt: null,
  expiresAt: now,
  canAnswer: true,
};

const pointer = {
  conversationId: ID,
  cardMessageId: ID2,
  route: `/agent/c/${ID}?message=${ID2}`,
  where: { kind: "agent_chat", name: "Supplier contract" },
};

const agent = { id: ID2, name: "Nova", color: "violet", personal: true };

const approvalItem = { type: "approval", approval, decision: "inline", pointer };
const questionItem = { type: "question", question, agent, pointer: null };

describe("approvals inbox (D-02, D-03, D-36)", () => {
  it("each variant parses alone", () => {
    expect(InboxItem.safeParse(approvalItem).success).toBe(true);
    expect(InboxItem.safeParse({ ...approvalItem, decision: "open", pointer: null }).success).toBe(true);
    expect(InboxItem.safeParse(questionItem).success).toBe(true);
    expect(InboxItem.safeParse({ ...questionItem, pointer }).success).toBe(true);
  });

  it("an item is an approval or a question, never both", () => {
    expect(InboxItem.safeParse({ ...approvalItem, question }).success).toBe(false);
    expect(InboxItem.safeParse({ ...questionItem, approval }).success).toBe(false);
    expect(InboxItem.safeParse({ ...approvalItem, type: "question" }).success).toBe(false);
    expect(InboxItem.safeParse({ ...approvalItem, decision: "bulk" }).success).toBe(false);
    expect(InboxItem.safeParse({ ...approvalItem, type: "notice" }).success).toBe(false);
  });

  it("items ≤ 100 and byConversation counts are non-negative ints", () => {
    expect(INBOX_LIMIT).toBe(100);
    const list = (items: unknown[], byConversation: Record<string, number> = { [ID]: 1 }) =>
      InboxList.safeParse({ items, total: items.length, byConversation });
    expect(list(Array.from({ length: 100 }, () => approvalItem)).success).toBe(true);
    expect(list(Array.from({ length: 101 }, () => approvalItem)).success).toBe(false);
    expect(list([questionItem], { [ID]: -1 }).success).toBe(false);
    expect(list([questionItem], { [ID]: 1.5 }).success).toBe(false);
    expect(list([questionItem], { "not-an-id": 1 }).success).toBe(false);
    expect(list([], {}).success).toBe(true);
    expect(InboxList.safeParse({ items: [], total: -1, byConversation: {} }).success).toBe(false);
  });

  it("a pointer is an in-app route and a where-raised kind with an optional name", () => {
    expect(InboxPointer.safeParse(pointer).success).toBe(true);
    for (const route of [
      "https://evil.example",
      "//evil.example/x",
      "/\\evil.example",
      "agent/c/x",
      `/${"a".repeat(300)}`,
    ]) {
      expect(InboxPointer.safeParse({ ...pointer, route }).success).toBe(false);
    }
    for (const kind of ["agent_chat", "channel", "thread", "dm", "group", "ai_chat"]) {
      expect(InboxWhere.safeParse({ kind, name: null }).success).toBe(true);
    }
    expect(InboxWhere.safeParse({ kind: "email", name: null }).success).toBe(false);
    expect(InboxPointer.safeParse({ ...pointer, title: "x" }).success).toBe(false);
  });

  it("an agent is its id, name, colour (or none) and whether it is personal", () => {
    expect(InboxAgent.safeParse(agent).success).toBe(true);
    expect(InboxAgent.safeParse({ ...agent, color: null, personal: false }).success).toBe(true);
    expect(InboxAgent.safeParse({ ...agent, color: "#ff0000" }).success).toBe(false);
    expect(InboxAgent.safeParse({ ...agent, name: "" }).success).toBe(false);
  });
});
