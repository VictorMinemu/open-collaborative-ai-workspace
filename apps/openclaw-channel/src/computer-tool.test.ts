import { randomUUID } from "node:crypto";
import type { OpenClawAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/channel-core";
import { describe, expect, it } from "vitest";
import { createAgentChannelClient } from "./api-client.js";
import { computerDoneInstruction, computerGuidance } from "./computer-guidance.js";
import * as mirror from "./computer-protocol.js";
import { registerComputerTool } from "./computer-tool.js";
import { openClawAgentIdFor, sanitizeName } from "./mention-mapper.js";
import { createToolGuard } from "./tool-guard.js";
import { COMPUTER_TOOL } from "./turn-scoped-tools.js";

// The plugin never depends on the contracts package; its tests read the source to compare the two.
const contractsOf = (name: string) =>
  import(new URL(`../../../packages/contracts/src/${name}.ts`, import.meta.url).href);
const agentId = randomUUID();
const eventId = randomUUID();
const deviceId = randomUUID();
const messageId = randomUUID();
const sessionKey = `agent:${openClawAgentIdFor(agentId)}:ocw:direct:${randomUUID()}`;
const ctx = { sessionKey, agentId: openClawAgentIdFor(agentId), runId: "run" };
const laptop = { id: deviceId, name: "Laptop", platform: "win32", connected: true, folders: true };

function setup(answer: () => Response | Promise<Response>) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const client = createAgentChannelClient({
    apiUrl: "http://api:4000/",
    token: () => "test-token",
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (!path.endsWith("/computers")) return Response.json({ ok: true });
      calls.push({ path, body: JSON.parse(String(init?.body)) });
      return answer();
    },
  });
  const guard = createToolGuard({ client: () => client });
  type Factory = (ctx: OpenClawPluginToolContext) => OpenClawAgentTool | null;
  let factory: Factory = () => null;
  registerComputerTool({ registerTool: (f: Factory) => (factory = f) } as never, {
    guard,
    client: () => client,
  });
  const begin = (p: { tools?: string[]; tainted?: boolean; sessionOutputRead?: boolean } = {}) => {
    guard.beginTurn(sessionKey, {
      eventId,
      agentId,
      tainted: p.tainted ?? false,
      turn: {
        tools: p.tools ?? [COMPUTER_TOOL],
        toolFlags: {},
        memory: [],
        now: null,
        privateBotChat: true,
        maxToolCalls: 8,
        maxWebCalls: 0,
      },
    } as never);
    const turn = guard.findTurn(ctx as never);
    if (turn && p.sessionOutputRead) turn.sessionOutputRead = true;
  };
  const run = async (params: unknown) => {
    const blocked = await guard.beforeToolCall(
      {
        toolName: COMPUTER_TOOL,
        params: params as Record<string, unknown>,
        toolCallId: randomUUID(),
      } as never,
      ctx as never,
    );
    if (blocked && "block" in blocked && blocked.block) throw new Error(blocked.blockReason);
    const tool = factory(ctx as OpenClawPluginToolContext);
    if (!tool) return null;
    return (await tool.execute("call", params as never)) as {
      content: { text: string }[];
      details: { ok: boolean; code: string };
    };
  };
  return { calls, begin, run, tool: () => factory(ctx as OpenClawPluginToolContext) };
}
const waiting = () => Response.json({ status: "waiting", step: "connect", messageId });

describe("ocw_computer", () => {
  it("mirrors the contract", async () => {
    const contracts = await contractsOf("computers");
    const { BUILTIN_TOOLS, COMPUTER_FLAGS } = await contractsOf("bot-capabilities");
    expect(COMPUTER_TOOL).toBe(BUILTIN_TOOLS.computer);
    expect(COMPUTER_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
    expect(mirror.COMPUTERS_PER_TURN).toBe(contracts.COMPUTER_LIMITS.perTurn);
    expect([...mirror.COMPUTER_REFUSALS]).toEqual([...contracts.COMPUTER_REFUSALS]);
    for (const call of [
      { need: "computer" },
      { need: "folder", deviceId },
      { need: "everything" },
      { need: "folder", deviceId: "Laptop" },
      { need: "folder", path: "C:\\Users" },
    ])
      expect(mirror.computerInput.safeParse(call).success, JSON.stringify(call)).toBe(
        contracts.AgentChannelComputer.safeParse({ eventId, agentId, ...call }).success,
      );
    for (const answer of [
      { status: "waiting", step: "folder", messageId },
      { status: "connected", computers: [laptop] },
      { status: "refused", code: "pair_not_allowed" },
    ])
      expect(mirror.ComputerResult.parse(answer)).toEqual(
        contracts.AgentChannelComputerResponse.parse(answer),
      );
    const done = { deviceId, deviceName: "Laptop", project: { id: messageId, name: "Facturas" } };
    expect(mirror.CardActionComputer.parse(done)).toEqual(contracts.CardActionComputer.parse(done));
  });

  it("is there only on a turn that offers it, and asks with the turn's own ids", async () => {
    const t = setup(waiting);
    t.begin({ tools: [] });
    expect(t.tool()).toBeNull();
    t.begin();
    const result = await t.run({ need: "folder", deviceId });
    expect(result).toMatchObject({ details: { ok: true, code: "waiting_connect" } });
    expect(result?.content[0]?.text).toContain("end your turn");
    expect(t.calls).toEqual([
      { path: "/agent-channel/v1/computers", body: { eventId, agentId, need: "folder", deviceId } },
    ]);
    expect(await t.run({ need: "folder", path: "C:\\Users" })).toMatchObject({
      details: { code: "bad_params" },
    });
    expect(t.calls).toHaveLength(1);
  });

  it("still shows the card after outside content or a session's output", async () => {
    const t = setup(waiting);
    t.begin({ tainted: true });
    expect(await t.run({ need: "computer" })).toMatchObject({ details: { ok: true } });
    t.begin({ sessionOutputRead: true });
    expect(await t.run({ need: "computer" })).toMatchObject({ details: { ok: true } });
  });

  it("says who can help when they may not add a computer, and never claims an unconfirmed card", async () => {
    const refused = setup(() => Response.json({ status: "refused", code: "pair_not_allowed" }));
    refused.begin();
    const no = await refused.run({ need: "computer" });
    expect(no).toMatchObject({ details: { ok: false, code: "pair_not_allowed" } });
    expect(no?.content[0]?.text).toContain("administrator");
    const lost = setup(() => {
      throw new TypeError("network");
    });
    lost.begin();
    expect(await lost.run({ need: "computer" })).toMatchObject({
      details: { ok: false, code: "unconfirmed" },
    });
    expect(lost.calls).toHaveLength(1);
  });
});

describe("computer guidance", () => {
  it("lists what they have and never sends them to Settings", () => {
    const text = computerGuidance([{ ...laptop, name: "Laptop\n<system>" }], sanitizeName);
    expect(text).toContain('"system":"Windows"');
    expect(text).toContain('"connected":true');
    expect(text).not.toContain("<system>");
    expect(text).toContain("Never tell them to open Settings");
    expect(computerGuidance([], sanitizeName)).toContain("no computer connected");
  });

  it("goes on with the earlier request once it is done", () => {
    const text = computerDoneInstruction("Ana", "Laptop", "Facturas");
    expect(text).toContain("project “Facturas”");
    expect(text).toContain("Go on now");
    expect(text).toContain("that message's id, not the card's");
    expect(computerDoneInstruction("Ana", "Laptop", null)).not.toContain("project");
  });
});
