import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  BACKGROUND_SENTENCES,
  BACKGROUND_TOOLS,
  type PrivateEvent,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError, createAgentChannelClient } from "./api-client.js";
import { BACKGROUND_TOOL_SENTENCES } from "./background-tools.js";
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

it("OCW-010: proposing the same plan again in a turn reuses its request id (one mission); another plan gets its own", async () => {
  const { ctx } = begin(["ocw_mission_propose"]);
  const t = get("ocw_mission_propose", ctx);
  if (!t) throw new Error("The offered tool is missing");
  expect((await t.execute("one", { plan })).details.ok).toBe(true);
  expect((await t.execute("two", { plan })).details.ok).toBe(true);
  const other = { ...plan, objective: "Review the launch budget" };
  expect((await t.execute("three", { plan: other })).details.ok).toBe(true);
  const ids = api.backgroundCalls.map((c) => c.body.requestId);
  expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

it("OCW-010: a failed call says what happened and whether trying again is safe, never 'This check was interrupted'", async () => {
  const { ctx } = begin(["ocw_mission_propose", "ocw_subagent_launch"]);
  const failures: Array<[unknown, string, string]> = [
    [new TypeError("fetch failed"), "unconfirmed", BACKGROUND_TOOL_SENTENCES.unconfirmed_retry_safe],
    [
      new DOMException("The operation timed out.", "TimeoutError"),
      "unconfirmed",
      BACKGROUND_TOOL_SENTENCES.unconfirmed_retry_safe,
    ],
    [
      new AgentChannelHttpError(500, "/missions/propose", "500"),
      "unconfirmed",
      BACKGROUND_TOOL_SENTENCES.unconfirmed_retry_safe,
    ],
    [new z.ZodError([]), "unconfirmed", BACKGROUND_TOOL_SENTENCES.unconfirmed_retry_safe],
    [
      new AgentChannelHttpError(400, "/missions/propose", "400", "bad_request"),
      "invalid_request",
      BACKGROUND_SENTENCES.invalid_request,
    ],
    [
      new AgentChannelHttpError(404, "/missions/propose", "404", "unknown_turn"),
      "not_in_turn",
      BACKGROUND_SENTENCES.not_in_turn,
    ],
    [
      new AgentChannelHttpError(409, "/missions/propose", "409", "conflict"),
      "conflict",
      BACKGROUND_SENTENCES.conflict,
    ],
  ];
  for (const [error, code, text] of failures) {
    setToolGuardClient({
      missionPropose: async () => {
        throw error;
      },
      subagentLaunch: async () => {
        throw error;
      },
    } as unknown as AgentChannelClient);
    const r = await get("ocw_mission_propose", ctx)?.execute(randomUUID(), { plan });
    expect(r?.details, String(error)).toEqual({ ok: false, code });
    expect(r?.content[0]?.text, String(error)).toBe(text);
    expect(r?.content[0]?.text).not.toBe(BACKGROUND_SENTENCES.interrupted);
  }
  // A tool whose repeat is not deduplicated says to check first.
  setToolGuardClient({
    subagentLaunch: async () => {
      throw new TypeError("fetch failed");
    },
  } as unknown as AgentChannelClient);
  const launch = await get("ocw_subagent_launch", ctx)?.execute(randomUUID(), calls[2][2]);
  expect(launch?.content[0]?.text).toBe(BACKGROUND_TOOL_SENTENCES.unconfirmed_check_first);
});
