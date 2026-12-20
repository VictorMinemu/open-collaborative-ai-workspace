import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { TurnContext } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { createDelegationTool } from "./delegation-tool.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { createToolGuard } from "./tool-guard.js";

const tool = "ocw_delegate_bot",
  agentId = randomUUID(),
  eventId = randomUUID(),
  conversationId = randomUUID(),
  approvalId = randomUUID();
const ctx = {
  sessionKey: `agent:${openClawAgentIdFor(agentId)}:ocw:direct:${conversationId}`,
  agentId: openClawAgentIdFor(agentId),
};
const side = { untrustedOutput: false, sideEffecting: true };
const create = { operation: "create", unitId: randomUUID(), name: "Atlas", description: "Help the team" };
const configure = {
  operation: "configure",
  targetId: randomUUID(),
  changes: { description: null, name: "Team helper" },
};
function caller(over: Partial<TurnContext> = {}, status = 200) {
  const calls: { url: string; body: unknown }[] = [];
  const client = createAgentChannelClient({
    apiUrl: "http://delg.invalid",
    token: () => "synthetic",
    fetch: async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return Response.json({ status: "proposed", approvalId }, { status });
    },
  });
  const guard = createToolGuard({ client: () => client });
  const turn: TurnContext = {
    tools: [tool],
    toolFlags: { [tool]: side },
    privateBotChat: true,
    delegationVersion: 1,
    now: null,
    memory: [],
    maxToolCalls: 8,
    maxWebCalls: 5,
    ...over,
  };
  const stop = new AbortController();
  guard.beginTurn(ctx.sessionKey, { eventId, agentId, conversationId, turn }, stop.signal);
  const factory = () => createDelegationTool({ client: () => client, guard }, ctx);
  const run = (proposal: unknown) => factory().execute("request", proposal, stop.signal);
  return { guard, calls, stop, run };
}
it.each([create, configure])(
  "delivers only the reviewed $operation for the current event",
  async (proposal) => {
    const { calls, run } = caller();
    const result = await run(proposal);
    expect(calls).toEqual([
      {
        url: "http://delg.invalid/agent-channel/v1/delegation/propose",
        body: { agentId, eventId, proposal },
      },
    ]);
    expect(result.details).toEqual({ status: "proposed", approvalId });
    expect(JSON.stringify(result.content)).not.toContain(approvalId);
    await run(proposal);
    expect(calls).toHaveLength(1);
  },
);
it("rejects unknown properties at every depth before sending", async () => {
  const { calls, run } = caller();
  for (const key of [
    "requesterId",
    "sessionId",
    "agentId",
    "owner",
    "role",
    "model",
    "eventId",
    "instructions",
    "toolName",
    "approvalId",
    "helperId",
    "subagent",
  ]) {
    await run({ ...create, [key]: randomUUID() });
    await run({ ...configure, changes: { ...configure.changes, [key]: "ignored" } });
  }
  expect(calls).toEqual([]);
});
it("does not retry after a possible effect, even through a recreated tool instance", async () => {
  const { calls, run } = caller({}, 503);
  const [first, second] = await Promise.all([run(create), run(configure)]);
  expect(calls).toHaveLength(1);
  expect(
    [first, second].every(
      (r) => JSON.stringify(r.content).includes("review") || JSON.stringify(r.content).includes("request"),
    ),
  ).toBe(true);
});
it("requires this exact versioned clean private offer and a live turn", async () => {
  for (const over of [
    { tools: [] },
    { toolFlags: {} },
    { privateBotChat: false },
    { delegationVersion: undefined },
    { delegationVersion: 2 },
    { tainted: true },
  ]) {
    const { calls, run } = caller(over);
    await run(create);
    expect(calls).toEqual([]);
  }
  const { stop, run, calls } = caller();
  stop.abort();
  await run(create);
  expect(calls).toEqual([]);
});
