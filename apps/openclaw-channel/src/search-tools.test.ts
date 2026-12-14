import type { OpenClawAgentTool, OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import { describe, expect, it } from "vitest";
import { SEARCH_TOOL_NAMES } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { registerSearchTools } from "./search-tools.js";
import { createToolGuard } from "./tool-guard.js";

const agentId = "0199a6f0-0000-7000-8000-00000000a028";
const eventId = "0199a6f0-0000-7000-8000-00000000e028";
const sessionKey = "agent:nova:ocw:direct:ana";
const block = "1 hidden because not everyone here can read them";

function setup(status = 200) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const client = createAgentChannelClient({
    apiUrl: "http://ocw.invalid",
    token: () => "test-only",
    fetch: async (url, init) => {
      calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
      return status === 200
        ? Response.json({ block, hits: [] })
        : Response.json({ error: { code: "search_limit", message: "canary" } }, { status });
    },
  });
  const guard = createToolGuard({ client: () => client });
  guard.beginTurn(sessionKey, {
    eventId,
    agentId,
    turn: {
      tools: [...SEARCH_TOOL_NAMES],
      toolFlags: {},
      memory: [],
      now: null,
      maxToolCalls: 8,
      maxWebCalls: 0,
    },
  });
  const tools = new Map<string, OpenClawAgentTool>();
  const api: Pick<OpenClawPluginApi, "registerTool"> = {
    registerTool(factory, { name }) {
      const tool = factory({ sessionKey, agentId: openClawAgentIdFor(agentId) });
      if (tool) tools.set(name, tool);
    },
  };
  registerSearchTools(api as OpenClawPluginApi, { guard, client: () => client });
  return { tools, calls, guard };
}

describe("workspace search tools", () => {
  it("ocw_search, ocw_recall and ocw_memory_search send the frozen request shapes", async () => {
    const { tools, calls } = setup();
    expect([...tools.keys()]).toEqual([...SEARCH_TOOL_NAMES]);
    for (const [name, path, input, defaults] of [
      [
        "ocw_search",
        "/search",
        { query: "costes", kinds: ["card", "file"], from: "2026-01-01", to: "2026-10-10" },
        { limit: 10 },
      ],
      ["ocw_recall", "/search/recall", { from: "2026-07-01" }, { scope: "this_agent" }],
      [
        "ocw_memory_search",
        "/search/memory",
        { query: "fechas", scopes: ["personal", "agent", agentId] },
        { limit: 10 },
      ],
    ] as const) {
      const tool = tools.get(name)!;
      expect(tool.parameters).toMatchObject({ additionalProperties: false });
      expect(tool.parameters.properties).not.toHaveProperty("eventId");
      expect(tool.parameters.properties).not.toHaveProperty("agentId");
      expect((await tool.execute("id", input)).content).toEqual([{ type: "text", text: block }]);
      expect(calls.at(-1)).toEqual({
        path: `/agent-channel/v1${path}`,
        body: { ...input, ...defaults, eventId, agentId },
      });
    }
    expect(calls).toHaveLength(3);
  });
  it("rejects extra identities, invalid dates and out-of-bounds limits before calling the API", async () => {
    const { tools, calls } = setup();
    for (const [name, input] of [
      ["ocw_search", { query: "ana", limit: 11 }],
      ["ocw_recall", { from: "2026-12-01", to: "2026-11-01" }],
      ["ocw_recall", {}],
      ["ocw_memory_search", { query: "ana", userId: agentId }],
      ["ocw_memory_search", { query: "ana", scopes: ["shared"] }],
    ] as const)
      expect((await tools.get(name)!.execute("id", input)).details).toMatchObject({ code: "bad_params" });
    expect(calls).toEqual([]);
  });
  it("a 429 consumes one attempt and returns only the fixed workspace limit sentence", async () => {
    const { tools, calls } = setup(429);
    const response = await tools.get("ocw_search")!.execute("id", { query: "ana" });
    expect(response).toEqual({
      content: [{ type: "text", text: "The workspace search limit for this turn has been reached." }],
      details: { ok: false, code: "search_limit" },
    });
    expect(calls).toHaveLength(1);
  });
});
