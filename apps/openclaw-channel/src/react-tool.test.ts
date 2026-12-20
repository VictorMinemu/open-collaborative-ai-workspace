import { describe, expect, it, vi } from "vitest";
import { AgentChannelReact, AgentChannelReactResponse } from "./agent-channel-protocol.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { createReactTool } from "./react-tool.js";
import { createToolGuard } from "./tool-guard.js";

const agentId = "0199a6f0-0000-7000-8000-00000000a024";
const eventId = "0199a6f0-0000-7000-8000-00000000e024";
const conversationId = "0199a6f0-0000-7000-8000-00000000c024";
const sessionKey = `agent:${openClawAgentIdFor(agentId)}:ocw:direct:${conversationId}`;
describe("turn-scoped reaction", () => {
  it("sends only one bounded emoji under the active turn's IDs", async () => {
    const react = vi.fn().mockResolvedValue({ ok: true });
    const guard = createToolGuard({ client: () => null });
    const tool = createReactTool(
      { guard, client: () => ({ react }) },
      { sessionKey, agentId: openClawAgentIdFor(agentId) },
    );
    const execute = (p: unknown) => tool.execute("id", p);
    expect((await execute({ emoji: "👍" })).details).toMatchObject({ ok: false });
    guard.beginTurn(sessionKey, {
      agentId,
      eventId,
      conversationId,
      turn: {
        tools: ["ocw_react"],
        toolFlags: { ocw_react: { untrustedOutput: false, sideEffecting: true } },
        memory: [],
        now: null,
        maxToolCalls: 8,
        maxWebCalls: 5,
      },
    });
    for (const p of [
      { emoji: "text" },
      { messageId: eventId, emoji: "👍" },
      { emoji: "💳" },
      { emoji: "👍👍" },
    ])
      expect((await execute(p)).details).toMatchObject({ ok: false });
    expect(react).not.toHaveBeenCalled();
    expect((await execute({ emoji: "👍" })).details).toEqual({ ok: true });
    expect(react).toHaveBeenCalledWith({ agentId, eventId, emoji: "👍" }, undefined);
    react.mockResolvedValue({ ok: false, code: "tainted" });
    expect((await execute({ emoji: "👀" })).details).toEqual({ ok: false, code: "tainted" });
  });
  it("rejects extra IDs and refuses arbitrary text from the API", () => {
    expect(AgentChannelReact.safeParse({ agentId, eventId, emoji: "👀", userId: agentId }).success).toBe(
      false,
    );
    expect(AgentChannelReactResponse.safeParse({ ok: false, code: "paste secret" }).success).toBe(false);
  });
});
