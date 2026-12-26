import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ACTION_APPROVAL_KINDS } from "./approvals";
import { isDangerousToolName } from "./bot-capabilities";
import { AgentChannelWorkZoneControl, AgentChannelWorkZoneControlResponse } from "./work-zone-control";

const base = { eventId: randomUUID(), agentId: randomUUID(), workSessionId: randomUUID() };
const parse = (body: object) => AgentChannelWorkZoneControl.safeParse({ ...base, ...body });

describe("a personal agent's control of Work Zone sessions (ADR-0129)", () => {
  it("queues a prompt unless told otherwise, and never takes a person or a new permission", () => {
    expect(parse({ action: "prompt", text: "Go" }).data).toMatchObject({ delivery: "queue" });
    expect(parse({ action: "prompt", text: " " }).success).toBe(false);
    expect(parse({ action: "archive", userId: randomUUID() }).success).toBe(false);
    expect(parse({ action: "approve" }).success).toBe(false);
  });

  it("needs the version of a queued prompt and at least one setting", () => {
    expect(parse({ action: "cancel_prompt", promptId: randomUUID() }).success).toBe(false);
    expect(parse({ action: "cancel_prompt", promptId: randomUUID(), expectedVersion: 1 }).success).toBe(true);
    expect(parse({ action: "settings" }).success).toBe(false);
    expect(parse({ action: "settings", model: null }).success).toBe(true);
  });

  it("reports only a stop as sent; every other change is a proposal", () => {
    const answer = (action: string, status: string) =>
      AgentChannelWorkZoneControlResponse.safeParse({ ok: true, action, status }).success;
    expect(answer("interrupt", "requested")).toBe(true);
    expect(answer("archive", "requested")).toBe(false);
    expect(answer("archive", "proposed")).toBe(false);
  });

  it("is in the actions inbox, and its tools pass the protected-name rule", () => {
    expect(ACTION_APPROVAL_KINDS).toContain("work_zone.change");
    for (const name of ["ocw_work_zone_read", "ocw_work_zone_control"])
      expect(isDangerousToolName(name)).toBe(false);
  });
});
