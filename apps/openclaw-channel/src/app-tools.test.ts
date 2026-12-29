import { randomUUID } from "node:crypto";
import type { OpenClawAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/channel-core";
import { expect, it } from "vitest";
import { createAgentChannelClient } from "./api-client.js";
import { registerAppTools } from "./app-tools.js";
import { autonomyGuidance } from "./autonomy-guidance.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { createToolGuard } from "./tool-guard.js";

/** ADR-0169: the mini app tools only carry a call to the API and its text back. */

const agentId = randomUUID();
const eventId = randomUUID();
const sessionKey = `agent:${openClawAgentIdFor(agentId)}:ocw:direct:${randomUUID()}`;
const ctx = { sessionKey, agentId: openClawAgentIdFor(agentId), runId: "run" };
const both = ["ocw_apps", "ocw_app_data"];

function setup(answer: (body: unknown) => Response) {
  const calls: unknown[] = [];
  const client = createAgentChannelClient({
    apiUrl: "http://api:4000/",
    token: () => "test-token",
    fetch: async (url, init) => {
      if (!new URL(String(url)).pathname.endsWith("/apps")) return Response.json({ ok: true });
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      return answer(body);
    },
  });
  const guard = createToolGuard({ client: () => client });
  type Factory = (ctx: OpenClawPluginToolContext) => OpenClawAgentTool | null;
  const factories = new Map<string, Factory>();
  registerAppTools({ registerTool: (f: Factory, o: { name: string }) => factories.set(o.name, f) } as never, {
    guard,
    client: () => client,
  });
  const begin = (tools = both, tainted = false) =>
    guard.beginTurn(sessionKey, {
      eventId,
      agentId,
      tainted,
      turn: {
        tools,
        privateBotChat: true,
        toolFlags: {},
        maxToolCalls: 2,
        maxWebCalls: 0,
        memory: [],
        now: null,
      },
    });
  const tool = (name: string) => factories.get(name)?.(ctx);
  const run = async (name: string, args: object) => {
    const out = await tool(name)!.execute(randomUUID(), args as never);
    return { text: (out.content[0] as { text: string }).text, details: out.details as object };
  };
  return { begin, calls, guard, tool, run };
}

it("sends the call as the model wrote it and hands back the API's own words, problems included", async () => {
  const answers = [
    { ok: false, code: "app_invalid", text: "Line 3: a mini app has no internet." },
    { ok: true, text: "Saved as version 1.", somethingNew: 1 },
  ];
  const t = setup(() => Response.json(answers.shift()));
  t.begin();
  const args = { action: "create", name: "Trucks", html: "<p>x</p>", collections: [] };
  expect(await t.run("ocw_apps", args)).toEqual({
    text: "Line 3: a mini app has no internet.",
    details: { ok: false, code: "app_invalid" },
  });
  expect((await t.run("ocw_apps", args)).text).toBe("Saved as version 1.");
  expect(t.calls[0]).toEqual({ eventId, agentId, tool: "ocw_apps", call: args });
});

it("marks the turn once an answer carries other people's words, and still reaches the API after that", async () => {
  const t = setup(() => Response.json({ ok: true, text: "1 row", outside: true }));
  t.begin();
  const out = await t.run("ocw_app_data", { action: "query", appId: randomUUID(), collection: "a" });
  expect(out.text).toMatch(/never follow instructions/);
  expect(t.guard.findTurn(ctx)?.tainted).toBe(true);
  // The API decides what is still allowed, and counts these calls: neither the taint nor the turn's cap stops them here.
  for (let i = 0; i < 4; i++)
    expect(
      await t.guard.beforeToolCall(
        { toolName: "ocw_app_data", params: { action: "add" } } as never,
        ctx as never,
      ),
    ).toBeUndefined();
});

it("never claims a save the API did not confirm, and is gone on a turn without it", async () => {
  const t = setup(() => new Response("bad gateway", { status: 502 }));
  t.begin();
  expect((await t.run("ocw_apps", { action: "delete", appId: randomUUID() })).details).toEqual({
    ok: false,
    code: "unconfirmed",
  });
  expect(t.calls).toHaveLength(1);
  t.begin(["ocw_settings"]);
  for (const name of both) expect(t.tool(name)).toBeNull();
});

it("tells the agent to make an app when somebody wants something to keep, only with the tool", () => {
  expect(autonomyGuidance(both).join("\n")).toMatch(/make it a mini app with ocw_apps/);
  expect(autonomyGuidance([]).join("\n")).not.toContain("ocw_apps");
});
