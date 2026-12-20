import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { MINI_APP_TOOL_FLAGS, MINI_APP_TOOL_NAMES, type TurnContext } from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { registerMiniAppTools } from "./mini-app-tools.js";
import { createToolGuard } from "./tool-guard.js";

const agentId = randomUUID(),
  conversationId = randomUUID(),
  eventId = randomUUID();
const ctx = {
  sessionKey: "agent:" + openClawAgentIdFor(agentId) + ":ocw:direct:" + conversationId,
  agentId: openClawAgentIdFor(agentId),
};
const scope = { appId: randomUUID(), releaseId: randomUUID(), digest: "b".repeat(64), generation: 1 };
const query = { scope, call: { op: "ocw.db.query", alias: "visits", query: { limit: 1 } } };
const change = { scope, call: { op: "ocw.db.create", alias: "visits", values: { site: "Depot" } } };
const draft = { scope, kind: "reference" };
const page = {
  kind: "page",
  rows: [
    { id: randomUUID(), version: 1, values: { site: "Depot" }, own: false, editable: false, untrusted: true },
  ],
};
const receipt = { kind: "saved", id: randomUUID(), version: 1 };
type Call = {
  execute: (
    id: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{ content: { text: string }[]; details: unknown }>;
};
type Factory = (toolContext: typeof ctx) => Call | null;
function setup(over: Partial<TurnContext> = {}, respond?: () => Promise<unknown>) {
  const calls: unknown[] = [];
  const client = {
    appDraft: async (body: unknown) => {
      calls.push(body);
      return {
        ok: true,
        kind: "reference",
        appId: scope.appId,
        releaseId: scope.releaseId,
        messageId: randomUUID(),
      };
    },
    appChange: async (body: unknown) => {
      calls.push(body);
      return { ok: true, receipt };
    },
    appQuery: async (body: unknown) => {
      calls.push(body);
      return respond ? respond() : { ok: true, page };
    },
  } as unknown as AgentChannelClient;
  const guard = createToolGuard({ client: () => client });
  const factories = new Map<string, Factory>();
  registerMiniAppTools(
    {
      registerTool: (factory: Factory, opts: { name: string }) => factories.set(opts.name, factory),
    } as never,
    { guard, client: () => client },
  );
  const turn: TurnContext = {
    tools: [...MINI_APP_TOOL_NAMES],
    toolFlags: { ...MINI_APP_TOOL_FLAGS },
    memory: [],
    now: null,
    maxToolCalls: 8,
    maxWebCalls: 5,
    ...over,
  };
  const begin = (event = eventId) =>
    guard.beginTurn(ctx.sessionKey, { eventId: event, agentId, conversationId, turn });
  const factory = (name: string) => factories.get(name)!(ctx);
  return { calls, guard, begin, factories, factory };
}

it("binds three narrow factories to the current agent and turn and rejects forged identity", async () => {
  const { calls, begin, factory, factories } = setup();
  expect([...factories.keys()]).toEqual([...MINI_APP_TOOL_NAMES]);
  for (const name of MINI_APP_TOOL_NAMES) expect(factory(name)).toBeNull();
  begin();
  for (const [name, input] of [
    ["ocw_app_draft", draft],
    ["ocw_app_query", query],
    ["ocw_app_change", change],
  ] as const) {
    expect(factories.get(name)!({ ...ctx, agentId: "another" })).toBeNull();
    const tool = factory(name)!;
    for (const field of ["eventId", "agentId", "userId", "toolCallId", "sessionId", "url", "grant"]) {
      await tool.execute("tc", { ...input, [field]: randomUUID() });
    }
  }
  expect(calls).toEqual([]);
  await factory("ocw_app_draft")!.execute("d", draft);
  await factory("ocw_app_change")!.execute("c", change);
  const answer = await factory("ocw_app_query")!.execute("q", query);
  expect(calls).toEqual([
    { eventId, ...draft },
    { eventId, toolCallId: "c", ...change },
    { eventId, ...query },
  ]);
  expect(answer.content[0]?.text).toMatch(/untrusted/i);
  expect(answer.content[0]?.text).toContain("Depot");
  expect(JSON.stringify(answer.details)).not.toContain("Depot");
});

it("does not issue a call from a stale factory, a missing offer or an ended turn", async () => {
  const { calls, begin, guard, factory } = setup({ tools: ["ocw_app_query"] });
  begin();
  expect(factory("ocw_app_change")).toBeNull();
  const tool = factory("ocw_app_query")!;
  guard.endTurn(ctx.sessionKey);
  begin(randomUUID());
  await tool.execute("tc", query);
  expect(calls).toEqual([]);
});

it("drops a delayed answer and never repeats a failed response or renders diagnostics", async () => {
  const delayed = Promise.withResolvers<unknown>();
  const { begin, calls, factory, guard } = setup({}, () => delayed.promise);
  begin();
  const answer = factory("ocw_app_query")!.execute("tc", query);
  guard.endTurn(ctx.sessionKey);
  begin(randomUUID());
  delayed.resolve({ ok: true, page });
  expect(JSON.stringify(await answer)).not.toContain("Depot");
  expect(calls).toHaveLength(1);
  const bad = setup({}, async () => {
    throw Error("private provider diagnostic");
  });
  bad.begin();
  expect(JSON.stringify(await bad.factory("ocw_app_query")!.execute("tc", query))).not.toContain(
    "private provider",
  );
  expect(bad.calls).toHaveLength(1);
});

it("enforces untrusted reads and one-use parameter pins in the gate with no generic call", async () => {
  const { guard, begin, calls } = setup({
    toolFlags: {
      ...MINI_APP_TOOL_FLAGS,
      ocw_app_change: { ...MINI_APP_TOOL_FLAGS.ocw_app_change, approval: "always" },
    },
  });
  begin();
  const reading = { toolName: "ocw_app_query", toolCallId: "q", params: query };
  expect(await guard.beforeToolCall(reading, ctx)).toBeUndefined();
  expect(guard.findTurn(ctx)?.tainted).toBe(true);
  expect(
    await guard.beforeToolCall({ toolName: "ocw_app_draft", toolCallId: "d", params: draft }, ctx),
  ).toMatchObject({ block: true });
  const event = { toolName: "ocw_app_change", toolCallId: "c", params: structuredClone(change) };
  expect(await guard.beforeToolCall(event, ctx)).toBeUndefined();
  event.params.call.values.site = "later input";
  expect(guard.pinParams(event, ctx)).toEqual({ params: change });
  expect(guard.pinParams(event, ctx)).toBeUndefined();
  expect(calls).toEqual([]);
});
