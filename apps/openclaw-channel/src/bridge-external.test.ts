import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { CellAgent } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { createBridge } from "./bridge.js";
import { startFakeAgentChannelApi } from "./testing/fake-agent-channel-api.js";

const id = () => randomUUID();
const agent: CellAgent = {
  id: id(),
  handle: "public",
  displayName: "Public",
  description: null,
  avatarUrl: null,
  status: "ready",
  instructions: "PRIVATE_CANARY",
  modelRef: "fake/mock-1",
  model: { provider: "mock", providerId: "fake", id: "mock-1" },
  capabilities: { tools: ["ocw_agent_card"] },
};
async function run() {
  const calls: { route: string; body: unknown }[] = [];
  const api = await startFakeAgentChannelApi({
    agents: [agent],
    external: async (route: string, body: unknown) => {
      calls.push({ route, body });
      return route === "/external/claim"
        ? { state: "claimed", operationId, expiresAt: new Date(Date.now() + 30000).toISOString() }
        : { state: "queued" };
    },
  });
  const operationId = id(),
    connectionId = id();
  const client = createAgentChannelClient({ apiUrl: api.url, token: () => api.token });
  let dispatched = 0;
  const bridge = createBridge({
    client,
    signal: new AbortController().signal,
    port: {
      async reconcile() {
        return { changed: false, results: [{ agentId: agent.id, status: "ready" as const }] };
      },
      async dispatchMention() {
        dispatched++;
        return { task: null };
      },
    },
  });
  const { cellId, organizationId } = await bridge.refreshCell();
  const data = {
    version: 1,
    eventId: id(),
    agentId: agent.id,
    generationId: id(),
    profileId: id(),
    linkId: id(),
    threadId: id(),
    inputId: id(),
    profileRevision: 1,
    assignment: 1,
    organizationId,
    cellId,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  const frame = { type: "agent.external.v1", seq: 1, connectionId, data: { ...data, seq: 1 } };
  return { bridge, api, frame, calls, client, dispatched: () => dispatched, operationId };
}
it("requests only opaque claim and generation, without workspace dispatch, typing or post", async () => {
  const { bridge, api, frame, calls, dispatched, operationId } = await run();
  try {
    await Promise.all([bridge.handleFrame(frame), bridge.handleFrame(frame)]);
    expect(calls).toHaveLength(2);
    const { eventId, generationId, agentId } = frame.data;
    expect(calls).toEqual([
      {
        route: "/external/claim",
        body: { version: 1, connectionId: frame.connectionId, eventId, agentId, generationId },
      },
      { route: "/external/generate", body: { version: 1, connectionId: frame.connectionId, operationId } },
    ]);
    expect(dispatched()).toBe(0);
    expect(api.messages).toHaveLength(0);
    expect(api.typing).toHaveLength(0);
  } finally {
    await api.close();
  }
});
it("ignores foreign cells, unsupported versions, extra fields and a stop received before dispatch", async () => {
  const { bridge, api, frame, calls } = await run();
  try {
    for (const patch of [{ cellId: id() }, { version: 2 }, { text: "invalid" }, { agentId: id() }])
      await bridge.handleFrame({ ...frame, data: { ...frame.data, ...patch } });
    await bridge.handleControl({
      type: "agent.turn_stop.v1",
      seq: 2,
      data: { agentId: agent.id, eventId: frame.data.eventId },
    });
    await bridge.handleFrame(frame);
    expect(calls).toHaveLength(0);
  } finally {
    await api.close();
  }
});

it("keeps a public generation out of chat steering while Stop still interrupts its claim", async () => {
  const { client, bridge, api, frame, dispatched, calls } = await run();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const claim = client.externalClaim;
  let reports = 0;
  client.reportSteer = async () => {
    reports++;
  };
  client.externalClaim = async (body, signal) => {
    const result = await claim(body, signal);
    started.resolve();
    await release.promise;
    return result;
  };
  const { agentId, eventId } = frame.data;
  const runPublic = bridge.handleFrame(frame);
  try {
    await started.promise;
    expect(bridge.runningTurns()).toBe(1);
    await bridge.handleControl({
      type: "agent.turn_steer.v1",
      seq: 2,
      data: {
        agentId,
        eventId,
        steerEventId: id(),
        conversationId: id(),
        author: { kind: "user", id: id(), displayName: "Ana" },
        messageId: id(),
        body: "A private instruction",
      },
    });
    expect(reports).toBe(0);
    await bridge.handleControl({ type: "agent.turn_stop.v1", seq: 3, data: { agentId, eventId } });
    release.resolve();
    await runPublic;
    expect(calls.map((c) => c.route)).toEqual(["/external/claim"]);
    expect(dispatched()).toBe(0);
    expect(bridge.runningTurns()).toBe(0);
  } finally {
    release.resolve();
    await runPublic;
    await api.close();
  }
});
