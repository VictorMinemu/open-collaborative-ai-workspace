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

it("OCW-010: the mirror refuses every plan text the API refuses (credentials included), so nothing reaches a 400", async () => {
  const contracts = (await import(
    new URL("../../../packages/contracts/src/background-tasks.ts", import.meta.url).href
  )) as Pick<typeof mirror, "MissionPlan">;
  const { SECRET_RULES } = (await import(
    new URL("../../../packages/contracts/src/sensitive-data.ts", import.meta.url).href
  )) as { SECRET_RULES: readonly { source: string; flags: string }[] };
  expect(mirror.BACKGROUND_SECRET_PATTERNS.map((r) => [r.source, r.flags])).toEqual(
    SECRET_RULES.map((r) => [r.source, r.flags]),
  );
  const plan = (step: string) => ({
    objective: "Rotate the supplier credentials",
    criteria: ["Date", "Cost", "Audience"].map((label) => ({ id: randomUUID(), label })),
    steps: [step],
    assumptions: [],
  });
  for (const step of [
    "Collect the facts",
    "Use Bearer abcdefghijklmnop for the call",
    "Set SUPPLIER_API_KEY=abcdef123456 in the vault",
    `Try ${["sk", "ant", "api03", "Lm4Qx7Rt2Vb9Nc5Kd8Fg1"].join("-")}`,
    "Read https://example.com",
    "Tab\there",
  ]) {
    expect(mirror.MissionPlan.safeParse(plan(step)).success, step).toBe(
      contracts.MissionPlan.safeParse(plan(step)).success,
    );
  }
});
