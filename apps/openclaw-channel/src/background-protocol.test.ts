import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import * as mirror from "./agent-channel-protocol.js";

const ids = {
  agentId: randomUUID(),
  eventId: randomUUID(),
  seq: 2,
  organizationId: randomUUID(),
  cellId: randomUUID(),
  laneId: randomUUID(),
  connectionId: randomUUID(),
};
it("delivers private calls only under their own discriminators and without an actor, assignment or public message", async () => {
  const contracts = (await import(
    new URL("../../../packages/contracts/src/agent-channel.ts", import.meta.url).href
  )) as Pick<typeof mirror, "AgentHelperEvent" | "AgentBackgroundEvent">;
  for (const [schema, type] of [
    ["AgentHelperEvent", "agent.helper.v1"],
    ["AgentBackgroundEvent", "agent.background.v1"],
  ] as const) {
    const event = { ...ids, type };
    for (const parser of [
      contracts[schema],
      schema === "AgentHelperEvent" ? mirror.AgentHelperEvent : mirror.AgentBackgroundEvent,
    ]) {
      expect(parser.parse(event)).toEqual(event);
      for (const patch of [
        { userId: randomUUID() },
        { laneId: "not-an-id" },
        { grant: {} },
        { type: "agent.task.v1" },
        { message: {} },
        { name: "spoof" },
        { thread: {} },
      ])
        expect(parser.safeParse({ ...event, ...patch }).success).toBe(false);
    }
    expect(mirror.AgentMentionEvent.safeParse(event).success).toBe(false);
  }
});
