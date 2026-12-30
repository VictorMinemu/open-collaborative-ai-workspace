import { describe, expect, it } from "vitest";
import { BUILTIN_TOOLS, TurnContext } from "./bot-capabilities";
import { TurnOriginKind } from "./chat";
import {
  AgentChannelPulseReport,
  PULSE_REPORT_LIMITS,
  PULSE_REPORT_TOOL_DESCRIPTION,
  PulseFirstRead,
  PulseReport,
  PulseSecondLook,
  TurnPulse,
} from "./pulse-wake";
import { isApprovableTool } from "./tool-approvals";

const id = "0190a5f0-0000-7000-8000-000000000001";
const about = [{ key: "approval:1" }];

describe("ocw_pulse_report", () => {
  it("a wake with nothing to say is a whole report", () => {
    expect(PulseReport.parse({})).toEqual({
      message: null,
      draft: null,
      gaps: [],
      about: [],
      matters: [],
      unwanted: false,
    });
  });

  it("a message says what it is about, and a draft never travels alone", () => {
    expect(PulseReport.safeParse({ message: "The invoice is still open." }).success).toBe(false);
    expect(PulseReport.safeParse({ message: "The invoice is still open.", about }).success).toBe(true);
    expect(PulseReport.safeParse({ draft: "Hello Ana", about }).success).toBe(false);
    expect(PulseReport.safeParse({ message: "I wrote it for you.", draft: "Hello Ana", about }).success).toBe(
      true,
    );
  });

  it("says what a draft still needs from the person, and only of a draft", () => {
    const spoken = { message: "I wrote it for you.", about };
    const gaps = ["[which day]"];
    expect(PulseReport.parse({ ...spoken, draft: "See you on [which day]", gaps }).gaps).toEqual(gaps);
    expect(PulseReport.safeParse({ ...spoken, gaps }).success).toBe(false);
  });

  it("names nobody and no place to write to", () => {
    const report = { eventId: id, agentId: id };
    expect(AgentChannelPulseReport.safeParse(report).success).toBe(true);
    for (const extra of ["conversationId", "userId", "pulseId", "links"])
      expect(AgentChannelPulseReport.safeParse({ ...report, [extra]: id }).success, extra).toBe(false);
  });

  it("a matter is new with its words, or an old one by its id", () => {
    const matters = (m: unknown) => PulseReport.safeParse({ matters: [m] }).success;
    expect(matters({ what: "Answer the supplier", lookAgainAt: "2027-02-12T09:00:00Z" })).toBe(true);
    expect(matters({ id, done: true })).toBe(true);
    expect(matters({ id, lookAgainAt: null })).toBe(true);
    expect(matters({ done: true })).toBe(false);
    expect(matters({ why: "No words" })).toBe(false);
  });

  it("keeps its limits", () => {
    const long = "x".repeat(PULSE_REPORT_LIMITS.messageMax + 1);
    expect(PulseReport.safeParse({ message: long, about }).success).toBe(false);
    const matters = Array.from({ length: PULSE_REPORT_LIMITS.mattersMax + 1 }, () => ({ what: "x" }));
    expect(PulseReport.safeParse({ matters }).success).toBe(false);
  });

  it("is a platform tool nobody approves", () => {
    expect(BUILTIN_TOOLS.pulseReport).toBe("ocw_pulse_report");
    expect(isApprovableTool(BUILTIN_TOOLS.pulseReport)).toBe(false);
    expect(PULSE_REPORT_TOOL_DESCRIPTION.length).toBeLessThanOrEqual(400);
  });
});

describe("the two small questions", () => {
  it("have closed answers and nothing else", () => {
    expect(PulseFirstRead.safeParse({ verdict: "now" }).success).toBe(true);
    expect(PulseSecondLook.safeParse({ verdict: "wait" }).success).toBe(true);
    expect(PulseFirstRead.safeParse({ verdict: "send" }).success).toBe(false);
    expect(PulseSecondLook.safeParse({ verdict: "send", why: "because" }).success).toBe(false);
  });
});

describe("the wake's turn", () => {
  const pulse = {
    wakeId: id,
    cause: "planned",
    localTime: "2027-02-11T09:00 Thursday",
    timeZone: "Europe/Madrid",
    messagesLeft: 5,
    facts: { items: [], said: [], matters: [], messages: [], unread: ["approvals"], closed: ["The offer"] },
  };

  it("carries the facts, and what could not be read", () => {
    expect(TurnPulse.parse(pulse).facts.unread).toEqual(["approvals"]);
    expect(TurnContext.shape.pulse.safeParse(pulse).success).toBe(true);
    expect(TurnContext.shape.pulse.safeParse(undefined).success).toBe(true);
  });

  it("has an origin of its own", () => {
    expect(TurnOriginKind.safeParse("pulse").success).toBe(true);
  });
});
