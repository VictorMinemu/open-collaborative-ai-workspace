import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { mapPrivateMention, parseTarget } from "./mention-mapper.js";
import { testAdmission, testAgent, testEvent } from "./testing-private-turn.js";

it("maps a closed private prompt, checks bot, model, tool and source boundaries and exposes no public destination", () => {
  const e = testEvent(),
    a = testAgent(e),
    input = testAdmission(e);
  const m = mapPrivateMention(e, a, input);
  expect(m.body).toContain(input.assignment);
  expect(m.body).toContain(input.mailbox[0]);
  expect(m.turn.memory).toEqual([]);
  expect(m.personaPrompt).toContain("OCW (Open Collaborative AI Workspace)");
  expect(m.personaPrompt).not.toMatch(/ocw_memory_|ocw_profile_propose|Before asking/u);
  expect(m.chatWindow).toEqual([]);
  expect(m.inboundHistory).toEqual([]);
  expect(parseTarget(m.target)).toBeNull();
  expect(m.startsTainted).toBe(true);
  expect(JSON.stringify(m)).not.toContain(a.instructions);
  for (const changed of [
    { agentId: randomUUID() },
    { laneId: randomUUID() },
    { model: { provider: "mock", modelId: "more-expensive" } },
    { turn: { ...input.turn, tools: ["ocw_subagent_launch"] } },
    { turn: { ...input.turn, tools: ["ocw_browser_open"] } },
    { turn: { ...input.turn, memoryFiles: [{ path: "PROFILE.md", contents: "not allowed" }] } },
  ]) {
    expect(() => mapPrivateMention(e, a, { ...input, ...changed } as typeof input)).toThrow();
  }
});

it("OCW-009 (ADR-0112): a helper inherits the parent's 40 ordinary calls, and no more", () => {
  const e = testEvent(),
    a = testAgent(e),
    input = testAdmission(e);
  const at = (maxToolCalls: number) => ({ ...input, turn: { ...input.turn, maxToolCalls } });
  expect(mapPrivateMention(e, a, at(40)).turn.maxToolCalls).toBe(40);
  expect(() => mapPrivateMention(e, a, at(41))).toThrow();
});
