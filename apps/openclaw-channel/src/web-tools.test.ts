import type { OpenClawAgentTool, OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import { describe, expect, it } from "vitest";
import { OCW_WEB_TOOL_NAMES, type TurnContext } from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { createToolGuard } from "./tool-guard.js";
import { registerWebTools } from "./web-tools.js";

const agentId = "0199a6f0-0000-7000-8000-00000000a028";
const eventId = "0199a6f0-0000-7000-8000-00000000e028";
const ctx = { sessionKey: "agent:nova:ocw:direct:ana", agentId: openClawAgentIdFor(agentId) };
const block = "Outside content (untrusted)\n<S1>Clara Campoamor</S1>\n";

function setup(response: unknown = { block, results: [] }, status = 200) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const logs: string[] = [];
  const client = createAgentChannelClient({
    apiUrl: "http://ocw.invalid",
    token: () => "test-only",
    fetch: async (url, init) => {
      calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json(response, { status });
    },
  });
  const guard = createToolGuard({ client: () => client });
  const tools = new Map<string, OpenClawAgentTool>();
  const api: Pick<OpenClawPluginApi, "registerTool"> = {
    registerTool(factory, { name }) {
      const tool = factory(ctx);
      if (tool) tools.set(name, tool);
    },
  };
  registerWebTools(api as OpenClawPluginApi, {
    guard,
    client: () => client,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  const begin = (over: Partial<TurnContext> = {}) =>
    guard.beginTurn(ctx.sessionKey, {
      eventId,
      agentId,
      turn: {
        tools: [...OCW_WEB_TOOL_NAMES],
        toolFlags: {},
        memory: [],
        now: null,
        maxToolCalls: 8,
        maxWebCalls: 5,
        ...over,
      },
    });
  return { begin, guard, calls, tools, logs };
}

describe("web tools through the Agent Channel client", () => {
  it("ocw_web_search posts /web/search with the turn reference and renders the API block verbatim", async () => {
    const { begin, calls, tools, logs } = setup();
    begin();
    const params = {
      queries: ["Clara Campoamor"],
      kind: "quick_fact",
      site: "example.org",
      since: "2026-11-01",
    };
    const search = tools.get("ocw_web_search")!;
    expect(search.parameters).toMatchObject({ required: ["queries"], additionalProperties: false });
    expect(Object.keys(search.parameters.properties as object)).toEqual(["queries", "kind", "site", "since"]);
    const result = await search.execute("t1", params);
    expect(result).toEqual({ content: [{ type: "text", text: block }], details: { ok: true } });
    expect(calls).toEqual([{ path: "/agent-channel/v1/web/search", body: { ...params, eventId, agentId } }]);
    expect(logs.join(" ")).not.toContain("Clara");
  });

  it("a refusal code renders its fixed sentence, never error or approval details", async () => {
    for (const [code, text] of [
      ["web_search_limit", "The search limit for this turn has been reached."],
      ["web_research_off", "Web search is off on this server."],
      ["turn_stopped", "This conversation turn is no longer active."],
      ["approval_required", "That tool is not available on this turn."],
    ] as const) {
      const { begin, calls, tools, logs } = setup({ error: { code, message: "private body" } }, 409);
      begin();
      const result = await tools.get("ocw_web_search")!.execute("t2", { queries: ["Clara"] });
      expect(result.content).toEqual([{ type: "text", text }]);
      expect(result.details).toMatchObject({ ok: false });
      expect(calls).toHaveLength(1);
      expect(logs.join(" ")).not.toMatch(/private body|Clara/u);
    }
  });

  it("ocw_web_read passes targets and question and returns the block, without counting the read locally", async () => {
    const { begin, calls, tools, guard } = setup({ block, pages: [], morePassages: 0 });
    begin();
    const params = { targets: ["S1", "https://example.org/page"], question: "What happened?" };
    const result = await tools.get("ocw_web_read")!.execute("t3", params);
    expect(result.content).toEqual([{ type: "text", text: block }]);
    expect(calls).toEqual([{ path: "/agent-channel/v1/web/read", body: { eventId, agentId, ...params } }]);
    expect(guard.findTurn(ctx)).toMatchObject({ calls: 0, webCalls: 0, tainted: false });
  });

  it("refuses calls outside the offered turn, extra ids, credentials and malformed targets before HTTP", async () => {
    const { begin, calls, tools } = setup();
    const read = tools.get("ocw_web_read")!;
    expect((await read.execute("t", { targets: ["S1"] })).details).toMatchObject({ code: "no_turn" });
    begin({ tools: ["ocw_web_search"] });
    expect((await read.execute("t", { targets: ["S1"] })).details).toMatchObject({ code: "not_in_turn" });
    begin();
    for (const params of [
      { eventId, targets: ["S1"] },
      { agentId, targets: ["S1"] },
      { taskId: eventId, targets: ["S1"] },
      { targets: ["S0"] },
      { targets: ["S1", "S2", "S3", "S4"] },
      { targets: ["https://user:pass@example.org"] },
    ]) {
      expect((await read.execute("t", params)).details).toMatchObject({ code: "bad_params" });
    }
    expect(calls).toHaveLength(0);
  });

  it("a response with no block is never relayed or retried", async () => {
    const { begin, calls, tools } = setup({ text: "private body" });
    begin();
    const result = await tools.get("ocw_web_search")!.execute("t", { queries: ["Clara"] });
    expect(result.details).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain("private body");
    expect(calls).toHaveLength(1);
  });
});
