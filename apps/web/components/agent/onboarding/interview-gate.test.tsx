import type { OnboardingState } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import type { AgentRoute } from "../model";
import { type InterviewGateRead, interviewGate } from "./interview-gate";

/**
 * Phase 35 (D-17, D-18; UI-SPEC revision block, "The interview gate"): while an agent's interview runs, every Agent
 * section route of that agent lands on the stage, except the stage itself and the interview conversation. A pending read
 * waits, a failed read opens, and a done, skipped or row-less agent is never gated.
 */

const BOT = "01a11635-d6e7-7c87-9f17-0000000000b1";
const DM = "01a11635-d6e7-7c87-9f17-0000000000c1";
const OTHER = "01a11635-d6e7-7c87-9f17-0000000000c2";

const read = (state: OnboardingState | null, over: Partial<InterviewGateRead> = {}): InterviewGateRead => ({
  pending: false,
  failed: false,
  state,
  ...over,
});
const running = read({ status: "running", conversationId: DM, offered: false });

const agentScoped: AgentRoute[] = [
  { kind: "home" },
  { kind: "agent", botId: BOT },
  { kind: "new", botId: BOT },
  { kind: "scheduled", botId: BOT },
  { kind: "whatsapp", botId: BOT },
  { kind: "files", botId: BOT, root: null, ref: [] },
  { kind: "files", botId: BOT, root: "memory", ref: [] },
  { kind: "import", botId: BOT },
  { kind: "follow-ups", botId: BOT, id: null },
  { kind: "missions", botId: BOT, id: null },
  { kind: "chat", botId: BOT, chatId: OTHER },
  { kind: "chatById", chatId: OTHER },
];

describe("interviewGate", () => {
  it("sends every agent-scoped route to the stage while the interview runs", () => {
    for (const route of agentScoped) expect(interviewGate(route, running), route.kind).toBe("stage");
  });

  it("keeps the stage and the interview conversation open", () => {
    expect(interviewGate({ kind: "welcome", botId: BOT }, running)).toBe("open");
    expect(interviewGate({ kind: "chat", botId: BOT, chatId: DM }, running)).toBe("open");
    expect(interviewGate({ kind: "chatById", chatId: DM }, running)).toBe("open");
  });

  it("is pending while the read is pending, for every gated route", () => {
    const pending = read(null, { pending: true });
    for (const route of agentScoped) expect(interviewGate(route, pending), route.kind).toBe("pending");
    // The stage decides on its own read; it never waits on the gate.
    expect(interviewGate({ kind: "welcome", botId: BOT }, pending)).toBe("open");
  });

  it("never gates on a failed read", () => {
    const failed = read(null, { failed: true });
    for (const route of agentScoped) expect(interviewGate(route, failed), route.kind).toBe("open");
  });

  it("never gates a done, skipped or row-less agent (D-18: the one-time offer stays)", () => {
    const ended: InterviewGateRead[] = [
      read({ status: "done", conversationId: DM, offered: false }),
      read({ status: "skipped", conversationId: DM, offered: false }),
      read({ status: null, conversationId: null, offered: true }),
      read({ status: null, conversationId: null, offered: false }),
      // 404: a team bot or someone else's agent (onboardingQuery reads it as null).
      read(null),
    ];
    for (const r of ended)
      for (const route of agentScoped) expect(interviewGate(route, r), `${r.state?.status}`).toBe("open");
  });

  it("follows the conversation the row names when /perfil restarts the interview elsewhere", () => {
    const moved = read({ status: "running", conversationId: OTHER, offered: false });
    expect(interviewGate({ kind: "chat", botId: BOT, chatId: OTHER }, moved)).toBe("open");
    expect(interviewGate({ kind: "chat", botId: BOT, chatId: DM }, moved)).toBe("stage");
  });

  it("gates every chat when a running row names no conversation", () => {
    const none = read({ status: "running", conversationId: null, offered: false });
    expect(interviewGate({ kind: "chat", botId: BOT, chatId: DM }, none)).toBe("stage");
  });

  it("never decides viewer-wide pages, quick chat or unknown routes (the caller does not consult it for them)", () => {
    const viewerWide: AgentRoute[] = [
      { kind: "approvals" },
      { kind: "notices" },
      { kind: "public-replies" },
      { kind: "meetings", occurrenceId: null },
      { kind: "usage" },
      { kind: "quick" },
      { kind: "unknown" },
    ];
    for (const route of viewerWide) {
      expect(interviewGate(route, running), route.kind).toBe("open");
      expect(interviewGate(route, read(null, { pending: true })), route.kind).toBe("open");
    }
  });
});
