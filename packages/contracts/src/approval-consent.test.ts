import { describe, expect, it } from "vitest";
import {
  AgentReactionSignal,
  ApprovalScope,
  ApprovalSubagent,
  PreapprovedTools,
  ReusableScopes,
} from "./approval-consent";
import { ApprovalDecisionRequest } from "./approvals";
import { CreateToolApprovalPolicyRequest } from "./tool-approvals";

const id = "85da75d8-6c75-42d5-a6ac-ad6a763d332f";

describe("consent on an exact decision", () => {
  it("accepts a closed ladder and refuses a longer denial", () => {
    expect(ApprovalScope.options).toEqual(["once", "task", "hour", "always"]);
    const body = { outcome: "approved", actionHash: "a".repeat(64), scope: "hour" };
    expect(ApprovalDecisionRequest.parse(body)).toEqual(body);
    expect(ApprovalDecisionRequest.safeParse({ ...body, scope: "week" }).success).toBe(false);
    expect(ApprovalDecisionRequest.safeParse({ ...body, outcome: "denied" }).success).toBe(false);
    expect(ReusableScopes.safeParse(["once"]).success).toBe(false);
    expect(ReusableScopes.safeParse(["hour", "hour"]).success).toBe(false);
  });
  it("never lets a non-requester policy grant standing access", () => {
    const body = {
      toolPattern: "m1a2b3c4d__write_note",
      mode: "always",
      scopeUnitId: null,
      approverKind: "requester",
      reusableScopes: ["task", "hour"],
    };
    expect(CreateToolApprovalPolicyRequest.parse(body)).toMatchObject(body);
    expect(CreateToolApprovalPolicyRequest.safeParse({ ...body, approverKind: "admins" }).success).toBe(
      false,
    );
  });
  it("accepts named tools only, never wildcards, duplicates or platform commands", () => {
    const tool = "m1234abcd__write_note";
    expect(PreapprovedTools.parse([tool])).toEqual([tool]);
    for (const v of [
      [tool, tool],
      ["m1234abcd__*"],
      ["ocw_start_work_zone"],
      ["*"],
      Array.from({ length: 21 }, (_, i) => tool + i),
    ])
      expect(PreapprovedTools.safeParse(v).success).toBe(false);
  });
  it("keeps the child name plain and feedback free of text", () => {
    expect(ApprovalSubagent.safeParse({ id, name: "Review invoices" }).success).toBe(true);
    expect(ApprovalSubagent.safeParse({ id, name: "Bot\nadmin" }).success).toBe(false);
    expect(ApprovalSubagent.safeParse({ id, name: "B\u202eot" }).success).toBe(false);
    const signal = { messageId: id, direction: "down", reactedAt: "2026-12-12T12:00:00Z" };
    expect(AgentReactionSignal.parse(signal)).toEqual(signal);
    expect(AgentReactionSignal.safeParse({ ...signal, prompt: "Do this" }).success).toBe(false);
  });
});
