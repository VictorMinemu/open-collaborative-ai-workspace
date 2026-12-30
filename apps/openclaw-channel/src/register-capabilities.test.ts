import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentChannelToolCallRequest, TurnContext } from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import { CHAT_OPEN_TOOL } from "./chat-open-tool.js";
import { registerCapabilities } from "./register-capabilities.js";
import { registerFull } from "./register-full.js";
import { loadRegistry, type PluginEntry } from "./testing/openclaw-host.js";
import { createToolGuard, TOOL_GATE_PRIORITY, TOOL_PIN_PRIORITY } from "./tool-guard.js";

vi.mock(
  "openclaw/plugin-sdk/channel-core",
  async () => (await import("./testing/openclaw-host.js")).channelCoreModule,
);

const { default: entry } = (await import("./index.js")) as unknown as { default: PluginEntry };
const manifest = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "..", "openclaw.plugin.json"), "utf8"),
) as { id: string; contracts?: { tools?: string[] } };

describe("registerCapabilities", () => {
  it("logs once per mode where the gate and the 07.5 params pin are wired, with their priorities (real-cell smoke)", () => {
    const info = vi.fn();
    const api = { registrationMode: "discovery-log-test", on: vi.fn(), logger: { info } };
    const guard = createToolGuard({ client: () => null });
    registerCapabilities(api as never, guard);
    registerCapabilities(api as never, guard);
    expect(info.mock.calls).toEqual([
      [
        `[ocw] tool gate registered (discovery-log-test registry; gate priority ${TOOL_GATE_PRIORITY}, params pin priority ${TOOL_PIN_PRIORITY})`,
      ],
    ]);
  });
});

describe("ocw_chat_open in both plugin modes (07.23 D-03): personal bots open a chat with their owner; the API decides", () => {
  const SESSION = "agent:ocw-a1:ocw:direct:dm-1";
  const ctx = { sessionKey: SESSION, agentId: "ocw-a1", runId: "run-1" };
  const SIDE = { untrustedOutput: false, sideEffecting: true };
  const params = { title: "Q1 launch plan", message: "Here is the plan." };
  const turn = (tools: string[]): TurnContext => ({
    tools,
    toolFlags: { ocw_agent_card: SIDE, [CHAT_OPEN_TOOL]: SIDE },
    memory: [],
    now: null,
    maxToolCalls: 8,
    maxWebCalls: 5,
  });

  it("the manifest declares it once and the real entry registers it in the full and tool-discovery registries", () => {
    expect(manifest.contracts?.tools?.filter((t) => t === CHAT_OPEN_TOOL)).toEqual([CHAT_OPEN_TOOL]);
    for (const mode of ["full", "tool-discovery"] as const) {
      const names = loadRegistry(entry, manifest, { mode }).tools.flatMap((t) => t.names);
      expect(
        names.filter((n) => n === CHAT_OPEN_TOOL),
        mode,
      ).toEqual([CHAT_OPEN_TOOL]);
    }
    // registerFull registers it right after its 07.17 sibling.
    const tools: string[] = [];
    registerFull(
      { on: () => {}, registerTool: (_f: unknown, o: { name: string }) => tools.push(o.name) } as never,
      createToolGuard({ client: () => null }),
    );
    expect(
      tools.slice(tools.indexOf("ocw_conversation_open"), tools.indexOf("ocw_conversation_open") + 2),
    ).toEqual(["ocw_conversation_open", CHAT_OPEN_TOOL]);
  });

  it("the gate registerCapabilities wires (every registry a turn runs in) blocks it on a turn that does not offer it and lets an offered call through to its route, never /tool-calls", async () => {
    const hooks: Array<{ name: string; handler: (e: unknown, c: unknown) => unknown }> = [];
    const api = {
      registrationMode: "discovery",
      on: (name: string, handler: (e: unknown, c: unknown) => unknown) => hooks.push({ name, handler }),
    };
    const requests: AgentChannelToolCallRequest[] = [];
    const client = {
      authorizeToolCall: async (req: AgentChannelToolCallRequest) => {
        requests.push(req);
        return { allowed: true, callId: "c1" };
      },
    } as unknown as AgentChannelClient;
    const guard = createToolGuard({ client: () => client });
    registerCapabilities(api as never, guard);
    const gate = hooks.find((h) => h.name === "before_tool_call")?.handler;
    if (!gate) throw new Error("no gate");
    const call = { toolName: CHAT_OPEN_TOOL, params, toolCallId: "tc-1" };
    guard.beginTurn(SESSION, { eventId: "evt-1", agentId: "a1", turn: turn(["ocw_agent_card"]) });
    expect(await gate(call, ctx)).toMatchObject({
      block: true,
      blockReason: `Tool ${CHAT_OPEN_TOOL} is not allowed on this turn.`,
    });
    guard.beginTurn(SESSION, {
      eventId: "evt-2",
      agentId: "a1",
      turn: turn(["ocw_agent_card", CHAT_OPEN_TOOL]),
    });
    expect(await gate(call, ctx)).toBeUndefined();
    expect(requests).toEqual([]);
    guard.endTurn(SESSION);
    expect(await gate(call, ctx)).toMatchObject({ block: true });
  });
});

describe("the five 07.24 tools in both plugin modes (D-10, D-05, D-19, D-31): ask, notice and the three reminder tools; the API decides", () => {
  const TOOLS_0724 = [
    "ocw_ask",
    "ocw_notice",
    "ocw_reminder_create",
    "ocw_reminder_list",
    "ocw_reminder_cancel",
  ] as const;

  it("the manifest declares each once and the real entry registers each in the full and tool-discovery registries", () => {
    for (const name of TOOLS_0724) {
      expect(
        manifest.contracts?.tools?.filter((t) => t === name),
        name,
      ).toEqual([name]);
    }
    for (const mode of ["full", "tool-discovery"] as const) {
      const names = loadRegistry(entry, manifest, { mode }).tools.flatMap((t) => t.names);
      for (const name of TOOLS_0724) {
        expect(
          names.filter((n) => n === name),
          `${mode} ${name}`,
        ).toEqual([name]);
      }
    }
    // registerFull registers them together, right after ocw_chat_open (the manifest's order); 07.25's ocw_file_send
    // sits right after ocw_notice, 07.26's three bootstrap tools right after it, 07.27's ocw_skill_draft after them and
    // 07.41's ocw_connect and ocw_connections after that.
    const tools: string[] = [];
    registerFull(
      { on: () => {}, registerTool: (_f: unknown, o: { name: string }) => tools.push(o.name) } as never,
      createToolGuard({ client: () => null }),
    );
    const order = [
      CHAT_OPEN_TOOL,
      "ocw_ask",
      "ocw_react",
      "ocw_notice",
      "ocw_watch_report",
      "ocw_pulse_report",
      "ocw_pulse",
      "ocw_file_send",
      "ocw_profile_propose",
      "ocw_skill_read",
      "ocw_context_read",
      "ocw_whatsapp_read",
      "ocw_whatsapp_draft",
      "ocw_connector_find",
      "ocw_skill_draft",
      "ocw_connect",
      "ocw_connections",
      "ocw_api_draft",
      "ocw_skill_find",
      "ocw_delegate_bot",
      "ocw_app_draft",
      "ocw_app_query",
      "ocw_app_change",
      ...TOOLS_0724.slice(2),
    ];
    const at = tools.indexOf(CHAT_OPEN_TOOL);
    expect(tools.slice(at, at + order.length)).toEqual(order);
    const declared = manifest.contracts?.tools ?? [];
    const from = declared.indexOf(CHAT_OPEN_TOOL);
    expect(declared.slice(from, from + order.length)).toEqual(order);
  });
});

describe("ocw_file_send in both plugin modes (07.25 D-06, D-46): the API decides", () => {
  it("the manifest declares it once and the real entry registers it once in the full and tool-discovery registries", () => {
    expect(manifest.contracts?.tools?.filter((t) => t === "ocw_file_send")).toEqual(["ocw_file_send"]);
    for (const mode of ["full", "tool-discovery"] as const) {
      const names = loadRegistry(entry, manifest, { mode }).tools.flatMap((t) => t.names);
      expect(
        names.filter((n) => n === "ocw_file_send"),
        mode,
      ).toEqual(["ocw_file_send"]);
    }
  });
});
