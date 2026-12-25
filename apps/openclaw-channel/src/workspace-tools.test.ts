import { randomUUID } from "node:crypto";
import type { OpenClawAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/channel-core";
import { expect, it } from "vitest";
import { createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { createToolGuard } from "./tool-guard.js";
import { PERSONAL_WORK_TOOL_NAMES } from "./turn-scoped-tools.js";
import * as mirror from "./workspace-protocol.js";
import { registerWorkspaceTools } from "./workspace-tools.js";

const manage = "ocw_automation_manage";
const work = "ocw_work_status";
const agentId = randomUUID();
const eventId = randomUUID();
const automationId = randomUUID();
const approvalId = randomUUID();
const sessionKey = `agent:${openClawAgentIdFor(agentId)}:ocw:direct:${randomUUID()}`;
const ctx = { sessionKey, agentId: openClawAgentIdFor(agentId), runId: "run" };
const when = { cron: "0 18 * * *", timeZone: "America/Bogota" };
const item = {
  automationId,
  name: "Plaud + GitHub",
  version: 4,
  status: "active",
  actionKind: "agent_turn",
  when,
  nextRunAt: "2026-12-28T23:00:00Z",
  endedAt: null,
};
const update = { action: "update", automationId, expectedVersion: 4, instructions: "Check access first." };

function setup(...answers: unknown[]) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const client = createAgentChannelClient({
    apiUrl: "http://api:4000/",
    token: () => "test-token",
    fetch: async (url, init) => {
      calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json(answers.shift() ?? { ok: false }, { status: 200 });
    },
  });
  const guard = createToolGuard({ client: () => client });
  type Factory = (ctx: OpenClawPluginToolContext) => OpenClawAgentTool | null;
  const factories = new Map<string, Factory>();
  registerWorkspaceTools(
    {
      registerTool: (factory: Factory, opts: { name: string }) => factories.set(opts.name, factory),
    } as never,
    { guard, client: () => client },
  );
  const begin = (tools = [manage, work], tainted = false, privateBotChat = true) =>
    guard.beginTurn(sessionKey, {
      eventId,
      agentId,
      tainted,
      turn: {
        tools,
        privateBotChat,
        toolFlags: {},
        maxToolCalls: 6,
        maxWebCalls: 0,
        memory: [],
        now: null,
      },
    });
  const tool = (name: string) => factories.get(name)?.(ctx);
  return { begin, calls, guard, tool };
}

it("reads the saved version, submits only the requested edit and reports pending approval", async () => {
  const saved = {
    ...item,
    instructions: "Old",
    reminderNote: null,
    maxRunsPerDay: 2,
    preapprovedToolCount: 1,
  };
  const { begin, calls, tool } = setup(
    { ok: true, action: "list", items: [item], nextCursor: null },
    { ok: true, action: "get", item: saved },
    { ok: true, action: "update", status: "proposed", approvalId },
  );
  begin();
  const client = tool(manage);
  expect(client?.parameters).toMatchObject({
    type: "object",
    additionalProperties: false,
    required: ["action"],
  });
  expect(JSON.stringify(client?.parameters)).not.toMatch(/eventId|agentId|userId|preapprovedTools/u);
  const get = { action: "get", automationId };
  const list = { action: "list" };
  expect(JSON.stringify((await client?.execute("1", list))?.content)).toContain("America/Bogota");
  expect(JSON.stringify((await client?.execute("2", get))?.content)).toContain("Old");
  const result = await client?.execute("3", update);
  expect(JSON.stringify(result?.content)).toContain(approvalId);
  expect(JSON.stringify(result?.content)).toContain("proposed");
  expect(calls).toEqual(
    [list, get, update].map((body) => ({
      path: "/agent-channel/v1/automations/manage",
      body: { ...body, eventId, agentId },
    })),
  );
});

it("keeps a partial work view distinct from a complete empty result and binds it to the turn", async () => {
  const view = { ok: true, cases: [], moreCases: false, processes: null, moreProcesses: false };
  const { begin, tool, calls } = setup(view);
  begin();
  expect((await tool(work)?.execute("1", { userId: agentId }))?.details).toMatchObject({ ok: false });
  const result = await tool(work)?.execute("2", {});
  expect(JSON.stringify(result?.content)).toContain("processes");
  expect(JSON.stringify(result?.content)).toContain("null");
  expect(calls).toEqual([{ path: "/agent-channel/v1/work/status", body: { eventId, agentId } }]);
});

it("rejects stale factories, missing versions, empty edits and forged identity or privilege fields before posting", async () => {
  const { begin, tool, calls } = setup();
  begin([manage, work], false, false);
  expect(tool(manage)).toBeNull();
  expect(tool(work)).toBeNull();
  begin([work]);
  expect(tool(manage)).toBeNull();
  begin();
  const client = tool(manage);
  for (const params of [
    { ...update, eventId },
    { ...update, agentId },
    { ...update, preapprovedTools: [] },
    { ...update, expectedVersion: 0 },
    { ...update, instructions: "   " },
    { action: "update", automationId, expectedVersion: 4 },
    { action: "run", automationId },
    { action: "list", instructions: "X" },
    { action: "preview", when: { ...when, target: "all" } },
  ])
    expect((await client?.execute("1", params))?.details).toMatchObject({ ok: false });
  begin();
  expect((await client?.execute("1", update))?.details).toMatchObject({ ok: false });
  expect(calls).toEqual([]);
});

it("guards the management tool even with missing flags, and leaves status reads available", async () => {
  const { begin, guard, calls } = setup();
  const check = (toolName: string) => guard.beforeToolCall({ toolName, params: {}, toolCallId: "test" }, ctx);
  begin([work], true);
  expect(await check(manage)).toMatchObject({ block: true });
  begin([manage, work], true);
  expect(await check(manage)).toMatchObject({ block: true });
  expect(await check(work)).toBeUndefined();
  begin();
  expect(await check(manage)).toBeUndefined();
  expect(guard.activeTurn(sessionKey)?.calls).toBe(1);
  expect(calls.every((call) => call.path === `/agent-channel/v1/turns/${eventId}/activity`)).toBe(true);
});

it("returns the refusal and never guesses success or retries on a malformed or mismatched receipt", async () => {
  const { begin, tool, calls } = setup(
    { ok: false, code: "stale_version", sentence: "Read the updated version." },
    { ok: true, action: "update", status: "applied", approvalId, secret: "DO_NOT_LOG" },
    { ok: true, action: "run", status: "proposed", approvalId },
  );
  begin();
  const client = tool(manage);
  expect((await client?.execute("1", update))?.details).toMatchObject({ ok: false, code: "stale_version" });
  for (const call of ["2", "3"]) {
    const result = await client?.execute(call, update);
    expect(result?.details).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain("DO_NOT_LOG");
  }
  expect(calls).toHaveLength(3);
});

it("uses the platform's action fields, bounds and state vocabulary", async () => {
  const contracts = (file: string) =>
    import(new URL(`../../../packages/contracts/src/${file}.ts`, import.meta.url).href);
  const caps = await contracts("bot-capabilities");
  const api = await contracts("automations");
  const background = await contracts("background");
  expect(PERSONAL_WORK_TOOL_NAMES).toEqual(caps.PERSONAL_WORK_TOOL_NAMES);
  const id = randomUUID();
  const origin = { eventId, agentId };
  const versioned = { automationId, expectedVersion: 4 };
  for (const args of [
    { action: "list", before: id },
    { action: "get", automationId },
    { action: "runs", automationId, before: id },
    { action: "preview", when },
    { action: "preview", when: { ...when, kind: "once" } },
    update,
    { ...update, when },
    { ...update, when: { kind: "once", runAt: "2027-01-12T09:00", timeZone: "UTC" } },
    { ...update, maxRunsPerDay: 289 },
    { ...update, preapprovedTools: [] },
    { ...update, instructions: "" },
    { action: "update", ...versioned },
    ...["pause", "resume", "run", "delete"].map((action) => ({ action, ...versioned })),
  ]) {
    const model = mirror.managementInput.safeParse(args);
    const server = api.AgentChannelAutomationManage.safeParse({ ...args, ...origin });
    expect(model.success, JSON.stringify(args)).toBe(server.success);
    if (model.success) expect({ ...model.data, ...origin }).toEqual(server.data);
  }
  const run = {
    id,
    trigger: "manual",
    status: "failed",
    reason: "connection_lost",
    createdAt: item.nextRunAt,
    scheduledFor: null,
    answeredAt: null,
  };
  for (const response of [
    { ok: true, action: "preview", next: [item.nextRunAt] },
    { ok: true, action: "list", items: Array(31).fill(item), nextCursor: null },
    { ok: true, action: "runs", runs: [run], nextCursor: id },
    { ok: true, action: "runs", runs: [{ ...run, reason: "no_access" }], nextCursor: null },
    ...["pause", "resume", "run", "update"].map((action) => ({
      ok: true,
      action,
      status: "proposed",
      approvalId,
    })),
  ])
    expect(mirror.AgentChannelAutomationManageResponse.safeParse(response).success).toBe(
      api.AgentChannelAutomationManageResponse.safeParse(response).success,
    );
  const pending = {
    id,
    version: 1,
    kind: "notice",
    direction: "incoming",
    counterpartId: randomUUID(),
    state: "delivered",
    nextActorId: randomUUID(),
    dueAt: null,
  };
  const process = {
    id: randomUUID(),
    definitionId: randomUUID(),
    version: 4,
    status: "blocked",
    nextActorIds: [pending.nextActorId],
    caseIds: [id],
  };
  const view = { ok: true, cases: [pending], processes: [process], moreCases: false, moreProcesses: false };
  for (const result of [
    view,
    { ...view, cases: [{ ...pending, subject: "Private text" }] },
    { ...view, cases: Array(21).fill(pending) },
    { ...view, processes: null },
  ]) {
    expect(mirror.AgentChannelWorkStatusResponse.safeParse(result).success).toBe(
      background.AgentChannelWorkStatusResponse.safeParse(result).success,
    );
  }
});
