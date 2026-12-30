/** `ocw_pulse` (ADR-0198): the person's own Pulse, read and reduced by talking. The API decides what is less. */
import { randomUUID } from "node:crypto";
import type { OpenClawAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/channel-core";
import { expect, it } from "vitest";
import * as mirror from "./agent-channel-protocol.js";
import { createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { registerPulseTool } from "./pulse-tool.js";
import { createToolGuard } from "./tool-guard.js";

const TOOL = "ocw_pulse";
const agentId = randomUUID();
const eventId = randomUUID();
const matterId = randomUUID();
const sessionKey = `agent:${openClawAgentIdFor(agentId)}:ocw:direct:${randomUUID()}`;
const ctx = { sessionKey, agentId: openClawAgentIdFor(agentId), runId: "run" };
const settings = {
  state: "on",
  when: "Monday to Friday, 09:00–17:00 (Europe/Madrid), up to 5 messages a day",
  pausedUntil: null,
};
const read = (outside: boolean) => ({
  ok: true,
  action: "read",
  pulse: {
    ...settings,
    matters: [{ id: matterId, what: "The offer to Ana", why: null, lookAgainAt: null }],
    messages: [{ at: "2027-01-04T09:00:00.000Z", text: "Ana answered.", draft: "left_out", fate: "read" }],
  },
  outside,
});
const reduced = { ok: true, action: "less", pulse: { ...settings, pausedUntil: "2027-01-05" } };

function setup(answer: () => Response) {
  const calls: unknown[] = [];
  const client = createAgentChannelClient({
    apiUrl: "http://api:4000/",
    token: () => "test-token",
    fetch: async (url, init) => {
      if (!new URL(String(url)).pathname.endsWith("/pulse")) return Response.json({ ok: true });
      calls.push(JSON.parse(String(init?.body)));
      return answer();
    },
  });
  const guard = createToolGuard({ client: () => client });
  type Factory = (ctx: OpenClawPluginToolContext) => OpenClawAgentTool | null;
  const factories = new Map<string, Factory>();
  registerPulseTool(
    { registerTool: (f: Factory, o: { name: string }) => factories.set(o.name, f) } as never,
    {
      guard,
      client: () => client,
    },
  );
  const begin = (tools = [TOOL], tainted = false) =>
    guard.beginTurn(sessionKey, {
      eventId,
      agentId,
      tainted,
      turn: {
        tools,
        privateBotChat: true,
        toolFlags: {},
        maxToolCalls: 6,
        maxWebCalls: 0,
        memory: [],
        now: null,
      },
    });
  const tool = () => factories.get(TOOL)?.(ctx);
  const run = async (args: object) => {
    const out = await tool()?.execute(randomUUID(), args as never);
    if (!out) throw new Error("the tool is not offered");
    return { text: (out.content[0] as { text: string }).text, details: out.details as object };
  };
  const gate = (params: Record<string, unknown>) =>
    guard.beforeToolCall({ toolName: TOOL, params, toolCallId: "test" }, ctx);
  return { begin, calls, guard, run, gate, tool };
}

it("reduces at once, also in a turn that read outside content or a session, with only what the person said", async () => {
  const t = setup(() => Response.json(reduced));
  t.begin([TOOL], true);
  const turn = t.guard.findTurn(ctx);
  if (!turn) throw new Error("no turn");
  turn.sessionOutputRead = true;
  // Models fill what they do not use.
  const args = { action: "less", pauseUntil: "2027-01-05", stop: false, messagesPerDay: null, close: [] };
  expect(await t.gate(args)).toBeUndefined();
  const out = await t.run(args);
  expect(out.details).toEqual({ ok: true });
  expect(out.text).toContain("2027-01-05");
  expect(t.calls).toEqual([{ eventId, agentId, action: "less", less: { pauseUntil: "2027-01-05" } }]);
});

it("marks the turn when a read carries other people's words, and only then", async () => {
  let outside = false;
  const t = setup(() => Response.json(read(outside)));
  t.begin();
  const { text } = await t.run({ action: "read" });
  expect(text).toContain(matterId);
  expect(text).toContain("They have it in the chat of Pulse");
  expect(t.guard.findTurn(ctx)?.tainted).toBe(false);
  outside = true;
  expect((await t.run({ action: "read" })).text).toContain("Other people's words");
  expect(t.guard.findTurn(ctx)?.tainted).toBe(true);
});

it("passes on why something is not less, and never sends a call without a change", async () => {
  const t = setup(() => Response.json({ ok: false, code: "not_less", sentence: "This tool only reduces." }));
  t.begin();
  for (const bad of [{}, { action: "less" }, { action: "less", stop: false }, { action: "more" }])
    expect((await t.run(bad)).details, JSON.stringify(bad)).toEqual({ ok: false, code: "bad_params" });
  expect(t.calls).toEqual([]);
  expect(await t.run({ action: "less", messagesPerDay: 9 })).toEqual({
    text: "This tool only reduces.",
    details: { ok: false, code: "not_less" },
  });
});

it("never claims a change that was not confirmed, and is gone on a turn without it", async () => {
  const t = setup(() => new Response("bad gateway", { status: 502 }));
  t.begin();
  const out = await t.run({ action: "less", stop: true });
  expect(out.details).toEqual({ ok: false, code: "unconfirmed" });
  expect(t.calls).toHaveLength(1);
  t.begin(["ocw_settings"]);
  expect(t.tool()).toBeNull();
});

it("mirrors the contracts: name, flags, words, calls and answers", async () => {
  const contracts = (file: string) =>
    import(new URL(`../../../packages/contracts/src/${file}.ts`, import.meta.url).href);
  const [own, caps] = await Promise.all(["pulse-own", "bot-capabilities"].map(contracts));
  expect(TOOL).toBe(caps.BUILTIN_TOOLS.pulse);
  expect(mirror.PULSE_OWN_FLAGS).toEqual(own.PULSE_OWN_FLAGS);
  expect(mirror.PULSE_OWN_TOOL_DESCRIPTION).toBe(own.PULSE_OWN_TOOL_DESCRIPTION);
  for (const less of [
    {},
    { stop: true },
    { stop: false },
    { pauseUntil: "2027-01-05" },
    { pauseUntil: "tomorrow" },
    { messagesPerDay: 0 },
    { messagesPerDay: 10 },
    { messagesPerDay: 11 },
    { days: [1, 2], start: "10:00", end: "14:00" },
    { days: [7] },
    { start: "25:00" },
    { close: [matterId] },
    { close: ["the offer"] },
    { timeZone: "Europe/Madrid" },
  ])
    expect(mirror.PulseLess.safeParse(less).success, JSON.stringify(less)).toBe(
      own.PulseLess.safeParse(less).success,
    );
  for (const reply of [
    read(true),
    reduced,
    ...own.PulseOwnRefusal.options.map((code: string) => ({
      ok: false,
      code,
      sentence: own.PULSE_OWN_SENTENCES[code],
    })),
  ])
    expect(mirror.AgentChannelPulseResponse.parse(reply)).toEqual(own.AgentChannelPulseResponse.parse(reply));
});
