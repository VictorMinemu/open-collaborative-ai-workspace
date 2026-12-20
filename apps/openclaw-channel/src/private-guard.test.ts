import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { PrivateEvent, TurnContext } from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { privateSessionKey } from "./subagent-lane.js";
import { testEvent } from "./testing-private-turn.js";
import { createToolGuard } from "./tool-guard.js";
import { privateRequestHeaders } from "./turn-auth.js";

const toolName = "ocw_memory_read";
const call = { toolName, toolCallId: "same", params: { scope: "team", path: "rules.md" } };
function setup() {
  const e = testEvent(),
    conversationId = randomUUID();
  const reported: { id: string; lane?: string }[] = [];
  const authorized = new Map<string, string>();
  const client = {
    authorizeToolCall: vi.fn(async ({ eventId, agentId }: { eventId: string; agentId: string }) => {
      expect(privateRequestHeaders("/tool-calls", { agentId, eventId })?.["x-ocw-private-lane"]).toBeTruthy();
      const callId = randomUUID();
      authorized.set(eventId, callId);
      return { allowed: true, callId, reason: null };
    }),
    reportToolCallResult: vi.fn(async (id: string) => {
      const headers = privateRequestHeaders(`/tool-calls/${id}/result`, { status: "ok", durationMs: 2 });
      reported.push({ id, lane: headers?.["x-ocw-private-lane"] });
    }),
  } as unknown as AgentChannelClient;
  const g = createToolGuard({ client: () => client });
  const begin = (event: PrivateEvent, signal?: AbortSignal) => {
    const ctx = {
      sessionKey: privateSessionKey(event),
      agentId: openClawAgentIdFor(event.agentId),
      runId: randomUUID(),
    };
    const turn: TurnContext = {
      tools: [toolName],
      toolFlags: { [toolName]: { untrustedOutput: true, sideEffecting: false } },
      memory: [],
      now: null,
      maxToolCalls: 8,
      maxWebCalls: 5,
    };
    g.beginTurn(
      ctx.sessionKey,
      { agentId: event.agentId, eventId: event.eventId, turn, conversationId, privateEvent: event },
      signal,
    );
    return ctx;
  };
  return { begin, g, e, conversationId, reported, authorized };
}
it("correlates identical call IDs and arguments on two private sessions, finishing in reverse order", async () => {
  const { begin, g, e, conversationId, reported, authorized } = setup();
  const other = { ...e, laneId: randomUUID(), eventId: randomUUID() };
  const a = begin(e),
    b = begin(other);
  expect(await Promise.all([g.beforeToolCall(call, a), g.beforeToolCall(call, b)])).toEqual([
    undefined,
    undefined,
  ]);
  expect(g.findTurn({ nativeChannelId: conversationId })).toBeUndefined();
  await g.afterToolCall(call, {});
  await g.afterToolCall(call, { ...a, runId: b.runId });
  await g.afterToolCall({ ...call, toolName: "other" }, a);
  expect(reported).toHaveLength(0);
  await g.afterToolCall(call, b);
  await g.afterToolCall(call, a);
  expect(reported).toEqual([
    { id: authorized.get(other.eventId), lane: other.laneId },
    { id: authorized.get(e.eventId), lane: e.laneId },
  ]);
});
it("clears only an aborted run and declines missing, stale or inconsistent private correlation", async () => {
  const { begin, g, e, conversationId, reported, authorized } = setup(),
    ctl = new AbortController();
  const a = begin(e, ctl.signal);
  expect(g.findTurn({ nativeChannelId: conversationId, agentId: a.agentId })).toBeUndefined();
  expect((await g.beforeToolCall(call, { sessionKey: a.sessionKey }))?.block).toBe(true);
  expect((await g.beforeToolCall({ ...call, runId: "different" }, a))?.block).toBe(true);
  const other = { ...e, eventId: randomUUID(), laneId: randomUUID() };
  const b = begin(other);
  expect(await g.beforeToolCall(call, a)).toBeUndefined();
  expect(await g.beforeToolCall(call, b)).toBeUndefined();
  ctl.abort();
  const next = { ...e, eventId: randomUUID() };
  const c = begin(next);
  expect(await g.beforeToolCall(call, c)).toBeUndefined();
  await g.afterToolCall(call, a);
  await g.afterToolCall(call, b);
  await g.afterToolCall(call, c);
  expect(reported).toEqual([
    { id: authorized.get(other.eventId), lane: other.laneId },
    { id: authorized.get(next.eventId), lane: next.laneId },
  ]);
});
