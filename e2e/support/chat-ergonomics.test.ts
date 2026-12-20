import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AgentChannelEventTypes } from "../../packages/contracts/src/agent-channel";
import { FakeCellPlugin } from "./fake-cell-plugin";

it("the phase fake can hold a steer for a screenshot, only in a turn it is holding", async () => {
  const agentId = randomUUID(),
    conversationId = randomUUID(),
    eventId = randomUUID();
  const plugin = new FakeCellPlugin({
    token: "test",
    apiUrl: "http://127.0.0.1:1",
    autoReply: true,
    holdAgents: new Set([agentId]),
    steerCaps: true,
    steerOutcome: "hold",
  });
  const data = {
    seq: 2,
    eventId,
    agentId,
    conversationId,
    messageId: randomUUID(),
    steerEventId: randomUUID(),
    body: "Update",
    author: { kind: "user", id: randomUUID(), displayName: "Sam" },
  };
  await plugin.onEvent(AgentChannelEventTypes.turnSteer, data);
  expect(plugin.steers).toHaveLength(0);
  await plugin.onEvent(AgentChannelEventTypes.mention, {
    seq: 1,
    eventId,
    agent: { id: agentId },
    conversation: { id: conversationId },
  });
  await plugin.onEvent(AgentChannelEventTypes.turnSteer, { ...data, conversationId: randomUUID() });
  await plugin.onEvent(AgentChannelEventTypes.turnSteer, data);
  await plugin.onEvent(AgentChannelEventTypes.turnSteer, data);
  expect(plugin.steers).toEqual([data]);
});

it("a quiet card decision closes its turn without invoking a grant, unless held explicitly", async () => {
  const agent = { id: randomUUID() };
  const decision = {
    seq: 1,
    eventId: randomUUID(),
    agent,
    conversation: { id: randomUUID() },
    cardAction: { kind: "skill_draft", outcome: "approved" },
  };
  for (const held of [false, true]) {
    const plugin = new FakeCellPlugin({
      token: "test",
      apiUrl: "http://127.0.0.1:1",
      autoReply: true,
      autoDone: true,
      holdAgents: new Set(held ? [agent.id] : []),
    });
    const done = vi.spyOn(plugin, "turnDone").mockResolvedValue(undefined);
    await plugin.onEvent(AgentChannelEventTypes.cardAction, decision);
    expect(plugin.grantReruns).toHaveLength(0);
    expect(done).toHaveBeenCalledTimes(held ? 0 : 1);
    if (!held) expect(done).toHaveBeenCalledWith(decision, "failed");
  }
});
