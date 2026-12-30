import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as c from "./index";

const id = randomUUID();
const sub = { op: "sub", topic: `cell:${id}` };
const steer = {
  agentId: id,
  eventId: id,
  steerEventId: id,
  conversationId: id,
  messageId: id,
  body: "test",
  author: { kind: "user", id, displayName: "Ana" },
};
describe("private bot chat protocol", () => {
  it("allows legacy subscriptions and refuses unrecognized capabilities", () => {
    expect(c.AgentChannelClientFrame.parse(sub)).toEqual(sub);
    const v = { ...sub, caps: { steer: 1 } };
    expect(c.AgentChannelClientFrame.parse(v)).toEqual(v);
    for (const caps of [{ steer: 2 }, { extra: 1 }])
      expect(c.AgentChannelClientFrame.safeParse({ ...sub, caps }).success).toBe(false);
  });
  it("keeps steer and usage bounded", () => {
    expect(c.AgentChannelEventTypes.turnSteer).toBe("agent.turn_steer.v1");
    expect(c.AgentTurnSteerEvent.parse(steer)).toEqual(steer);
    expect(c.AgentTurnSteerEvent.parse({ ...steer, seq: 12 }).seq).toBe(12);
    expect(c.AgentTurnSteerEvent.safeParse({ ...steer, seq: -1 }).success).toBe(false);
    expect(c.AgentTurnSteerEvent.safeParse({ ...steer, body: "x".repeat(20001) }).success).toBe(false);
    expect(c.AgentChannelTurnSteerReport.safeParse({ outcome: "other" }).success).toBe(false);
    const usage = {
      provider: "mock",
      modelId: "mock-1",
      inputTokens: 5,
      outputTokens: 2,
      cachedInputTokens: 3,
      reasoningTokens: 0,
    };
    const done = { agentId: id, outcome: "replied" };
    expect(c.AgentChannelTurnDone.parse(done)).toEqual(done);
    expect(c.AgentChannelTurnDone.parse({ ...done, usage }).usage).toEqual(usage);
    for (const bad of [
      { provider: "https://provider.test" },
      { modelId: "a\nprivate message" },
      { modelId: "/private/host" },
      { modelId: "human text" },
    ])
      expect(c.AgentChannelTurnDone.safeParse({ ...done, usage: { ...usage, ...bad } }).success).toBe(false);
    for (const inputTokens of [-1, 0.5, 2_000_000_001, 1])
      expect(c.AgentChannelTurnDone.safeParse({ ...done, usage: { ...usage, inputTokens } }).success).toBe(
        false,
      );
  });
  it("decides the reserved read by attached ordinal, never a target id", () => {
    // Includes four private work tools. 72: ocw_approval_answer (ADR-0150), ocw_teammate (ADR-0151) and ocw_settings
    // (ADR-0161) take one each; 74 since Phase 34 (D-03): the two personal WhatsApp tools; 76 since
    // ADR-0173: the two mini app tools; 78 with ocw_computer (ADR-0185) and ocw_pulse (ADR-0198).
    expect(c.TURN_PLATFORM_RESERVE).toBe(78);
    expect(c.CONTEXT_READ_FLAGS).toEqual({ untrustedOutput: true, sideEffecting: false });
    expect(c.isApprovableTool(c.CONTEXT_READ_TOOL_NAME)).toBe(false);
    expect(c.offersContextRead({})).toBe(false);
    expect(c.offersContextRead({ aboutContext: [{}] })).toBe(true);
    const v = { agentId: id, eventId: id, ref: 1 };
    for (const bad of [{ ref: 4 }, { ref: 0 }, { before: -1 }, { conversationId: id }])
      expect(c.AgentChannelContextRead.safeParse({ ...v, ...bad }).success).toBe(false);
    const response = {
      ok: true,
      kind: "channel",
      label: "General",
      text: "hi",
      items: 1,
      bytes: 2,
      nextBefore: null,
      untrusted: true,
    };
    expect(c.AgentChannelContextReadResponse.parse(response)).toEqual(response);
    expect(c.AgentChannelContextReadResponse.safeParse({ ...response, untrusted: false }).success).toBe(
      false,
    );
  });
  it("keeps realtime ids only and checks optional messages and team models", () => {
    const refs = [{ kind: "channel", conversationId: id }];
    expect(c.PostMessageFields.shape.contextRefs.parse(refs)).toEqual(refs);
    expect(c.UpdateAgentRequest.shape.chatModels.safeParse(Array(21).fill("mock/mock-1")).success).toBe(
      false,
    );
    expect(c.BotChatQueueChangedEvent.safeParse({ conversationId: id, body: "text" }).success).toBe(false);
  });
});
