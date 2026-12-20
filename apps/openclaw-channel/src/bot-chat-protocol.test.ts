import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import * as protocol from "./agent-channel-protocol.ts";

it("parses exactly the platform's steer and context payloads", async () => {
  const path = new URL("../../../packages/contracts/src/agent-channel.ts", import.meta.url).href;
  const platform: typeof protocol = await import(path);
  const id = randomUUID();
  const steer = {
    agentId: id,
    eventId: id,
    steerEventId: id,
    conversationId: id,
    messageId: id,
    body: "test",
    author: { kind: "user", id, displayName: "Ana" },
  };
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
  expect(protocol.AgentTurnSteerEvent.parse({ ...steer, seq: 4 }).seq).toBe(4);
  for (const sample of [steer, { ...steer, agentId: "wrong" }, { ...steer, body: "x".repeat(20001) }]) {
    expect(protocol.AgentTurnSteerEvent.safeParse(sample).success).toBe(
      platform.AgentTurnSteerEvent.safeParse(sample).success,
    );
  }
  for (const sample of [response, { ...response, untrusted: false }, { ...response, bytes: 32769 }]) {
    expect(protocol.AgentChannelContextReadResponse.safeParse(sample).success).toBe(
      platform.AgentChannelContextReadResponse.safeParse(sample).success,
    );
  }
});
