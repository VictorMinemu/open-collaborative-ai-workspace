import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { BACKGROUND_TOOLS, type PrivateEvent } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { mapPrivateMention, openClawAgentIdFor } from "./mention-mapper.js";
import { allowedAgentTools, desiredAgentEntry } from "./reconciler.js";
import { privateSessionKey } from "./subagent-lane.js";
import { startFakeAgentChannelApi } from "./testing/fake-agent-channel-api.js";
import { createTurnHookRunner, loadRegistry, type PluginEntry } from "./testing/openclaw-host.js";
import { testAdmission, testAgent, testEvent } from "./testing-private-turn.js";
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
const names = [
  "ocw_mission_propose",
  "ocw_mission_progress",
  "ocw_subagent_launch",
  "ocw_subagent_list",
  "ocw_subagent_send",
  "ocw_subagent_stop",
  "ocw_subagent_result",
];
const channel = "ocw_agent_card";
const scoped = withTurnScopedTools([channel]);

it("keeps the exact reviewed seven and previous search and reaction capabilities in the live catalog", () => {
  expect(BACKGROUND_TOOLS).toEqual(names);
  expect(new Set(scoped).size).toBe(scoped.length);
  expect(scoped.filter((t) => names.includes(t))).toEqual(names);
  const expected = [...names, "ocw_search", "ocw_memory_search", "ocw_recall"];
  // The pre-existing exact registration lists enumerate every approved tool.
  // If reactions are delivered they must be present at all three boundaries.
  if (manifest.contracts.tools.includes("ocw_react")) expected.push("ocw_react");
  const bot = { ...testAgent(testEvent()), capabilities: { tools: [channel] } };
  const installed = desiredAgentEntry(bot).tools as { alsoAllow: string[] };
  expect(installed.alsoAllow).toEqual(scoped);
  for (const name of expected) expect(scoped).toContain(name);
  for (const mode of ["full", "tool-discovery"] as const) {
    const registry = loadRegistry(entry, manifest, { mode });
    expect(registry.diagnostics).toEqual([]);
    const actual = registry.tools.flatMap((t) => t.names);
    expect(actual).toEqual(manifest.contracts.tools);
    expect(actual.filter((n) => names.includes(n))).toEqual(names);
    for (const spec of registry.tools.filter((t) => t.names.some((n) => names.includes(n)))) {
      const factory = spec.factory as (context: { sessionKey: string }) => unknown;
      expect(factory({ sessionKey: "not-an-active-turn" })).toBeNull();
    }
  }
  expect(withTurnScopedTools([])).toEqual([]);
  expect(withTurnScopedTools(["web_search"])).toEqual(["web_search"]);
  expect(
    allowedAgentTools(["sessions_spawn", "sessions_send", "subagents", "agents_list", "exec", "shell", "*"]),
  ).toEqual([]);
});
it("rejects registration with missing ownership and refuses stale private offers including nested helpers", () => {
  const legacy = {
    id: manifest.id,
    contracts: { tools: manifest.contracts.tools.filter((t) => !names.includes(t)) },
  };
  const r = loadRegistry(entry, legacy, { mode: "full" });
  expect(r.diagnostics.filter((d) => d.level === "error").map((d) => d.message)).toEqual(
    names.map((n) => `plugin must declare contracts.tools for: ${n}`),
  );
  expect(r.tools.flatMap((t) => t.names)).toEqual(legacy.contracts.tools);
  const e = testEvent(),
    accepted = testAdmission(e);
  expect(() => mapPrivateMention(e, { ...testAgent(e), capabilities: { tools: [] } }, accepted)).toThrow();
  for (const name of [
    ...names.slice(0, -1),
    "sessions_spawn",
    "sessions_send",
    "ocw_ask",
    "ocw_react",
    "ocw_task_start",
  ]) {
    const a = testAdmission(e);
    a.turn.tools.push(name);
    a.turn.toolFlags[name] = { untrustedOutput: false, sideEffecting: false };
    expect(() =>
      mapPrivateMention(e, { ...testAgent(e), capabilities: { tools: [channel, name] } }, a),
    ).toThrow();
  }
  const silent = testEvent("agent.background.v1");
  expect(mapPrivateMention(silent, testAgent(silent), testAdmission(silent)).allowedTools).toEqual([]);
});

it.each([false, true])(
  "routes equal call ids and arguments on one HTTP client, reverse completion, abort = %s",
  async (abort) => {
    const api = await startFakeAgentChannelApi({ agents: [], providers: [] });
    const requests: { lane: string | null; event: string | null }[] = [];
    const client = createAgentChannelClient({
      apiUrl: api.url,
      token: () => api.token,
      maxAttempts: 1,
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        requests.push({ lane: headers.get("x-ocw-private-lane"), event: headers.get("x-ocw-private-event") });
        return fetch(url, init);
      },
    });
    setToolGuardClient(client);
    const registry = loadRegistry(entry, manifest, { mode: "discovery" });
    const runner = createTurnHookRunner(registry);
    const conversationId = randomUUID(),
      one = testEvent(),
      two = { ...one, laneId: randomUUID(), eventId: randomUUID() };
    const ctrl = new AbortController(),
      toolName = "ocw_memory_read";
    const call = { toolName, toolCallId: "same-id", params: { scope: "team", path: "procedure.md" } };
    const begin = (e: PrivateEvent, signal?: AbortSignal) => {
      const admitted = testAdmission(e);
      admitted.turn.tools.unshift(toolName);
      admitted.turn.toolFlags[toolName] = { untrustedOutput: true, sideEffecting: false };
      const mapped = mapPrivateMention(e, testAgent(e), admitted);
      expect(mapped.allowedTools).toEqual([toolName, "ocw_subagent_result"]);
      const sessionKey = privateSessionKey(e);
      toolGuard.beginTurn(
        sessionKey,
        { eventId: e.eventId, agentId: e.agentId, conversationId, turn: admitted.turn, privateEvent: e },
        signal,
      );
      return {
        sessionKey,
        agentId: openClawAgentIdFor(e.agentId),
        nativeChannelId: conversationId,
        runId: randomUUID(),
      };
    };
    try {
      const a = begin(one, ctrl.signal),
        b = begin(two);
      expect(a.sessionKey).not.toBe(b.sessionKey);
      expect(toolGuard.findTurn({ nativeChannelId: conversationId, agentId: a.agentId })).toBeUndefined();
      for (const ctx of [a, b]) expect(await runner.runBeforeToolCall(call, ctx)).toEqual({ blocked: false });
      expect(api.toolCalls.map((c) => c.eventId)).toEqual([one.eventId, two.eventId]);
      if (abort) ctrl.abort();
      for (const ctx of [b, a])
        await runner.runAfterToolCall({ ...call, result: { content: [] }, durationMs: 12 }, ctx);
      const ids = api.toolCalls.map((c) => c.callId);
      expect(api.toolResults.map((c) => c.callId)).toEqual(abort ? [ids[1]] : [ids[1], ids[0]]);
      expect(requests).toEqual([
        { lane: one.laneId, event: null },
        { lane: two.laneId, event: null },
        { lane: two.laneId, event: two.eventId },
        ...(abort ? [] : [{ lane: one.laneId, event: one.eventId }]),
      ]);
    } finally {
      for (const e of [one, two]) {
        const sessionKey = privateSessionKey(e);
        toolGuard.endTurn(sessionKey);
        expect(toolGuard.findTurn({ sessionKey })).toBeUndefined();
      }
      setToolGuardClient(null);
      await api.close();
    }
  },
);
