import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import { describe, expect, it } from "vitest";
import {
  RESEARCH_TOOL_NAMES,
  RESEARCH_TURN_TOOL_NAMES,
  type TurnContext,
  type TurnTask,
} from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { registerResearchTools } from "./research-tools.js";
import { createToolGuard } from "./tool-guard.js";
import { withTurnScopedTools } from "./turn-scoped-tools.js";

const agentId = "0199a6f0-0000-7000-8000-00000000a028";
const eventId = "0199a6f0-0000-7000-8000-00000000e028";
const sessionKey = "agent:nova:ocw:direct:ana";
const task: TurnTask = {
  taskId: "0199a6f0-0000-7000-8000-00000000f028",
  status: "running",
  goal: "Compare voting rights.",
  progress: null,
  nextStep: null,
  turnsUsed: 2,
  maxTurns: 8,
  startedAt: "2026-12-13T10:00:00Z",
  deadlineAt: "2026-12-13T10:03:00Z",
  requesterId: "0199a6f0-0000-7000-8000-00000000b028",
  waiting: null,
  finishedProcesses: [],
  research: {
    phase: "researching",
    subQuestions: [{ ord: 1, text: "What changed?", state: "active" }],
    used: { searches: 1, reads: 1 },
    limits: { turns: 8, searches: 6, reads: 12, minutes: 3 },
    sources: [{ sourceId: "S1", title: "Clara", host: "example.org" }],
  },
};
const note = {
  sourceId: "S1",
  subQuestion: 1,
  quote: "Clara Campoamor spoke in favour.",
  finding: "A parliamentary vote.",
};

function setup(response: unknown = { ok: true, message: "Recorded." }, status = 200) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const client = createAgentChannelClient({
    apiUrl: "http://ocw.invalid",
    token: () => "test-only",
    fetch: async (url, init) => {
      calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json(response, { status });
    },
  });
  const guard = createToolGuard({ client: () => client });
  const factories = new Map<string, Parameters<OpenClawPluginApi["registerTool"]>[0]>();
  const api: Pick<OpenClawPluginApi, "registerTool"> = {
    registerTool(factory, { name }) {
      factories.set(name, factory);
    },
  };
  registerResearchTools(api as OpenClawPluginApi, { guard, client: () => client });
  const tool = (name: string) => factories.get(name)?.({ sessionKey, agentId: openClawAgentIdFor(agentId) });
  const begin = (over: Partial<TurnContext> = {}) =>
    guard.beginTurn(sessionKey, {
      agentId,
      eventId,
      turn: {
        tools: [...RESEARCH_TOOL_NAMES],
        toolFlags: {},
        memory: [],
        now: null,
        maxToolCalls: 8,
        maxWebCalls: 5,
        ...over,
      },
    });
  return { guard, begin, tool, calls };
}
describe("research turns", () => {
  it("ocw_research_plan, _note and _finish exist only in a research turn, and start only in an offered normal turn", async () => {
    const { begin, tool, calls } = setup();
    expect(tool("ocw_research_start")).toBeFalsy();
    begin({ tools: [] });
    expect(tool("ocw_research_start")).toBeFalsy();
    begin();
    for (const name of RESEARCH_TURN_TOOL_NAMES) expect(tool(name)).toBeFalsy();
    const start = tool("ocw_research_start")!;
    expect((await start.execute("start", { question: "Why?" })).details).toMatchObject({ ok: true });
    expect(calls).toEqual([
      {
        path: "/agent-channel/v1/research/start",
        body: { agentId, eventId, question: "Why?", depth: "standard" },
      },
    ]);
    begin({ task });
    expect(tool("ocw_research_start")).toBeFalsy();
    for (const name of RESEARCH_TURN_TOOL_NAMES) expect(tool(name)?.name).toEqual(name);
    expect((await start.execute("stale", { question: "Why?" })).details).toMatchObject({ ok: false });
    expect(calls).toHaveLength(1);
    expect(withTurnScopedTools(["ocw_agent_card"])).toEqual(expect.arrayContaining([...RESEARCH_TOOL_NAMES]));
    expect(withTurnScopedTools([])).toEqual([]);
  });
  it("posts only the stored turn reference and validated fields, recording the API's successful task outcome", async () => {
    const { guard, begin, tool, calls } = setup();
    begin({ task });
    for (const [suffix, input] of [
      ["plan", { subQuestions: ["What changed?", "When?"] }],
      ["note", note],
      ["finish", { report: "## Findings\nThe vote passed. [S1]" }],
    ] as const) {
      const result = await tool(`ocw_research_${suffix}`)!.execute("id", input);
      expect(result).toEqual({ content: [{ type: "text", text: "Recorded." }], details: { ok: true } });
      expect(calls.at(-1)).toEqual({
        path: `/agent-channel/v1/research/${suffix}`,
        body: { eventId, agentId, ...input },
      });
    }
    expect(guard.activeTurn(sessionKey)?.task.finished).toBe(true);
  });

  it("names the validated source for a rejected quote and never relays the error body", async () => {
    const { begin, tool, calls } = setup(
      { error: { code: "quote_not_found", message: "private text" } },
      422,
    );
    begin({ task });
    const save = tool("ocw_research_note")!;
    expect((await save.execute("id", note)).content).toEqual([
      { type: "text", text: "quote not found in S1" },
    ]);
    for (const change of [
      { quote: "short" },
      { subQuestion: 0 },
      { sourceId: "S1 secret" },
      { taskId: task.taskId },
    ]) {
      expect((await save.execute("id", { ...note, ...change })).details).toMatchObject({
        code: "bad_params",
      });
    }
    expect(calls).toHaveLength(1);
  });

  it("does not allow a stale view or stopped turn to control the task", async () => {
    const { begin, tool, calls, guard } = setup();
    begin({ task: { ...task, research: undefined } });
    expect(tool("ocw_research_note")).toBeFalsy();
    begin({ task, tools: ["ocw_research_note"] });
    expect(tool("ocw_research_finish")).toBeFalsy();
    const save = tool("ocw_research_note")!;
    guard.endTurn(sessionKey);
    expect((await save.execute("id", note)).details).toMatchObject({ code: "no_turn" });
    expect(calls).toHaveLength(0);
  });
});
