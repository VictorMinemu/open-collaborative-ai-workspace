import { randomUUID } from "node:crypto";
import { AgentChannelPrivateAdmission, type CellAgent, type PrivateEvent } from "./agent-channel-protocol.js";
import { createOpenClawPort, type PluginRuntimeLike } from "./openclaw-port.js";

export function testEvent(type: PrivateEvent["type"] = "agent.helper.v1"): PrivateEvent {
  const organizationId = randomUUID();
  return {
    type,
    organizationId,
    cellId: organizationId,
    seq: 1,
    agentId: randomUUID(),
    laneId: randomUUID(),
    eventId: randomUUID(),
    connectionId: randomUUID(),
  };
}
export function testAgent(e: PrivateEvent): CellAgent {
  return {
    id: e.agentId,
    displayName: "Reader",
    handle: "reader",
    status: "ready",
    modelRef: "fake/mock-1",
    model: { provider: "mock", providerId: "fake", id: "mock-1" },
    instructions: "DO NOT COPY THIS PROFILE",
    capabilities: { tools: ["ocw_subagent_result", "ocw_memory_read"] },
  };
}
export function testAdmission(e: PrivateEvent) {
  const helper = e.type === "agent.helper.v1";
  return AgentChannelPrivateAdmission.parse({
    agentId: e.agentId,
    eventId: e.eventId,
    laneId: e.laneId,
    assignment: "Check the receipt",
    model: { provider: "mock", modelId: "mock-1" },
    deadline: new Date(Date.now() + 60_000).toISOString(),
    mailbox: helper ? ["Inspect the first line"] : [],
    references: [{ kind: "date", id: randomUUID(), version: "1" }],
    ...(!helper ? { criteria: [{ id: randomUUID(), label: "Delivered" }] } : {}),
    turn: {
      tools: helper ? ["ocw_subagent_result"] : [],
      toolFlags: helper ? { ocw_subagent_result: { sideEffecting: false, untrustedOutput: false } } : {},
      maxToolCalls: helper ? 8 : 0,
      maxWebCalls: helper ? 5 : 0,
      memory: [],
      now: null,
      tainted: true,
    },
  });
}
export type PrivateDispatch = {
  route: { sessionKey: string; agentId: string };
  replyOptions: { abortSignal: AbortSignal; disableTools: boolean };
  toolsAllow: string[];
  delivery: { deliver: (o: { text: string }) => Promise<void> };
};
export function privatePort(
  dispatch: (p: PrivateDispatch) => Promise<void>,
  patch: () => Promise<{ ok: true } | { ok: false; code: "model_patch_failed" }> = async () => ({ ok: true }),
) {
  const runtime = {
    config: { current: () => ({}), mutateConfigFile: async () => undefined },
    channel: {
      routing: { buildAgentSessionKey: () => "ordinary-session" },
      inbound: {
        ingress: { resolveStable: async () => ({ ingress: { admission: "dispatch" } }) },
        buildContext: (p: Record<string, unknown>) => p,
        dispatch,
      },
    },
  } as unknown as PluginRuntimeLike;
  return createOpenClawPort({
    runtime,
    accountId: "test",
    cfg: {},
    sessionModel: { refFor: () => "fake/mock-1", patcher: { patch } },
  });
}
