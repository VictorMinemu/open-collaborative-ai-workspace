import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BACKGROUND_SENTENCES,
  BACKGROUND_TOOLS,
  type PrivateEvent,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { privateSessionKey } from "./subagent-lane.js";
import { type FakeAgentChannelApi, startFakeAgentChannelApi } from "./testing/fake-agent-channel-api.js";
import { loadRegistry, type PluginEntry } from "./testing/openclaw-host.js";
import { testEvent } from "./testing-private-turn.js";
import { setToolGuardClient, toolGuard } from "./tool-guard.js";
import { withTurnScopedTools } from "./turn-scoped-tools.js";

vi.mock(
  "openclaw/plugin-sdk/channel-core",
  async () => (await import("./testing/openclaw-host.js")).channelCoreModule,
);
const { default: entry } = (await import("./index.js")) as unknown as { default: PluginEntry };
const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8")) as {
  id: string;
  contracts: { tools: string[] };
};
type Tool = {
  name: string;
  parameters: { type: string; additionalProperties: boolean; properties: object };
  execute: (
    id: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{ details: { ok: boolean; code?: string }; content: { text: string }[] }>;
};
type Ctx = { agentId: string; sessionKey?: string; nativeChannelId?: string; runId?: string };
const get = (name: string, ctx: Ctx) => {
  const spec = loadRegistry(entry, manifest, { mode: "full" }).tools.find((x) => x.names.includes(name));
  if (!spec) throw new Error(`Missing ${name}`);
  return (spec.factory as (c: Ctx) => Tool | null)(ctx);
};
let api: FakeAgentChannelApi;
const sessions = new Set<string>();
beforeEach(async () => {
  api = await startFakeAgentChannelApi({ agents: [], providers: [] });
  setToolGuardClient(createAgentChannelClient({ apiUrl: api.url, token: () => api.token, maxAttempts: 1 }));
});
afterEach(async () => {
  for (const key of sessions) toolGuard.endTurn(key);
  sessions.clear();
  setToolGuardClient(null);
  await api.close();
});
const conversationId = randomUUID(),
  agentId = randomUUID();
const parent = `agent:${openClawAgentIdFor(agentId)}:ocw:channel:${conversationId}`;
const reference = { kind: "message", id: randomUUID(), version: "1" };
const plan = {
  objective: "Review the launch",
  criteria: ["Date", "Cost", "Audience"].map((label) => ({ id: randomUUID(), label })),
  steps: ["Collect facts"],
  assumptions: [],
};
const helperId = randomUUID();
function begin(tools: string[], privateEvent?: PrivateEvent) {
  const eventId = privateEvent?.eventId ?? randomUUID();
  const ctx = {
    agentId: openClawAgentIdFor(agentId),
    sessionKey: privateEvent ? privateSessionKey(privateEvent) : parent,
    nativeChannelId: conversationId,
    runId: randomUUID(),
  };
  const turn: TurnContext = {
    tools,
    toolFlags: Object.fromEntries(
      tools.map((n) => [n, { sideEffecting: false, untrustedOutput: n === "ocw_subagent_list" }]),
    ),
    now: null,
    memory: [],
    maxToolCalls: 8,
    maxWebCalls: 5,
  };
  sessions.add(ctx.sessionKey);
  toolGuard.beginTurn(ctx.sessionKey, { eventId, agentId, conversationId, turn, privateEvent });
  return { ctx, eventId };
}
const calls = [
  ["ocw_mission_propose", "/missions/propose", { plan }],
  [
    "ocw_mission_progress",
    "/missions/progress",
    { expectedVersion: 1, criterionId: plan.criteria[0]!.id, step: 1, references: [reference] },
  ],
  [
    "ocw_subagent_launch",
    "/subagents/launch",
    { name: "Read", assignment: "Check the date", references: [reference] },
  ],
  ["ocw_subagent_send", "/subagents/send", { helperId, text: "Read again" }],
  ["ocw_subagent_stop", "/subagents/stop", { helperId }],
  ["ocw_subagent_list", "/subagents/list", {}],
  [
    "ocw_subagent_result",
    "/subagents/result",
    { status: "complete", claims: [{ text: "Confirmed", references: [reference] }] },
  ],
] as const;
it("registers each background tool once, with nullable factories and no permanent grant", () => {
  const registry = loadRegistry(entry, manifest, { mode: "full" });
  expect(withTurnScopedTools(["ocw_agent_card"])).toEqual(expect.arrayContaining([...BACKGROUND_TOOLS]));
  for (const name of BACKGROUND_TOOLS) {
    expect(manifest.contracts.tools.filter((x) => x === name)).toHaveLength(1);
    expect(registry.tools.filter((t) => t.names.includes(name))).toHaveLength(1);
    expect(get(name, { agentId: openClawAgentIdFor(agentId), sessionKey: parent })).toBeNull();
  }
});
it.each(calls)(
  "binds %s only to its delivered event, refusing forwarded identities",
  async (name, route, params) => {
    const child = route === "/subagents/result" ? { ...testEvent(), agentId } : undefined;
    const { ctx, eventId } = begin([name], child);
    const t = get(name, ctx);
    if (!t) throw new Error("The offered tool is missing");
    expect(t.parameters).toMatchObject({ type: "object", additionalProperties: false });
    for (const extra of [
      { agentId },
      { requestId: randomUUID() },
      { eventId },
      { organizationId: randomUUID() },
      { extra: true },
    ]) {
      expect((await t.execute(randomUUID(), { ...params, ...extra })).details).toMatchObject({
        ok: false,
        code: "invalid_request",
      });
    }
    if (child) {
      expect(get(name, { agentId: ctx.agentId, nativeChannelId: conversationId })).toBeNull();
      expect(
        (await t.execute(randomUUID(), { status: "complete", claims: [{ text: "Bad", references: [] }] }))
          .details.ok,
      ).toBe(false);
    }
    expect(api.backgroundCalls).toHaveLength(0);
    const id = randomUUID();
    expect(await toolGuard.beforeToolCall({ toolName: name, toolCallId: id, params }, ctx)).toBeUndefined();
    const result = await t.execute(id, params);
    expect(result.details).toMatchObject({ ok: true });
    expect(toolGuard.findTurn(ctx)?.task.delegated === true).toBe(name === "ocw_subagent_launch");
    const expected = {
      ...params,
      agentId,
      eventId,
      ...(!child && route !== "/subagents/list"
        ? { requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u) }
        : {}),
    };
    expect(api.backgroundCalls).toEqual([
      { route, body: expected, ...(child ? { laneId: child.laneId, connectionId: child.connectionId } : {}) },
    ]);
    expect(api.toolCalls).toHaveLength(0);
    if (child) expect(toolGuard.activeTurn(ctx.sessionKey)?.privateReported).toBe(true);
    toolGuard.endTurn(ctx.sessionKey);
    expect((await t.execute(id, params)).details.ok).toBe(false);
    expect(api.backgroundCalls).toHaveLength(1);
  },
);
it("does not give a legacy public turn a result tool and uses only the fixed denial", async () => {
  const { ctx } = begin(["ocw_subagent_result", "ocw_subagent_launch"]);
  expect(get("ocw_subagent_result", ctx)).toBeNull();
  const t = get("ocw_subagent_launch", ctx);
  api.backgroundAnswers.set("/subagents/launch", { ok: false, code: "unsupported" });
  const r = await t?.execute("one", calls[2][2]);
  expect(r?.content[0]?.text).toBe(BACKGROUND_SENTENCES.unsupported);
  expect(toolGuard.findTurn(ctx)?.task.delegated).not.toBe(true);
  api.backgroundAnswers.set("/subagents/launch", { ok: false, code: "unknown", reason: "secret canary" });
  expect(JSON.stringify(await t?.execute("two", calls[2][2]))).not.toContain("secret canary");
  expect(api.backgroundCalls[0]?.body.requestId).not.toBe(api.backgroundCalls[1]?.body.requestId);
});
