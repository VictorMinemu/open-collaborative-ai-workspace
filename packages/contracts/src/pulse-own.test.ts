import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PulseChange } from "./agent-settings";
import { ASK_NOTICE_REMINDER_TOOL_NAMES, BUILTIN_TOOLS, isDangerousToolName } from "./bot-capabilities";
import {
  AgentChannelPulse,
  AgentChannelPulseResponse,
  PULSE_OWN_SENTENCES,
  PULSE_OWN_TOOL_DESCRIPTION,
  PulseLess,
  PulseOwnRefusal,
} from "./pulse-own";
import { isApprovableTool } from "./tool-approvals";

const ids = { eventId: randomUUID(), agentId: randomUUID() };

describe("less of Pulse", () => {
  it("says at least one thing, and never one that could give more", () => {
    expect(PulseLess.safeParse({}).success).toBe(false);
    expect(PulseLess.safeParse({ stop: false }).success).toBe(false);
    for (const key of ["enabled", "timeZone", "wakesPerDay", "agentId", "intervalMinutes"])
      expect(PulseLess.safeParse({ stop: true, [key]: 1 }).success, key).toBe(false);
    for (const less of [
      { stop: true },
      { pauseUntil: "2027-01-05" },
      { messagesPerDay: 1 },
      { days: [1, 3] },
      { start: "10:00" },
      { close: [randomUUID()] },
    ])
      expect(PulseLess.safeParse(less).success, JSON.stringify(less)).toBe(true);
  });

  it("travels alone, and a read asks for nothing", () => {
    expect(AgentChannelPulse.safeParse({ ...ids, action: "read" }).success).toBe(true);
    expect(AgentChannelPulse.safeParse({ ...ids, action: "read", less: { stop: true } }).success).toBe(false);
    expect(AgentChannelPulse.safeParse({ ...ids, action: "less" }).success).toBe(false);
    expect(
      AgentChannelPulse.safeParse({ ...ids, action: "less", less: { stop: true }, userId: ids.agentId })
        .success,
    ).toBe(false);
  });

  it("every refusal has its sentence", () => {
    for (const code of PulseOwnRefusal.options)
      expect(
        AgentChannelPulseResponse.safeParse({ ok: false, code, sentence: PULSE_OWN_SENTENCES[code] }).success,
        code,
      ).toBe(true);
  });
});

it("is a platform tool nobody approves, and does not take the slots of the reminder tools", () => {
  expect(BUILTIN_TOOLS.pulse).toBe("ocw_pulse");
  expect(isApprovableTool("ocw_pulse")).toBe(false);
  expect(isDangerousToolName("ocw_pulse")).toBe(false);
  expect(isDangerousToolName("ocw_pulse", "sandbox")).toBe(false);
  expect(ASK_NOTICE_REMINDER_TOOL_NAMES).not.toContain("ocw_pulse");
  expect(PULSE_OWN_TOOL_DESCRIPTION.length).toBeLessThanOrEqual(600);
});

it("more is a change of settings, which takes messages a day for the Pulse that writes", () => {
  expect(PulseChange.safeParse({ messagesPerDay: 8 }).success).toBe(true);
  expect(PulseChange.safeParse({ messagesPerDay: 11 }).success).toBe(false);
  expect(PulseChange.safeParse({ dailyMicros: 1 }).success).toBe(false);
});
