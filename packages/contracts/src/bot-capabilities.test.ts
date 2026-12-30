import { describe, expect, it } from "vitest";
import {
  AgentChannelEventTypes,
  AgentChannelMemorySave,
  AgentChannelToolCallRequest,
  AgentMentionEvent,
  AgentTaskEvent,
  API_DRAFT_FLAGS,
  API_DRAFT_TOOL_DESCRIPTION,
  ASK_FLAGS,
  ASK_NOTICE_REMINDER_TOOL_NAMES,
  ASK_TOOL_DESCRIPTION,
  ATTACHMENT_READ_FLAGS,
  ATTACHMENT_READ_LIMITS,
  AUTOMATION_MANAGE_FLAGS,
  activityForTool,
  BACKGROUND_TOOLS,
  BOOTSTRAP_TOOL_NAMES,
  BOT_CONVERSATION_LIMITS,
  BotCapabilities,
  BotCapabilityView,
  BotPolicy,
  BotPolicyView,
  BROWSER_TOOL_NAMES,
  BUILTIN_TOOLS,
  BuiltinCapability,
  CellAgent,
  CellConfigChangedEvent,
  CellSnapshot,
  CHAT_OPEN_FLAGS,
  CHAT_OPEN_TOOL_DESCRIPTION,
  CONFINED_TOOL_FLAGS,
  CONNECT_FLAGS,
  CONNECTIONS_FLAGS,
  CONNECTOR_FIND_FLAGS,
  CONVERSATION_OPEN_FLAGS,
  DANGEROUS_TOOL_NAMES,
  DEFAULT_BOT_POLICY,
  DEFAULT_CAPABILITIES,
  FILE_SEND_FLAGS,
  HR_TOOL_FLAGS,
  HR_TOOL_NAMES,
  isApprovableTool,
  isConnectorLogicalTool,
  isDangerousToolName,
  isProxyConnectorToolName,
  MAX_SANDBOX_CALLS_PER_TURN,
  MEMORY_LIMITS,
  NOTICE_FLAGS,
  NOTICE_TOOL_DESCRIPTION,
  openClawToolCount,
  PERSONAL_WORK_TOOL_NAMES,
  PROFILE_PROPOSE_FLAGS,
  REMINDER_CANCEL_FLAGS,
  REMINDER_CREATE_FLAGS,
  REMINDER_LIST_FLAGS,
  REMINDER_TOOL_DESCRIPTIONS,
  RESEARCH_TOOL_NAMES,
  SANDBOX_REFUSED_TOOL_NAMES,
  SANDBOX_TOOL_NAMES,
  SEARCH_TOOL_NAMES,
  SKILL_DRAFT_FLAGS,
  SKILL_FIND_FLAGS,
  SKILL_READ_FLAGS,
  TASK_TOOL_FLAGS,
  TASK_TOOL_NAMES,
  ToolPattern,
  TURN_ATTACHMENT_NOTES,
  TURN_CATALOG_TOOLS_MAX,
  TURN_INVOKED_SKILL_BYTES,
  TURN_PERSON_CONTEXT_BYTES,
  TURN_PLATFORM_RESERVE,
  TURN_SKILLS_LISTED_MAX,
  TURN_TOOLS_MAX,
  TurnAttachment,
  TurnContext,
  TurnImportReview,
  TurnInvokedSkill,
  TurnMemoryFile,
  TurnOnboardingBlock,
  TurnPersonContext,
  TurnSkillSummary,
  UpdateBotCapabilitiesRequest,
  UpdateBotPolicyRequest,
  WHATSAPP_DRAFT_FLAGS,
  WHATSAPP_DRAFT_TOOL_DESCRIPTION,
  WHATSAPP_READ_FLAGS,
  WHATSAPP_READ_TOOL_DESCRIPTION,
  WORK_PROJECT_TOOL_NAMES,
  WORK_SESSION_FILE_TOOL_FLAGS,
  WORK_SESSION_FILE_TOOL_NAMES,
  WORK_SESSION_TOOL_FLAGS,
  WORK_SESSION_TOOL_NAMES,
  WORK_STATUS_FLAGS,
} from "./index";
import { MINI_APP_TOOL_NAMES } from "./mini-app-tools";

it("offers a guarded drafting tool with untrusted results and a visible card action", () => {
  expect(BUILTIN_TOOLS.apiDraft).toBe("ocw_api_draft");
  expect(API_DRAFT_FLAGS).toEqual({ untrustedOutput: true, sideEffecting: true });
  expect(API_DRAFT_TOOL_DESCRIPTION.length).toBeLessThanOrEqual(1024);
  for (const word of ["request", "ocw_connect", "has_api", "index", "include", "host", "path", "card"])
    expect(API_DRAFT_TOOL_DESCRIPTION).toContain(word);
  expect(DANGEROUS_TOOL_NAMES).not.toContain("ocw_api_draft");
  expect(isDangerousToolName("ocw_api_draft")).toBe(false);
  expect(isDangerousToolName("ocw_api_draft", "sandbox")).toBe(false);
  expect(activityForTool("ocw_api_draft")).toEqual({ verb: "posted_card", target: "a connection draft" });
});
const expectedReserve = new Set([
  ...PERSONAL_WORK_TOOL_NAMES,
  ...MINI_APP_TOOL_NAMES,
  ...BACKGROUND_TOOLS,
  BUILTIN_TOOLS.localFolder,
  ...SANDBOX_TOOL_NAMES,
  ...BROWSER_TOOL_NAMES,
  ...WORK_SESSION_TOOL_NAMES,
  ...WORK_PROJECT_TOOL_NAMES,
  ...TASK_TOOL_NAMES,
  ...ASK_NOTICE_REMINDER_TOOL_NAMES,
  ...BOOTSTRAP_TOOL_NAMES,
  ...SEARCH_TOOL_NAMES,
  ...RESEARCH_TOOL_NAMES,
  BUILTIN_TOOLS.attachmentRead,
  BUILTIN_TOOLS.consultAgent,
  BUILTIN_TOOLS.conversationOpen,
  BUILTIN_TOOLS.fileSend,
  BUILTIN_TOOLS.react,
  BUILTIN_TOOLS.contextRead,
  BUILTIN_TOOLS.teammate,
  BUILTIN_TOOLS.computer,
  BUILTIN_TOOLS.delegateBot,
  // Phase 34 (D-03): the two personal WhatsApp tools.
  BUILTIN_TOOLS.whatsappRead,
  BUILTIN_TOOLS.whatsappDraft,
]).size;
it("reserves private work tools without making changes eligible for reusable approvals", () => {
  expect(PERSONAL_WORK_TOOL_NAMES).toEqual([
    "ocw_automation_manage",
    "ocw_work_status",
    "ocw_work_zone_read",
    "ocw_work_zone_control",
    "ocw_approval_answer",
    "ocw_settings",
    "ocw_apps",
    "ocw_app_data",
  ]);
  expect(AUTOMATION_MANAGE_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
  expect(WORK_STATUS_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: false });
  for (const name of PERSONAL_WORK_TOOL_NAMES) {
    expect(isApprovableTool(name)).toBe(false);
    expect(isDangerousToolName(name)).toBe(false);
    expect(activityForTool(name).target).not.toBe("a tool");
  }
});

it("reserves only a proposed change, outside reusable approvals", () => {
  expect(BUILTIN_TOOLS.delegateBot).toBe("ocw_delegate_bot");
  expect(isApprovableTool(BUILTIN_TOOLS.delegateBot)).toBe(false);
  expect(ToolPattern.safeParse(BUILTIN_TOOLS.delegateBot).success).toBe(true);
  expect(ToolPattern.safeParse("ocw_delegate_bots").success).toBe(false);
});
const ID = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const ID2 = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
const NOW = "2026-10-05T10:00:00.000Z";

const mentionEvent = {
  eventId: ID,
  seq: 1,
  type: "agent.mention.v1",
  organizationId: ID,
  cellId: ID,
  agent: { id: ID2, handle: "sams-assistant", displayName: "Sam's assistant" },
  conversation: { id: ID, kind: "dm", name: null },
  thread: { rootMessageId: ID },
  message: {
    id: ID,
    text: "hello",
    createdAt: NOW,
    author: { kind: "user", id: ID, displayName: "Sam" },
    mentions: [],
  },
  threadHistory: [],
  roster: [],
};

const turn = {
  tools: ["web_search", "web_fetch", "ocw_memory_save"],
  toolFlags: {
    web_search: { untrustedOutput: true, sideEffecting: false },
    ocw_memory_save: { untrustedOutput: false, sideEffecting: true },
  },
  memory: [{ id: ID, text: "Prefers short answers", createdAt: NOW }],
  now: { iso: NOW, timeZone: "Europe/Madrid", local: "Monday 5 October 2026 at 12:00" },
  maxToolCalls: 8,
  maxWebCalls: 5,
};

describe("capability defaults (D-06)", () => {
  it("personal bots remember by default, team bots do not", () => {
    expect(DEFAULT_CAPABILITIES.personal.memory).toBe(true);
    expect(DEFAULT_CAPABILITIES.team.memory).toBe(false);
    expect(DEFAULT_CAPABILITIES.personal).toEqual({
      internet: false,
      memory: true,
      dateTime: true,
      replyMode: "mentions",
      dailyLimit: 30,
      sandbox: false,
      browser: false,
      longTasks: true,
    });
    expect(DEFAULT_CAPABILITIES.team).toEqual({
      internet: false,
      memory: false,
      dateTime: true,
      replyMode: "mentions",
      dailyLimit: 100,
      sandbox: false,
      browser: false,
      longTasks: true,
    });
  });

  it("the default org policy allows everything with DuckDuckGo, 3 personal bots and 100 turns", () => {
    expect(DEFAULT_BOT_POLICY.searchProvider).toBe("duckduckgo");
    expect(DEFAULT_BOT_POLICY.maxPersonalBotsPerUser).toBe(3);
    expect(DEFAULT_BOT_POLICY.personalDailyLimitMax).toBe(100);
    expect(DEFAULT_BOT_POLICY.personalAllowedModels).toEqual([]);
    for (const entry of Object.values(DEFAULT_BOT_POLICY.capabilities)) {
      expect(entry).toEqual({ orgWide: true, personal: true });
    }
    expect(BotPolicy.parse({ ...DEFAULT_BOT_POLICY, updatedAt: null }).updatedAt).toBeNull();
  });
});

describe("update requests", () => {
  it("rejects a daily limit of 0 and accepts a partial update with tool grants", () => {
    expect(UpdateBotCapabilitiesRequest.safeParse({ dailyLimit: 0 }).success).toBe(false);
    expect(UpdateBotCapabilitiesRequest.safeParse({ dailyLimit: 10_001 }).success).toBe(false);
    const ok = UpdateBotCapabilitiesRequest.parse({
      internet: true,
      tools: [{ sourceKind: "mcp", sourceId: ID, tool: "m3f9a12c4__echo" }],
    });
    expect(ok.tools).toHaveLength(1);
    expect(UpdateBotCapabilitiesRequest.safeParse({ replyMode: "sometimes" }).success).toBe(false);
  });

  it("accepts large grant sets or one scoped source, never an ambiguous replacement", () => {
    const tools = Array.from({ length: 12001 }, (_, i) => ({
      sourceKind: "mcp",
      sourceId: ID,
      tool: `m3f9a12c4__t${i}`,
    }));
    const toolSelection = { sourceKind: "mcp", sourceId: ID, names: ["m3f9a12c4__OUTLOOK_SEND_EMAIL"] };
    expect(UpdateBotCapabilitiesRequest.safeParse({ tools }).success).toBe(true);
    expect(UpdateBotCapabilitiesRequest.safeParse({ toolSelection }).success).toBe(true);
    expect(UpdateBotCapabilitiesRequest.safeParse({ tools, toolSelection }).success).toBe(false);
    expect(
      UpdateBotCapabilitiesRequest.safeParse({ toolSelection: { ...toolSelection, names: [""] } }).success,
    ).toBe(false);
  });

  it("policy updates are partial and bounded", () => {
    expect(UpdateBotPolicyRequest.parse({}).searchProvider).toBeUndefined();
    expect(UpdateBotPolicyRequest.safeParse({ maxPersonalBotsPerUser: 21 }).success).toBe(false);
    expect(UpdateBotPolicyRequest.safeParse({ searchProvider: "brave" }).success).toBe(false);
  });
});

describe("the public list switch (07.41-12, R-02, D-04)", () => {
  it("members may add services from the public list by default", () => {
    expect(DEFAULT_BOT_POLICY.memberRegistryInstalls).toBe(true);
    expect(BotPolicy.parse({ ...DEFAULT_BOT_POLICY, updatedAt: null }).memberRegistryInstalls).toBe(true);
  });

  it("a policy update may carry only the switch, and only a boolean", () => {
    expect(UpdateBotPolicyRequest.parse({ memberRegistryInstalls: false })).toEqual({
      memberRegistryInstalls: false,
    });
    expect(UpdateBotPolicyRequest.parse({}).memberRegistryInstalls).toBeUndefined();
    expect(UpdateBotPolicyRequest.safeParse({ memberRegistryInstalls: "off" }).success).toBe(false);
  });

  it("the view carries the list's state and last update only: no address, error code or count", () => {
    const view = {
      ...DEFAULT_BOT_POLICY,
      updatedAt: null,
      availableSearchProviders: ["duckduckgo"],
      registryList: { state: "ok", lastOkAt: "2026-12-22T10:00:00.000Z" },
    };
    expect(BotPolicyView.parse(view).registryList).toEqual({
      state: "ok",
      lastOkAt: "2026-12-22T10:00:00.000Z",
    });
    for (const state of ["off", "never", "ok", "error"]) {
      expect(BotPolicyView.safeParse({ ...view, registryList: { state, lastOkAt: null } }).success).toBe(
        true,
      );
    }
    expect(
      BotPolicyView.safeParse({ ...view, registryList: { state: "busy", lastOkAt: null } }).success,
    ).toBe(false);
    for (const extra of [{ errorCode: "http_500" }, { servers: 12 }, { url: "https://registry.example" }]) {
      expect(
        BotPolicyView.safeParse({ ...view, registryList: { state: "error", lastOkAt: null, ...extra } })
          .success,
      ).toBe(false);
    }
    const { registryList: _r, ...withoutList } = view;
    expect(BotPolicyView.safeParse(withoutList).success).toBe(false);
  });
});

describe("bot conversations policy (quick 261113-id6): how long conversations are summarized", () => {
  it("defaults: lenient summaries without exact identifiers, 20 000 recent tokens kept, a fresh session on failure", () => {
    expect(DEFAULT_BOT_POLICY.conversations).toEqual({
      strictSummaries: false,
      keepIdentifiers: false,
      keepRecentTokens: 20_000,
      freshSessionOnFailure: true,
    });
    expect(BOT_CONVERSATION_LIMITS).toMatchObject({
      keepRecentTokensMin: 2_000,
      keepRecentTokensMax: 100_000,
      keepRecentTokensDefault: 20_000,
    });
    const { conversations: _c, ...without } = DEFAULT_BOT_POLICY;
    expect(BotPolicy.safeParse({ ...without, updatedAt: null }).success).toBe(false);
    expect(BotPolicy.safeParse({ ...DEFAULT_BOT_POLICY, updatedAt: null }).success).toBe(true);
  });

  it("policy updates take a partial conversations object within the bounds", () => {
    expect(UpdateBotPolicyRequest.parse({ conversations: { strictSummaries: true } }).conversations).toEqual({
      strictSummaries: true,
    });
    expect(
      UpdateBotPolicyRequest.parse({ conversations: { keepRecentTokens: 2_000 } }).conversations,
    ).toEqual({ keepRecentTokens: 2_000 });
    expect(
      UpdateBotPolicyRequest.parse({ conversations: { keepRecentTokens: 100_000 } }).conversations,
    ).toEqual({ keepRecentTokens: 100_000 });
    for (const conversations of [
      { keepRecentTokens: 1_999 },
      { keepRecentTokens: 100_001 },
      { keepRecentTokens: 2_500.5 },
      { strictSummaries: "yes" },
      { freshSessionOnFailure: null },
    ]) {
      expect(UpdateBotPolicyRequest.safeParse({ conversations }).success, JSON.stringify(conversations)).toBe(
        false,
      );
    }
  });

  it("the cell snapshot carries the conversations policy; an older snapshot without it reads the defaults", () => {
    const base = {
      protocolVersion: 1,
      cellId: ID,
      organizationId: ID,
      topic: `cell:${ID}`,
      lastSeq: 0,
      agents: [],
      providers: [],
    };
    expect(CellSnapshot.parse(base).conversations).toEqual(DEFAULT_BOT_POLICY.conversations);
    const conversations = {
      strictSummaries: true,
      keepIdentifiers: true,
      keepRecentTokens: 8_000,
      freshSessionOnFailure: false,
    };
    expect(CellSnapshot.parse({ ...base, conversations }).conversations).toEqual(conversations);
  });
});

describe("long tasks policy (07.17.1.1.2 D-04, PD-09)", () => {
  it("a stored bot without longTasks parses as on; a patch never resets it", () => {
    const stored = BotCapabilities.parse({
      internet: false,
      memory: true,
      dateTime: true,
      replyMode: "mentions",
      dailyLimit: 30,
    });
    expect(stored.longTasks).toBe(true);
    expect(BuiltinCapability.options).toContain("longTasks");
    const patch = UpdateBotCapabilitiesRequest.parse({ internet: true });
    expect("longTasks" in patch).toBe(false);
    expect(UpdateBotCapabilitiesRequest.parse({ longTasks: false }).longTasks).toBe(false);
  });

  it("the default policy allows long tasks with 40 turns, 8 hours and 10 running", () => {
    expect(DEFAULT_BOT_POLICY.capabilities.longTasks).toEqual({ orgWide: true, personal: true });
    expect(DEFAULT_BOT_POLICY.tasks).toEqual({ maxTurns: 40, maxHours: 8, maxRunning: 10 });
    const { tasks: _tasks, ...withoutTasks } = DEFAULT_BOT_POLICY;
    expect(BotPolicy.safeParse({ ...withoutTasks, updatedAt: null }).success).toBe(false);
    const { longTasks: _longTasks, ...capsWithout } = DEFAULT_BOT_POLICY.capabilities;
    expect(
      BotPolicy.safeParse({ ...DEFAULT_BOT_POLICY, capabilities: capsWithout, updatedAt: null }).success,
    ).toBe(false);
  });

  it("policy updates take a partial tasks object and the longTasks entry, within the bounds", () => {
    expect(UpdateBotPolicyRequest.parse({ tasks: { maxHours: 12 } }).tasks).toEqual({ maxHours: 12 });
    expect(
      UpdateBotPolicyRequest.parse({ capabilities: { longTasks: { orgWide: false, personal: false } } })
        .capabilities,
    ).toEqual({ longTasks: { orgWide: false, personal: false } });
    expect(UpdateBotPolicyRequest.parse({})).toEqual({});
    expect(UpdateBotPolicyRequest.parse({ tasks: { maxRunning: 0 } }).tasks).toEqual({ maxRunning: 0 });
    for (const tasks of [
      { maxTurns: 0 },
      { maxTurns: 201 },
      { maxTurns: 1.5 },
      { maxHours: 0 },
      { maxHours: 25 },
      { maxRunning: -1 },
      { maxRunning: 101 },
    ]) {
      expect(UpdateBotPolicyRequest.safeParse({ tasks }).success, JSON.stringify(tasks)).toBe(false);
    }
  });

  it("the capability view may carry effective.longTasks; older views without it parse", () => {
    const off = { enabled: false, effective: false, reason: null };
    const view = {
      agentId: ID,
      scope: "team",
      capabilities: DEFAULT_CAPABILITIES.team,
      effective: { internet: off, memory: off, dateTime: off, replyModeAll: off },
      tools: [],
      usage: { today: 0, limit: 100, resetsAt: NOW },
      dailyLimitMax: 10_000,
      viewerCan: [],
    };
    expect(BotCapabilityView.parse(view).effective.longTasks).toBeUndefined();
    const denied = { enabled: true, effective: false, reason: "org_policy" };
    expect(
      BotCapabilityView.parse({ ...view, effective: { ...view.effective, longTasks: denied } }).effective
        .longTasks,
    ).toEqual(denied);
  });
});

describe("private MCP operations", () => {
  it.each(["OUTLOOK_SEND_EMAIL", "sendMail", "messages.send", "GMAIL_SEND_EMAIL", "list_messages"])(
    "offers %s through the proxy only",
    (name) => {
      const logical = `m1234abcd__${name}`;
      expect(isProxyConnectorToolName(logical)).toBe(true);
      expect(isDangerousToolName(logical)).toBe(true);
      expect(isProxyConnectorToolName(name)).toBe(false);
    },
  );
  it.each([
    "send_mail",
    "m1234abcd__sessions_send",
    "m1234abcd__agents_send",
    "m1234abcd__exec_send",
    "m1234abcd__browser_message",
    "m1234abcd__gateway_send",
    "m1234abcd__delete_file",
  ])("refuses %s", (name) => {
    expect(isProxyConnectorToolName(name)).toBe(false);
  });
});

describe("dangerous tool names (D-08, Pitfall 3)", () => {
  it.each([
    "exec",
    "process",
    "write",
    "edit",
    "apply_patch",
    "browser",
    "canvas",
    "gateway",
    "nodes",
    "message",
    "x_search",
    "code_execution",
    "run_shell",
    "computer_use",
    "fs_write",
    "delete_file",
    "sessions_send",
    "group:runtime",
    "m3f9a12c4__exec",
    "runShell",
    "move_file",
    "send_email",
  ])("%s is dangerous", (name) => {
    expect(isDangerousToolName(name)).toBe(true);
  });

  it.each([
    "web_search",
    "web_fetch",
    "ocw_memory_save",
    "m3f9a12c4__echo",
    "m3f9a12c4__search",
    "m3f9a12c4__write_note",
    "lookup_customer",
  ])("%s is not dangerous", (name) => {
    expect(isDangerousToolName(name)).toBe(false);
  });

  it("the exact list never contains a wildcard or a built-in tool, and every built-in is safe", () => {
    expect(DANGEROUS_TOOL_NAMES).not.toContain("*");
    for (const t of Object.values(BUILTIN_TOOLS)) {
      expect(DANGEROUS_TOOL_NAMES).not.toContain(t);
      expect(isDangerousToolName(t)).toBe(false);
    }
    for (const name of DANGEROUS_TOOL_NAMES) expect(isDangerousToolName(name)).toBe(true);
  });
});

describe("agent channel additions are backward compatible", () => {
  it("a mention event without `turn` still parses", () => {
    const parsed = AgentMentionEvent.parse(mentionEvent);
    expect(parsed.turn).toBeUndefined();
  });

  it("a mention event with `turn` round-trips", () => {
    const parsed = AgentMentionEvent.parse({ ...mentionEvent, turn });
    expect(parsed.turn).toEqual(turn);
    expect(AgentMentionEvent.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    const over = TURN_TOOLS_MAX + 1;
    expect(TurnContext.safeParse({ ...turn, tools: Array(over).fill("x") }).success).toBe(false);
  });

  it("a turn carries 128 OpenClaw tools plus logical tools from many proxied servers", () => {
    const openClaw = Array.from({ length: TURN_TOOLS_MAX }, (_, i) => `ocw_x_${i}`);
    const logical = Array.from({ length: 12001 }, (_, i) => `m${String(i % 50).padStart(8, "0")}__tool_${i}`);
    expect(TurnContext.safeParse({ ...turn, tools: [...openClaw, ...logical] }).success).toBe(true);
  });

  it("isConnectorLogicalTool: the `m<8 hex>__<tool>` shape only", () => {
    expect(isConnectorLogicalTool("m1a2b3c4d__whoami")).toBe(true);
    expect(isConnectorLogicalTool("m1a2b3c4d__")).toBe(false);
    expect(isConnectorLogicalTool("m1a2b3c4__whoami")).toBe(false);
    expect(isConnectorLogicalTool("M1A2B3C4D__whoami")).toBe(false);
    expect(isConnectorLogicalTool("ocw_connector_call")).toBe(false);
    expect(isConnectorLogicalTool("web_fetch")).toBe(false);
  });

  it("openClawToolCount: every name but the turn's proxied logical tools (in-cell MCP tools share their shape)", () => {
    const tools = ["web_fetch", "ocw_connector_call", "m5e0c0de1__echo", "m1a2b3c4d__a", "m1a2b3c4d__b"];
    const proxied = new Set(["m1a2b3c4d__a", "m1a2b3c4d__b"]);
    expect(openClawToolCount(tools, proxied)).toBe(3);
    // The in-cell (org) MCP tool `m5e0c0de1__echo` is an OpenClaw tool: shape alone never decides.
    expect(openClawToolCount(tools, new Set())).toBe(5);
    // A name in the set without the logical shape still counts (a platform tool never leaves the provider limit).
    expect(openClawToolCount(tools, new Set(["web_fetch"]))).toBe(5);
  });

  it("a turn's catalog tools leave room for every turn-scoped platform tool (TURN_PLATFORM_RESERVE)", () => {
    // Sandbox, browser, Work Zone sessions and long tasks, plus the attachment read, the consult and the conversation
    // open, plus the 07.24 question, notice and reminder tools, plus 07.25's ocw_file_send (D-46), plus 07.26's
    // ocw_profile_propose, ocw_skill_read and ocw_connector_find (D-36), plus 07.27's ocw_skill_draft (D-11), plus
    // 07.45's ocw_skill_find (D-23, in BOOTSTRAP_TOOL_NAMES).
    expect(TURN_PLATFORM_RESERVE).toBe(
      PERSONAL_WORK_TOOL_NAMES.length +
        MINI_APP_TOOL_NAMES.length +
        SANDBOX_TOOL_NAMES.length +
        BROWSER_TOOL_NAMES.length +
        WORK_SESSION_TOOL_NAMES.length +
        WORK_PROJECT_TOOL_NAMES.length +
        TASK_TOOL_NAMES.length +
        BACKGROUND_TOOLS.length +
        3 +
        ASK_NOTICE_REMINDER_TOOL_NAMES.length +
        2 +
        2 + // Separate slots for local folders and delegated changes.
        BOOTSTRAP_TOOL_NAMES.length +
        SEARCH_TOOL_NAMES.length +
        RESEARCH_TOOL_NAMES.length +
        1 + // ocw_context_read
        1 + // ocw_teammate
        1 + // ocw_computer
        2, // Phase 34 (D-03): ocw_whatsapp_read and ocw_whatsapp_draft
    );
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - TURN_PLATFORM_RESERVE);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - expectedReserve);
  });

  it("cell agents default to no tools and the snapshot to DuckDuckGo", () => {
    const agent = CellAgent.parse({
      id: ID,
      handle: "bot",
      displayName: "Bot",
      avatarUrl: null,
      description: null,
      instructions: "x",
      status: "ready",
      modelRef: "fake/mock-1",
      model: { provider: "mock", providerId: "fake", id: "mock-1" },
      updatedAt: NOW,
    });
    expect(agent.capabilities).toEqual({ tools: [] });
    const snap = CellSnapshot.parse({
      protocolVersion: 1,
      cellId: ID,
      organizationId: ID,
      topic: `cell:${ID}`,
      lastSeq: 0,
      agents: [],
      providers: [],
    });
    expect(snap.webSearch).toEqual({ provider: "duckduckgo" });
  });

  it("config changes carry the new capability reasons", () => {
    for (const reason of ["policy.updated", "agent.capabilities_updated", "tools.updated"]) {
      expect(
        CellConfigChangedEvent.safeParse({
          type: "cell.config.changed",
          organizationId: ID,
          cellId: ID,
          reason,
          agentId: null,
          seq: 3,
        }).success,
      ).toBe(true);
    }
  });

  it("tool-call and memory requests are bounded", () => {
    expect(
      AgentChannelToolCallRequest.parse({ eventId: ID, agentId: ID2, tool: "web_search" }).params,
    ).toEqual({});
    expect(
      AgentChannelToolCallRequest.safeParse({
        eventId: ID,
        agentId: ID2,
        tool: "web_search",
        params: { query: "x".repeat(501) },
      }).success,
    ).toBe(false);
    expect(AgentChannelMemorySave.safeParse({ eventId: ID, agentId: ID2, text: "   " }).success).toBe(false);
    expect(AgentChannelMemorySave.parse({ eventId: ID, agentId: ID2, text: "  likes tea  " }).text).toBe(
      "likes tea",
    );
  });
});

describe("Work Zone proposal tools (07.5 D-03)", () => {
  it("the two Work Zone tools are built-ins, never dangerous", () => {
    expect(BUILTIN_TOOLS).toMatchObject({
      workZoneProjects: "ocw_work_zone_projects",
      startWorkZone: "ocw_start_work_zone",
    });
    for (const t of ["ocw_work_zone_projects", "ocw_start_work_zone"]) {
      expect(isDangerousToolName(t), t).toBe(false);
    }
  });
});

describe("per-member connector turns (07.4 D-03, D-07, R7)", () => {
  it("the three static connector and keychain tools are built-ins, never dangerous", () => {
    expect(BUILTIN_TOOLS).toMatchObject({
      connectorList: "ocw_connector_list",
      connectorCall: "ocw_connector_call",
      httpRequest: "ocw_http_request",
    });
    for (const t of ["ocw_connector_list", "ocw_connector_call", "ocw_http_request"]) {
      expect(isDangerousToolName(t), t).toBe(false);
    }
  });

  it("a turn withholds a member-account tool and names the account so the persona can link the share", () => {
    const withheld = {
      ...turn,
      tools: ["ocw_connector_call", "m1a2b3c4d__whoami"],
      withheld: [
        {
          tool: "m1a2b3c4d__whoami",
          reason: "member_account",
          resource: { kind: "connector", id: ID, name: "Acme CRM" },
        },
        {
          tool: "ocw_http_request",
          reason: "member_account",
          resource: { kind: "vault_item", id: ID2, name: "ERP" },
        },
        { tool: "m1a2b3c4d__search", reason: "denied_for_you" },
      ],
    };
    expect(TurnContext.parse(withheld)).toEqual(withheld);
    const bad = (resource: unknown) =>
      TurnContext.safeParse({ ...turn, withheld: [{ tool: "x", reason: "member_account", resource }] })
        .success;
    expect(bad({ kind: "agent", id: ID, name: "x" })).toBe(false);
    expect(bad({ kind: "connector", id: "nope", name: "x" })).toBe(false);
    expect(bad({ kind: "connector", id: ID, name: "x".repeat(81) })).toBe(false);
  });

  it("a Phase 6 turn parses unchanged", () => {
    const phase6 = { ...turn, withheld: [{ tool: "web_search", reason: "shared_with_group" }] };
    expect(TurnContext.parse(phase6)).toEqual(phase6);
    expect(TurnContext.parse(turn)).toEqual(turn);
  });
});

describe("confined sandbox and browser tools (07.8 D-02, D-03, D-11, D-13)", () => {
  const SANDBOX = [
    "ocw_sandbox_exec",
    "ocw_sandbox_process",
    "ocw_sandbox_read",
    "ocw_sandbox_write",
    "ocw_sandbox_list",
    "ocw_sandbox_delete",
    "ocw_sandbox_share",
    "ocw_sandbox_import",
  ];
  const BROWSER = [
    "ocw_browser_open",
    "ocw_browser_snapshot",
    "ocw_browser_act",
    "ocw_browser_screenshot",
    "ocw_browser_wait",
    "ocw_browser_signin",
    "ocw_browser_close",
  ];

  it("the 15 confined tools are built-ins, never dangerous, and the two tuples list exactly them", () => {
    expect([...SANDBOX_TOOL_NAMES]).toEqual(SANDBOX);
    expect([...BROWSER_TOOL_NAMES]).toEqual(BROWSER);
    expect(BUILTIN_TOOLS).toMatchObject({
      sandboxExec: "ocw_sandbox_exec",
      sandboxProcess: "ocw_sandbox_process",
      sandboxRead: "ocw_sandbox_read",
      sandboxWrite: "ocw_sandbox_write",
      sandboxList: "ocw_sandbox_list",
      sandboxDelete: "ocw_sandbox_delete",
      sandboxShare: "ocw_sandbox_share",
      sandboxImport: "ocw_sandbox_import",
      browserOpen: "ocw_browser_open",
      browserSnapshot: "ocw_browser_snapshot",
      browserAct: "ocw_browser_act",
      browserScreenshot: "ocw_browser_screenshot",
      browserWait: "ocw_browser_wait",
      browserSignIn: "ocw_browser_signin",
      browserClose: "ocw_browser_close",
    });
    const builtins = Object.values(BUILTIN_TOOLS) as string[];
    for (const t of [...SANDBOX, ...BROWSER]) {
      expect(builtins, t).toContain(t);
      expect(isDangerousToolName(t), t).toBe(false);
      expect(isDangerousToolName(t, "sandbox"), t).toBe(false);
    }
  });

  it("the cell keeps refusing shell, file and browser names (default host unchanged)", () => {
    for (const t of ["exec", "browser", "bash_run", "write_file", "puppeteer_click", "playwright_open"]) {
      expect(isDangerousToolName(t), t).toBe(true);
      expect(isDangerousToolName(t, "cell"), t).toBe(true);
    }
  });

  it("a sandbox-hosted tool may use shell, file and browser words but never administration or messaging (D-03)", () => {
    for (const t of [
      "exec",
      "bash_run",
      "write_file",
      "puppeteer_click",
      "playwright_open",
      "process",
      "read",
      "ls",
    ]) {
      expect(isDangerousToolName(t, "sandbox"), t).toBe(false);
    }
    for (const t of [
      "gateway",
      "nodes",
      "openclaw",
      "sessions_yield",
      "session_status",
      "group:nodes",
      "group:sessions",
      "group:runtime",
      "tool_call",
      "message",
      "send_sms",
      "update_config",
      "code_execution",
      "canvas",
      "presence",
      "x_search",
    ]) {
      expect(isDangerousToolName(t, "sandbox"), t).toBe(true);
    }
    for (const t of SANDBOX_REFUSED_TOOL_NAMES) {
      expect(isDangerousToolName(t, "sandbox"), t).toBe(true);
      expect(DANGEROUS_TOOL_NAMES, t).toContain(t);
    }
    expect(SANDBOX_REFUSED_TOOL_NAMES).not.toContain("exec");
    expect(SANDBOX_REFUSED_TOOL_NAMES).not.toContain("browser");
  });

  it("flags: share leaves the sandbox; open and act need the requester across sites, exec while egress is open", () => {
    expect(Object.keys(CONFINED_TOOL_FLAGS).sort()).toEqual([...SANDBOX, ...BROWSER].sort());
    for (const [tool, flags] of Object.entries(CONFINED_TOOL_FLAGS)) {
      expect(flags.sideEffecting, tool).toBe(tool === "ocw_sandbox_share");
      expect(flags.approval, tool).toBeUndefined();
    }
    const memberData = Object.fromEntries(
      Object.entries(CONFINED_TOOL_FLAGS).map(([t, f]) => [t, f.memberData]),
    );
    expect(memberData.ocw_sandbox_exec).toBe("egress_exec");
    expect(memberData.ocw_browser_open).toBe("cross_site");
    expect(memberData.ocw_browser_act).toBe("cross_site");
    expect(Object.values(memberData).filter((r) => r === "none")).toHaveLength(12);
    const untrusted = Object.entries(CONFINED_TOOL_FLAGS)
      .filter(([, f]) => f.untrustedOutput)
      .map(([t]) => t)
      .sort();
    expect(untrusted).toEqual(
      [
        "ocw_sandbox_exec",
        "ocw_sandbox_process",
        "ocw_sandbox_read",
        "ocw_sandbox_list",
        "ocw_browser_open",
        "ocw_browser_act",
        "ocw_browser_snapshot",
        "ocw_browser_screenshot",
        "ocw_browser_wait",
      ].sort(),
    );
  });

  it("the confined budget is 40 and older turns without it parse", () => {
    expect(MAX_SANDBOX_CALLS_PER_TURN).toBe(40);
    expect(TurnContext.parse(turn).maxSandboxCalls).toBeUndefined();
    expect(TurnContext.parse({ ...turn, maxSandboxCalls: 40 }).maxSandboxCalls).toBe(40);
  });

  it("per-bot switches default off; a stored object without them parses as off; a patch never resets them", () => {
    const stored = BotCapabilities.parse({
      internet: false,
      memory: true,
      dateTime: true,
      replyMode: "mentions",
      dailyLimit: 30,
    });
    expect(stored.sandbox).toBe(false);
    expect(stored.browser).toBe(false);
    expect(DEFAULT_CAPABILITIES.team.sandbox).toBe(false);
    expect(DEFAULT_CAPABILITIES.team.browser).toBe(false);
    expect(DEFAULT_CAPABILITIES.personal.sandbox).toBe(false);
    const patch = UpdateBotCapabilitiesRequest.parse({ internet: true });
    expect("sandbox" in patch).toBe(false);
    expect("browser" in patch).toBe(false);
    expect(UpdateBotCapabilitiesRequest.parse({ sandbox: true }).sandbox).toBe(true);
  });

  it("the capability view may carry the confined rows; older views without them parse", () => {
    const off = { enabled: false, effective: false, reason: null };
    const view = {
      agentId: ID,
      scope: "team",
      capabilities: DEFAULT_CAPABILITIES.team,
      effective: { internet: off, memory: off, dateTime: off, replyModeAll: off },
      tools: [],
      usage: { today: 0, limit: 100, resetsAt: NOW },
      dailyLimitMax: 10_000,
      viewerCan: [],
    };
    expect(BotCapabilityView.parse(view).confined).toBeUndefined();
    const confined = {
      sandbox: { enabled: true, available: false, reason: "org_off" },
      browser: { enabled: false, available: true, reason: null },
    };
    expect(BotCapabilityView.parse({ ...view, confined }).confined).toEqual(confined);
    expect(
      BotCapabilityView.safeParse({
        ...view,
        confined: { ...confined, browser: { ...confined.browser, reason: "x" } },
      }).success,
    ).toBe(false);
  });
});

describe("agent-to-agent consults (07.7 D-02, D-04, D-09, C-01)", () => {
  const target = { id: ID2, handle: "purchasing", displayName: "Purchasing", description: null };

  it("ocw_consult_agent is a built-in that the dangerous-name filter never refuses", () => {
    expect(BUILTIN_TOOLS.consultAgent).toBe("ocw_consult_agent");
    expect(isDangerousToolName(BUILTIN_TOOLS.consultAgent)).toBe(false);
    expect(isDangerousToolName(BUILTIN_TOOLS.consultAgent, "sandbox")).toBe(false);
  });

  it("OpenClaw's in-cell agent-to-agent tools are refused on both hosts (C-01)", () => {
    for (const name of [
      "subagents",
      "conversations_turn",
      "conversations_list",
      "conversations_send",
      "agents_list",
      "agents_wait",
      "Agents_List",
      "sessions_send",
      "sessions_spawn",
    ]) {
      expect(isDangerousToolName(name), name).toBe(true);
      expect(isDangerousToolName(name, "cell"), name).toBe(true);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(true);
    }
    for (const name of [
      "ocw_consult_agent",
      "web_search",
      "ocw_agent_card",
      "ocw_automation_propose",
      "lookup_agent",
      "m3f9a12c4__list_conversations",
    ]) {
      expect(isDangerousToolName(name), name).toBe(false);
    }
  });

  it("the exact dangerous list is unchanged, so the render-config and reconciler parity stays valid", () => {
    expect(DANGEROUS_TOOL_NAMES).toEqual([
      "apply_patch",
      "edit",
      "exec",
      "ls",
      "openclaw",
      "process",
      "read",
      "write",
      "sessions_yield",
      "tool_call",
      "tool_describe",
      "tool_search",
      "presence",
      "session_status",
      "browser",
      "canvas",
      "message",
      "gateway",
      "nodes",
      "x_search",
      "code_execution",
      "group:runtime",
      "group:fs",
      "group:ui",
      "group:automation",
      "group:nodes",
      "group:sessions",
      "group:messaging",
      "group:media",
    ]);
  });

  it("turns parse with and without consult targets and an initial taint (D-09)", () => {
    expect(TurnContext.parse(turn).consult).toBeUndefined();
    expect(TurnContext.parse(turn).tainted).toBeUndefined();
    const withConsult = {
      ...turn,
      maxSandboxCalls: 40,
      tainted: true,
      consult: { chainId: null, depth: 0, targets: [target] },
    };
    expect(TurnContext.parse(withConsult)).toEqual(withConsult);
    expect(AgentMentionEvent.parse({ ...mentionEvent, turn: withConsult }).turn).toEqual(withConsult);
    expect(TurnContext.safeParse({ ...turn, tainted: "yes" }).success).toBe(false);
    expect(
      TurnContext.safeParse({ ...turn, consult: { chainId: null, depth: 2, targets: [target] } }).success,
    ).toBe(false);
    expect(
      TurnContext.safeParse({ ...turn, consult: { chainId: null, depth: 0, targets: [] } }).success,
    ).toBe(false);
  });
});

describe("turn attachments (07.15 D-02, D-04, D-05, PD-03, PD-04)", () => {
  const MSG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d";
  const image = {
    id: ID,
    messageId: MSG,
    name: "photo.png",
    mediaType: "image/png",
    size: 182_044,
    kind: "image",
    access: "read",
  };
  const archive = {
    id: ID2,
    messageId: MSG,
    name: "data.zip",
    mediaType: "application/zip",
    size: 9_001,
    kind: "other",
    access: "import",
    note: TURN_ATTACHMENT_NOTES.cannotReadImport,
  };
  const withFiles = {
    ...turn,
    attachments: [image, archive],
    attachmentsMore: 3,
    maxAttachmentReads: 20,
    maxAttachmentChars: 200_000,
  };

  it("a turn that lists attachments with its read budget parses, alone and inside a mention", () => {
    expect(TurnContext.parse(withFiles)).toEqual(withFiles);
    expect(AgentMentionEvent.parse({ ...mentionEvent, turn: withFiles }).turn).toEqual(withFiles);
  });

  it("a 07.14 turn (no attachment fields) parses unchanged", () => {
    const parsed = TurnContext.parse(turn);
    expect(parsed).toEqual(turn);
    expect(parsed.attachments).toBeUndefined();
    expect(parsed.attachmentsMore).toBeUndefined();
    expect(parsed.maxAttachmentReads).toBeUndefined();
    expect(parsed.maxAttachmentChars).toBeUndefined();
  });

  it("at most 20 listed; bounded note, closed kind and access, non-negative size", () => {
    const twenty = Array.from({ length: ATTACHMENT_READ_LIMITS.listPerTurn }, () => image);
    expect(TurnContext.safeParse({ ...turn, attachments: twenty }).success).toBe(true);
    const over = TurnContext.safeParse({ ...turn, attachments: [...twenty, image] });
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]?.path).toEqual(["attachments"]);
    for (const bad of [
      { ...archive, note: "x".repeat(201) },
      { ...image, kind: "video" },
      { ...image, access: "write" },
      { ...image, size: -1 },
      { ...image, size: 1.5 },
      { ...image, id: "not-a-uuid" },
      { ...image, name: "x".repeat(256) },
      { ...image, mediaType: "x".repeat(128) },
    ]) {
      expect(TurnAttachment.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
      expect(TurnContext.safeParse({ ...turn, attachments: [bad] }).success).toBe(false);
    }
    expect(TurnAttachment.safeParse({ ...archive, note: "x".repeat(200) }).success).toBe(true);
    expect(TurnContext.safeParse({ ...turn, attachmentsMore: -1 }).success).toBe(false);
  });

  it("the turn carries metadata only: no URL, key, path or content field survives the parse", () => {
    const parsed = TurnAttachment.parse({
      ...image,
      url: "https://garage.example/bucket/key",
      key: "org/conv/att",
      path: "/Users/x/photo.png",
      content: "secret",
    });
    expect(Object.keys(parsed).sort()).toEqual([
      "access",
      "id",
      "kind",
      "mediaType",
      "messageId",
      "name",
      "size",
    ]);
  });

  it("the seven fixed notes, each at most 200 characters", () => {
    expect(TURN_ATTACHMENT_NOTES).toEqual({
      modelNoImages: "This bot's model can't see images.",
      cannotReadImport: "Can't be read as text; copy it into the sandbox with ocw_sandbox_import.",
      cannotReadNoSandbox: "Can't be read as text, and this bot has no sandbox here.",
      cannotReadNarrower:
        "Can't be read as text, and this bot's sandbox is shared more widely than this conversation, so it can't be copied there.",
      tooLarge: "Too large to read.",
      // 07.15 IN-01: a turn with no slot left for ocw_attachment_read.
      readNotOffered: "Can't be read on this turn: it already has the most tools a turn can offer.",
      // ADR-0164: the one note of a file the bot CAN read.
      recording: "A recording: ocw_attachment_read gives its automatic transcript.",
    });
    for (const note of Object.values(TURN_ATTACHMENT_NOTES)) {
      expect(note.length).toBeLessThanOrEqual(200);
      expect(TurnAttachment.safeParse({ ...archive, note }).success).toBe(true);
    }
  });

  it("ocw_attachment_read is a built-in with untrusted, non-side-effecting flags and the hub's limits", () => {
    expect(BUILTIN_TOOLS.attachmentRead).toBe("ocw_attachment_read");
    expect(ATTACHMENT_READ_FLAGS).toEqual({ untrustedOutput: true, sideEffecting: false });
    expect(ATTACHMENT_READ_LIMITS).toEqual({
      listPerTurn: 20,
      readsPerTurn: 20,
      charsPerTurn: 200_000,
      charsPerFile: 64_000,
    });
  });

  it("ocw_attachment_read is never approvable and never a dangerous name, on either host (D-08, PD-08)", () => {
    expect(isApprovableTool(BUILTIN_TOOLS.attachmentRead)).toBe(false);
    expect(isApprovableTool("OCW_ATTACHMENT_READ")).toBe(false);
    expect(ToolPattern.safeParse(BUILTIN_TOOLS.attachmentRead).success).toBe(false);
    expect(isDangerousToolName(BUILTIN_TOOLS.attachmentRead)).toBe(false);
    expect(isDangerousToolName(BUILTIN_TOOLS.attachmentRead, "sandbox")).toBe(false);
    // The 07.8 import keeps its own flags (what the sandbox tools read later taints).
    expect(CONFINED_TOOL_FLAGS.ocw_sandbox_import).toEqual({
      untrustedOutput: false,
      sideEffecting: false,
      memberData: "none",
    });
  });
});

describe("bot Work Zone tools and turn offer (07.16 D-05, PD-09, PD-17)", () => {
  const P1 = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61";
  const P2 = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a62";
  const workZone = {
    runtime: "claude-code",
    device: { id: ID, name: "build-server", online: true },
    projects: [
      { id: P1, name: "billing-api" },
      { id: P2, name: "web" },
    ],
    projectsMore: 0,
    models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    defaultModel: "claude-sonnet-4-5",
    efforts: ["low", "high"],
    fastMode: "allowed",
    defaultMode: "default",
    maxMode: "fullAccess",
    outsideContent: false,
    sessions: [{ id: ID2, status: "running", projectName: "billing-api" }],
  };

  it("the six names are built-ins with the hub's flags (07.17.1.1 D-01: the four, then upload and download)", () => {
    expect(BUILTIN_TOOLS.workSessionStart).toBe("ocw_work_session_start");
    expect(BUILTIN_TOOLS.workSessionPrompt).toBe("ocw_work_session_prompt");
    expect(BUILTIN_TOOLS.workSessionRead).toBe("ocw_work_session_read");
    expect(BUILTIN_TOOLS.workSessionStop).toBe("ocw_work_session_stop");
    expect([...WORK_SESSION_TOOL_NAMES]).toEqual([
      "ocw_work_session_start",
      "ocw_work_session_prompt",
      "ocw_work_session_read",
      "ocw_work_session_stop",
      "ocw_work_session_upload",
      "ocw_work_session_download",
    ]);
    expect(WORK_SESSION_TOOL_FLAGS).toEqual({
      ocw_work_session_start: { untrustedOutput: false, sideEffecting: true },
      ocw_work_session_prompt: { untrustedOutput: false, sideEffecting: true },
      ocw_work_session_read: { untrustedOutput: false, sideEffecting: false },
      ocw_work_session_stop: { untrustedOutput: false, sideEffecting: true },
      ocw_work_session_upload: { untrustedOutput: false, sideEffecting: true },
      ocw_work_session_download: { untrustedOutput: false, sideEffecting: true },
    });
  });

  it("never approvable and never a dangerous name, on either host (PD-09)", () => {
    for (const name of WORK_SESSION_TOOL_NAMES) {
      expect(isApprovableTool(name), name).toBe(false);
      expect(isApprovableTool(name.toUpperCase()), name).toBe(false);
      expect(ToolPattern.safeParse(name).success, name).toBe(false);
      expect(isDangerousToolName(name), name).toBe(false);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(false);
    }
  });

  it("a turn carries the bot's Work Zone offer; a 07.15 turn parses unchanged", () => {
    const offered = {
      ...turn,
      tools: [...turn.tools, ...WORK_SESSION_TOOL_NAMES],
      toolFlags: { ...turn.toolFlags, ...WORK_SESSION_TOOL_FLAGS },
      workZone,
    };
    expect(TurnContext.parse(offered)).toEqual(offered);
    const legacy = TurnContext.parse(turn);
    expect(legacy).toEqual(turn);
    expect("workZone" in legacy).toBe(false);
    expect(AgentMentionEvent.parse({ ...mentionEvent, turn: offered }).turn).toEqual(offered);
  });

  it("an offer over 20 projects is refused at workZone.projects", () => {
    const projects = Array.from({ length: 21 }, () => ({ id: P1, name: "p" }));
    const parsed = TurnContext.safeParse({ ...turn, workZone: { ...workZone, projects } });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(["workZone", "projects"]);
  });
});

describe("the fan-out open tool (07.17 D-02, PD-07)", () => {
  it("is a built-in, side-effecting, never untrusted output", () => {
    expect(BUILTIN_TOOLS.conversationOpen).toBe("ocw_conversation_open");
    expect(CONVERSATION_OPEN_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
  });

  it("is never approvable and never a dangerous name, on either host", () => {
    const name = BUILTIN_TOOLS.conversationOpen;
    expect(isApprovableTool(name)).toBe(false);
    expect(isApprovableTool(name.toUpperCase())).toBe(false);
    expect(ToolPattern.safeParse(name).success).toBe(false);
    expect(isDangerousToolName(name)).toBe(false);
    expect(isDangerousToolName(name, "sandbox")).toBe(false);
  });

  it("a turn can offer it with its flags", () => {
    const offered = {
      ...turn,
      tools: [...turn.tools, BUILTIN_TOOLS.conversationOpen],
      toolFlags: { ...turn.toolFlags, [BUILTIN_TOOLS.conversationOpen]: CONVERSATION_OPEN_FLAGS },
    };
    expect(TurnContext.parse(offered)).toEqual(offered);
  });
});

describe("the chat open tool (07.23 D-03, D-12)", () => {
  it("is a built-in, side-effecting, never untrusted output, named once", () => {
    expect(BUILTIN_TOOLS.chatOpen).toBe("ocw_chat_open");
    expect(CHAT_OPEN_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
    const names = Object.values(BUILTIN_TOOLS) as string[];
    expect(names.filter((n) => n === "ocw_chat_open")).toHaveLength(1);
    expect(new Set(names).size).toBe(names.length);
  });

  it("is never approvable and never a dangerous name, on either host", () => {
    const name = BUILTIN_TOOLS.chatOpen;
    expect(isApprovableTool(name)).toBe(false);
    expect(isApprovableTool(name.toUpperCase())).toBe(false);
    expect(ToolPattern.safeParse(name).success).toBe(false);
    expect(isDangerousToolName(name)).toBe(false);
    expect(isDangerousToolName(name, "sandbox")).toBe(false);
  });

  it("tells the model it opens a new chat with its owner and posts the first message, for new work only", () => {
    expect(CHAT_OPEN_TOOL_DESCRIPTION).toBe(
      "Open a new chat with your owner for a new piece of work: give it a short title, optionally an emoji key, and the first message. Returns the chat id. Use it for new work, not to continue this chat.",
    );
    expect(CHAT_OPEN_TOOL_DESCRIPTION).not.toMatch(/[{}]/);
  });

  it("takes no reserved slot of its own alongside search and research", () => {
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - expectedReserve);
  });

  it("a turn can offer it with its flags", () => {
    const offered = {
      ...turn,
      tools: [...turn.tools, BUILTIN_TOOLS.chatOpen],
      toolFlags: { ...turn.toolFlags, [BUILTIN_TOOLS.chatOpen]: CHAT_OPEN_FLAGS },
    };
    expect(TurnContext.parse(offered)).toEqual(offered);
  });
});

describe("the question, notice and reminder tools (07.24 D-10, D-19, D-31)", () => {
  it("BUILTIN_TOOLS names the five 07.24 tools", () => {
    expect(BUILTIN_TOOLS.ask).toBe("ocw_ask");
    expect(BUILTIN_TOOLS.notice).toBe("ocw_notice");
    expect(BUILTIN_TOOLS.reminderCreate).toBe("ocw_reminder_create");
    expect(BUILTIN_TOOLS.reminderList).toBe("ocw_reminder_list");
    expect(BUILTIN_TOOLS.reminderCancel).toBe("ocw_reminder_cancel");
    expect([...ASK_NOTICE_REMINDER_TOOL_NAMES]).toEqual([
      "ocw_ask",
      "ocw_notice",
      "ocw_reminder_create",
      "ocw_reminder_list",
      "ocw_reminder_cancel",
    ]);
    // Each is named once, and no other builtin shares a name with them.
    const names = Object.values(BUILTIN_TOOLS) as string[];
    expect(new Set(names).size).toBe(names.length);
    for (const name of ASK_NOTICE_REMINDER_TOOL_NAMES) {
      expect(
        names.filter((n) => n === name),
        name,
      ).toHaveLength(1);
    }
  });

  it("TURN_PLATFORM_RESERVE grows by 5 and the offered list never exceeds TURN_TOOLS_MAX", () => {
    expect(ASK_NOTICE_REMINDER_TOOL_NAMES).toHaveLength(5);
    // 36 since 07.26 (D-36): ocw_profile_propose, ocw_skill_read and ocw_connector_find keep their own slots; 37 since
    // 07.27 (D-11): ocw_skill_draft keeps one more. 64 since 07.44: API drafting takes one more. The four personal work
    // tools take four more; 07.45 (D-23, D-36) ocw_skill_find takes one more, and ADR-0150
    // ocw_approval_answer another: 70, so the catalog maximum is 58.
    // ADR-0151 ocw_teammate and ADR-0161 ocw_settings take one each: 72. Phase 34 (D-03) the two personal WhatsApp
    // tools take two more, and ADR-0173 the two mini app tools: and ADR-0185 ocw_computer: the reserve is 77 and the catalog maximum 51.
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    expect(TURN_PLATFORM_RESERVE + TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX);
    expect(TURN_PLATFORM_RESERVE).toBe(77);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(51);
    expect(TURN_CATALOG_TOOLS_MAX).toBeGreaterThan(0);
  });

  it("ask, notice, reminder create and cancel act with trusted output; reminder list only reads", () => {
    for (const flags of [ASK_FLAGS, NOTICE_FLAGS, REMINDER_CREATE_FLAGS, REMINDER_CANCEL_FLAGS]) {
      expect(flags).toEqual({ untrustedOutput: false, sideEffecting: true });
    }
    expect(REMINDER_LIST_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: false });
  });

  it("are never approvable and never a dangerous name, on either host", () => {
    for (const name of ASK_NOTICE_REMINDER_TOOL_NAMES) {
      expect(isApprovableTool(name), name).toBe(false);
      expect(isApprovableTool(name.toUpperCase()), name).toBe(false);
      expect(ToolPattern.safeParse(name).success, name).toBe(false);
      expect(isDangerousToolName(name), name).toBe(false);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(false);
    }
  });

  it("tell the model what each does in plain sentences, with local date-times and a zone for reminders", () => {
    const descriptions = [
      ASK_TOOL_DESCRIPTION,
      NOTICE_TOOL_DESCRIPTION,
      REMINDER_TOOL_DESCRIPTIONS.create,
      REMINDER_TOOL_DESCRIPTIONS.list,
      REMINDER_TOOL_DESCRIPTIONS.cancel,
    ];
    for (const d of descriptions) {
      expect(d.length).toBeGreaterThan(20);
      expect(d.length).toBeLessThanOrEqual(400);
      expect(d).not.toMatch(/[{}]/);
    }
    expect(Object.keys(REMINDER_TOOL_DESCRIPTIONS)).toEqual(["create", "list", "cancel"]);
    expect(ASK_TOOL_DESCRIPTION).toMatch(/2 to 6 options/);
    expect(ASK_TOOL_DESCRIPTION).toMatch(/card/);
    expect(NOTICE_TOOL_DESCRIPTION).toMatch(/owner/);
    expect(NOTICE_TOOL_DESCRIPTION).toMatch(/no reply/);
    expect(REMINDER_TOOL_DESCRIPTIONS.create).toMatch(/YYYY-MM-DDTHH:mm/);
    expect(REMINDER_TOOL_DESCRIPTIONS.create).toMatch(/IANA time zone/);
    expect(REMINDER_TOOL_DESCRIPTIONS.create).toMatch(/never free text/);
  });

  it("a turn can offer them with their flags", () => {
    const offered = {
      ...turn,
      tools: [...turn.tools, ...ASK_NOTICE_REMINDER_TOOL_NAMES],
      toolFlags: {
        ...turn.toolFlags,
        [BUILTIN_TOOLS.ask]: ASK_FLAGS,
        [BUILTIN_TOOLS.notice]: NOTICE_FLAGS,
        [BUILTIN_TOOLS.reminderCreate]: REMINDER_CREATE_FLAGS,
        [BUILTIN_TOOLS.reminderList]: REMINDER_LIST_FLAGS,
        [BUILTIN_TOOLS.reminderCancel]: REMINDER_CANCEL_FLAGS,
      },
    };
    expect(TurnContext.parse(offered)).toEqual(offered);
  });
});

describe("the two Work Zone file tools (07.17.1.1 D-01, PD-04, PD-26)", () => {
  it("are built-ins, side-effecting with trusted output, declared apart from the four 07.16 tools", () => {
    expect(BUILTIN_TOOLS.workSessionUpload).toBe("ocw_work_session_upload");
    expect(BUILTIN_TOOLS.workSessionDownload).toBe("ocw_work_session_download");
    expect([...WORK_SESSION_FILE_TOOL_NAMES]).toEqual([
      "ocw_work_session_upload",
      "ocw_work_session_download",
    ]);
    expect(WORK_SESSION_FILE_TOOL_FLAGS).toEqual({
      ocw_work_session_upload: { untrustedOutput: false, sideEffecting: true },
      ocw_work_session_download: { untrustedOutput: false, sideEffecting: true },
    });
    // 07.17.1.1-10: the offer is six, all or none; the file tools close the list with their flags.
    expect(WORK_SESSION_TOOL_NAMES).toHaveLength(6);
    expect(WORK_SESSION_TOOL_NAMES.slice(-2)).toEqual([...WORK_SESSION_FILE_TOOL_NAMES]);
    expect(Object.keys(WORK_SESSION_TOOL_FLAGS)).toHaveLength(6);
    for (const name of WORK_SESSION_FILE_TOOL_NAMES) {
      expect(WORK_SESSION_TOOL_FLAGS[name]).toEqual(WORK_SESSION_FILE_TOOL_FLAGS[name]);
    }
  });

  it("are never approvable and never a dangerous name, on either host", () => {
    for (const name of WORK_SESSION_FILE_TOOL_NAMES) {
      expect(isApprovableTool(name), name).toBe(false);
      expect(isApprovableTool(name.toUpperCase()), name).toBe(false);
      expect(ToolPattern.safeParse(name).success, name).toBe(false);
      expect(isDangerousToolName(name), name).toBe(false);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(false);
    }
  });
});

describe("07.17.1.1.2 tasks: the three task tools, the turn's task and agent.task.v1 (D-02, D-08, D-13, PD-21)", () => {
  const TASK = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a71";
  const LATER = "2026-10-05T18:00:00.000Z";
  const exited = { processId: "p1", status: "exited", exitCode: 0, durationMs: 1200 };
  const task = {
    taskId: TASK,
    status: "waiting",
    goal: "Read the knowledge pack and summarise it",
    progress: "Read 400 of 3030 files",
    nextStep: "Read the next 400",
    turnsUsed: 7,
    maxTurns: 40,
    startedAt: NOW,
    deadlineAt: LATER,
    requesterId: ID,
    waiting: { kind: "process", ref: "p1", until: LATER },
    finishedProcesses: [exited, { processId: "p2", status: "timed_out", exitCode: null, durationMs: 600000 }],
  };

  it("are built-ins, neither side-effecting nor untrusted output", () => {
    expect(BUILTIN_TOOLS.taskStart).toBe("ocw_task_start");
    expect(BUILTIN_TOOLS.taskContinue).toBe("ocw_task_continue");
    expect(BUILTIN_TOOLS.taskFinish).toBe("ocw_task_finish");
    expect([...TASK_TOOL_NAMES]).toEqual(["ocw_task_start", "ocw_task_continue", "ocw_task_finish"]);
    expect(TASK_TOOL_FLAGS).toEqual({
      ocw_task_start: { untrustedOutput: false, sideEffecting: false },
      ocw_task_continue: { untrustedOutput: false, sideEffecting: false },
      ocw_task_finish: { untrustedOutput: false, sideEffecting: false },
    });
  });

  it("are never approvable and never a dangerous name, on either host", () => {
    for (const name of TASK_TOOL_NAMES) {
      expect(isApprovableTool(name), name).toBe(false);
      expect(isApprovableTool(name.toUpperCase()), name).toBe(false);
      expect(ToolPattern.safeParse(name).success, name).toBe(false);
      expect(isDangerousToolName(name), name).toBe(false);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(false);
    }
  });

  it("a turn carries the task; a 07.17.1.1 turn parses unchanged; eleven finished processes are refused", () => {
    const offered = {
      ...turn,
      tools: [...turn.tools, ...TASK_TOOL_NAMES],
      toolFlags: { ...turn.toolFlags, ...TASK_TOOL_FLAGS },
      task,
    };
    expect(TurnContext.parse(offered)).toEqual(offered);
    const legacy = TurnContext.parse(turn);
    expect(legacy).toEqual(turn);
    expect("task" in legacy).toBe(false);
    expect(AgentMentionEvent.parse({ ...mentionEvent, turn: offered }).turn).toEqual(offered);
    const tooMany = TurnContext.safeParse({
      ...turn,
      task: { ...task, finishedProcesses: Array(11).fill(exited) },
    });
    expect(tooMany.success).toBe(false);
    expect(tooMany.error?.issues[0]?.path).toEqual(["task", "finishedProcesses"]);
  });

  it("agent.task.v1 is a mention-shaped continuation with the task, its reason and an optional process", () => {
    expect(AgentChannelEventTypes.task).toBe("agent.task.v1");
    const event = {
      ...mentionEvent,
      type: "agent.task.v1",
      message: { ...mentionEvent.message, text: "A background command of your task ended." },
      turn: { ...turn, task: { ...task, status: "running", waiting: null } },
      task: { taskId: TASK, reason: "process", process: exited },
    };
    expect(AgentTaskEvent.parse(event)).toEqual(event);
    for (const reason of ["continue", "timer", "nudge"]) {
      const plain = { ...event, task: { taskId: TASK, reason } };
      expect(AgentTaskEvent.parse(plain)).toEqual(plain);
    }
    expect(AgentTaskEvent.safeParse({ ...event, task: { taskId: TASK, reason: "session" } }).success).toBe(
      false,
    );
    expect(AgentTaskEvent.safeParse({ ...event, type: "agent.mention.v1" }).success).toBe(false);
    expect(AgentTaskEvent.safeParse({ ...event, task: undefined }).success).toBe(false);
    // An older consumer's mention schema refuses it only on its type, so the bridge skips it (PD-21).
    const asMention = AgentMentionEvent.safeParse(event);
    expect(asMention.success).toBe(false);
    expect(asMention.error?.issues.map((i) => i.path.join("."))).toEqual(["type"]);
  });
});

describe("07.19 hr: the fourteen HR agent tools (D-30, PD-19; 07.20 D-32; 07.21 D-27)", () => {
  it("are built-ins in D-30's order, then 07.20's time and absences, then 07.21's profile", () => {
    expect([...HR_TOOL_NAMES]).toEqual([
      "ocw_hr_me",
      "ocw_hr_people",
      "ocw_hr_person",
      "ocw_hr_month",
      "ocw_hr_history",
      "ocw_hr_calc",
      "ocw_hr_simulate",
      "ocw_hr_convert",
      "ocw_hr_fx_rate",
      "ocw_hr_propose",
      "ocw_hr_ask",
      "ocw_hr_time",
      "ocw_hr_absences",
      "ocw_hr_profile",
    ]);
    expect(HR_TOOL_NAMES).toHaveLength(14);
    expect([...HR_TOOL_NAMES]).toEqual([
      BUILTIN_TOOLS.hrMe,
      BUILTIN_TOOLS.hrPeople,
      BUILTIN_TOOLS.hrPerson,
      BUILTIN_TOOLS.hrMonth,
      BUILTIN_TOOLS.hrHistory,
      BUILTIN_TOOLS.hrCalc,
      BUILTIN_TOOLS.hrSimulate,
      BUILTIN_TOOLS.hrConvert,
      BUILTIN_TOOLS.hrFxRate,
      BUILTIN_TOOLS.hrPropose,
      BUILTIN_TOOLS.hrAsk,
      BUILTIN_TOOLS.hrTime,
      BUILTIN_TOOLS.hrAbsences,
      BUILTIN_TOOLS.hrProfile,
    ]);
  });

  it("reads, computations, propose, time, absences and profile are neither side-effecting nor untrusted; ask is side-effecting", () => {
    const quiet = { untrustedOutput: false, sideEffecting: false };
    expect(HR_TOOL_FLAGS).toEqual({
      ocw_hr_me: quiet,
      ocw_hr_people: quiet,
      ocw_hr_person: quiet,
      ocw_hr_month: quiet,
      ocw_hr_history: quiet,
      ocw_hr_calc: quiet,
      ocw_hr_simulate: quiet,
      ocw_hr_convert: quiet,
      ocw_hr_fx_rate: quiet,
      ocw_hr_propose: quiet,
      ocw_hr_ask: { untrustedOutput: false, sideEffecting: true },
      ocw_hr_time: quiet,
      ocw_hr_absences: quiet,
      ocw_hr_profile: quiet,
    });
  });

  it("are never approvable and never a dangerous name, on either host", () => {
    expect(isDangerousToolName("ocw_hr_profile")).toBe(false);
    for (const name of HR_TOOL_NAMES) {
      expect(isApprovableTool(name), name).toBe(false);
      expect(ToolPattern.safeParse(name).success, name).toBe(false);
      expect(isDangerousToolName(name), name).toBe(false);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(false);
    }
  });

  it("take no reserved slot of their own alongside search and research", () => {
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - expectedReserve);
  });
});

describe("ocw_file_send (07.25 D-06, D-46)", () => {
  it("is a builtin, so the words file and send never refuse it", () => {
    expect(BUILTIN_TOOLS.fileSend).toBe("ocw_file_send");
    expect(isDangerousToolName("ocw_file_send")).toBe(false);
    expect(isDangerousToolName("ocw_file_send", "sandbox")).toBe(false);
    // The exemption is the builtin name only: the same words from any other source stay refused.
    expect(isDangerousToolName("acme_file_send")).toBe(true);
    const names = Object.values(BUILTIN_TOOLS) as string[];
    expect(names.filter((n) => n === "ocw_file_send")).toHaveLength(1);
  });

  it("acts with trusted output, like a notice (it writes; its answer is the platform's own ids)", () => {
    expect(FILE_SEND_FLAGS).toEqual(NOTICE_FLAGS);
    expect(FILE_SEND_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
  });

  it("is never approvable and never a catalog pattern", () => {
    expect(isApprovableTool(BUILTIN_TOOLS.fileSend)).toBe(false);
    expect(ToolPattern.safeParse(BUILTIN_TOOLS.fileSend).success).toBe(false);
  });

  it("the reserve grows by one", () => {
    // 36 since 07.26 (D-36), 37 since 07.27 (D-11).
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - expectedReserve);
    expect(TURN_PLATFORM_RESERVE + TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX);
  });
});

describe("07.26 bootstrap tools and turn blocks (D-22, D-36, D-53)", () => {
  it("the reserve counts the three 07.26 tools: TURN_CATALOG_TOOLS_MAX drops by exactly 3", () => {
    // 36 / 92 at 07.26; 07.27's ocw_skill_draft (D-11) takes one more slot.
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - expectedReserve);
    expect(BUILTIN_TOOLS.profilePropose).toBe("ocw_profile_propose");
    expect(BUILTIN_TOOLS.skillRead).toBe("ocw_skill_read");
    expect(BUILTIN_TOOLS.connectorFind).toBe("ocw_connector_find");
    // The three 07.26 tools lead the list; 07.27 appends ocw_skill_draft (below).
    expect(BOOTSTRAP_TOOL_NAMES.slice(0, 3)).toEqual([
      "ocw_profile_propose",
      "ocw_skill_read",
      "ocw_connector_find",
    ]);
    const names = Object.values(BUILTIN_TOOLS) as string[];
    for (const name of BOOTSTRAP_TOOL_NAMES) {
      expect(
        names.filter((n) => n === name),
        name,
      ).toHaveLength(1);
      expect(isDangerousToolName(name), name).toBe(false);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(false);
      expect(isApprovableTool(name), name).toBe(false);
      expect(ToolPattern.safeParse(name).success, name).toBe(false);
    }
  });

  it("PROFILE_PROPOSE_FLAGS and CONNECTOR_FIND_FLAGS equal FILE_SEND_FLAGS; SKILL_READ_FLAGS is { untrustedOutput: false, sideEffecting: false }", () => {
    expect(PROFILE_PROPOSE_FLAGS).toEqual(FILE_SEND_FLAGS);
    expect(CONNECTOR_FIND_FLAGS).toEqual(FILE_SEND_FLAGS);
    expect(SKILL_READ_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: false });
  });

  const file = {
    scopeKind: "personal",
    scopeId: ID,
    path: "PROFILE.md",
    version: 2,
    content: "## Who you are\nAna, sales lead.\n",
    truncated: false,
  };

  it("a turn context with four memory files is refused and three pass", () => {
    expect(TurnContext.safeParse({ ...turn, memoryFiles: [file, file, file] }).success).toBe(true);
    expect(TurnContext.safeParse({ ...turn, memoryFiles: [file, file, file, file] }).success).toBe(false);
    expect(TurnMemoryFile.parse({ ...file, role: "profile" }).role).toBe("profile");
    expect(TurnMemoryFile.parse(file).role).toBeUndefined();
    expect(TurnMemoryFile.safeParse({ ...file, role: "notes" }).success).toBe(false);
  });

  const personContext = {
    displayName: "Ana Pérez",
    timeZone: "Europe/Madrid",
    orgRole: "standard",
    units: [{ name: "Sales", role: "member", leads: ["Luis Gómez"] }],
    workZoneProjects: ["Website"],
    connectorsConnected: ["Holded"],
    connectorsAvailable: ["Holded", "Linear"],
    agentName: "Ana's assistant",
    locale: "es-ES",
    currentProfile: null,
    importPath: "/agent/import",
  };
  const HASH = "a".repeat(64);
  const block = (text: string, ctx: unknown = personContext) => ({
    skill: { name: "onboarding", version: HASH, text },
    personContext: ctx,
  });

  it("an onboarding block whose skill text exceeds 32 KiB or whose person context exceeds TURN_PERSON_CONTEXT_BYTES is refused", () => {
    expect(TurnOnboardingBlock.safeParse(block("x".repeat(32_768))).success).toBe(true);
    expect(TurnOnboardingBlock.safeParse(block("x".repeat(32_769))).success).toBe(false);
    // 16,385 two-byte characters are 32,770 UTF-8 bytes: the cap counts bytes, not characters.
    expect(TurnOnboardingBlock.safeParse(block("é".repeat(16_385))).success).toBe(false);
    expect(TurnPersonContext.safeParse(personContext).success).toBe(true);
    // Phase 33 (D-03): the serialized bound is 12 KiB, room for a full 6 KiB profile beside the lists.
    expect(TURN_PERSON_CONTEXT_BYTES).toBe(12_288);
    // A person context whose JSON is exactly one byte over the bound, every field within its own cap.
    const projects = Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(200, "p"));
    const available = Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(120, "c"));
    const lists = { ...personContext, workZoneProjects: projects, connectorsAvailable: available };
    const base = JSON.stringify({ ...lists, currentProfile: "" });
    const big = {
      ...lists,
      currentProfile: "x".repeat(TURN_PERSON_CONTEXT_BYTES + 1 - new TextEncoder().encode(base).length),
    };
    expect(big.currentProfile.length).toBeLessThanOrEqual(MEMORY_LIMITS.profileBytes);
    expect(new TextEncoder().encode(JSON.stringify(big)).length).toBe(TURN_PERSON_CONTEXT_BYTES + 1);
    expect(TurnPersonContext.safeParse(big).success).toBe(false);
    expect(TurnOnboardingBlock.safeParse(block("hi", big)).success).toBe(false);
    const fits = { ...big, currentProfile: big.currentProfile.slice(1) };
    expect(TurnPersonContext.safeParse(fits).success).toBe(true);
    // Closed: no field beyond D-04's (no HR, contact or id data can ride it).
    expect(TurnPersonContext.safeParse({ ...personContext, email: "ana@example.com" }).success).toBe(false);
    expect(TurnOnboardingBlock.safeParse(block("hi", { ...personContext, salary: 1 })).success).toBe(false);
    expect(
      TurnOnboardingBlock.safeParse({
        ...block("hi"),
        skill: { name: "onboarding", version: "abc", text: "hi" },
      }).success,
    ).toBe(false);
    expect(TurnOnboardingBlock.safeParse({ ...block("hi"), extra: true }).success).toBe(false);
    // The import path is root-relative inside the app.
    expect(
      TurnPersonContext.safeParse({ ...personContext, importPath: "https://evil.example/agent" }).success,
    ).toBe(false);
    expect(TurnPersonContext.safeParse({ ...personContext, orgRole: "owner" }).success).toBe(false);
  });

  it("Phase 33 (D-03): a person context carries a 6,144-byte profile beside short lists; 6,145 bytes is refused", () => {
    const head = "## Who you are\n";
    const profile = (bytes: number) => `${head}${"a".repeat(bytes - head.length)}`;
    expect(new TextEncoder().encode(profile(MEMORY_LIMITS.profileBytes)).length).toBe(6_144);
    const full = TurnPersonContext.safeParse({
      ...personContext,
      currentProfile: profile(MEMORY_LIMITS.profileBytes),
    });
    expect(full.success).toBe(true);
    expect(full.data?.currentProfile).toBe(profile(MEMORY_LIMITS.profileBytes));
    expect(TurnOnboardingBlock.safeParse(block("hi", full.data)).success).toBe(true);
    expect(
      TurnPersonContext.safeParse({
        ...personContext,
        currentProfile: profile(MEMORY_LIMITS.profileBytes + 1),
      }).success,
    ).toBe(false);
  });

  it("importReview files carry scope-relative paths only: `/abs`, `..` and over 300 files refused", () => {
    const review = (files: unknown[], sourceLabel = "ChatGPT") => ({ importId: ID, sourceLabel, files });
    const many = Array.from({ length: 300 }, (_, i) => ({
      path: `imported/chatgpt/2026-12-11/conversations/2026-11-03-${String(i).padStart(3, "0")}.md`,
    }));
    expect(TurnImportReview.safeParse(review(many)).success).toBe(true);
    expect(TurnImportReview.safeParse(review([...many, { path: "imported/x.md" }])).success).toBe(false);
    for (const path of ["/abs/x.md", "../x.md", "a/../b.md"]) {
      expect(TurnImportReview.safeParse(review([{ path }])).success, path).toBe(false);
    }
    expect(TurnImportReview.safeParse(review([])).success).toBe(false);
    expect(TurnImportReview.safeParse(review([{ path: "a.md" }], "x".repeat(41))).success).toBe(false);
    expect(TurnImportReview.safeParse(review([{ path: "a.md" }], "x".repeat(40))).success).toBe(true);
  });

  it("skills lists at most 30 summaries (20 at 07.26, 30 since 07.27 D-22)", () => {
    const skill = (i: number) => ({
      name: `skill-${i}`,
      description: "What Tandem is and where things are.",
    });
    const thirty = Array.from({ length: 30 }, (_, i) => skill(i));
    expect(TurnContext.safeParse({ ...turn, skills: thirty }).success).toBe(true);
    expect(TurnContext.safeParse({ ...turn, skills: [...thirty, skill(30)] }).success).toBe(false);
    for (const name of ["About", "../x"]) {
      expect(TurnSkillSummary.safeParse({ name, description: "d" }).success, name).toBe(false);
    }
    expect(TurnSkillSummary.safeParse({ name: "about-ocw", description: "x".repeat(300) }).success).toBe(
      true,
    );
    expect(TurnSkillSummary.safeParse({ name: "about-ocw", description: "x".repeat(301) }).success).toBe(
      false,
    );
  });

  it("a turn carries the three blocks additively", () => {
    const full = {
      ...turn,
      onboarding: block("# Onboarding"),
      skills: [{ name: "about-ocw", description: "What Tandem is." }],
      importReview: { importId: ID, sourceLabel: "ChatGPT", files: [{ path: "imported/chatgpt/memory.md" }] },
    };
    expect(TurnContext.parse(full)).toEqual(full);
    expect(TurnContext.parse(turn)).toEqual(turn);
  });
});

describe("07.27 skill draft and turn skill blocks (D-11, D-22, D-25)", () => {
  it("BOOTSTRAP_TOOL_NAMES has exactly ocw_profile_propose, ocw_skill_read, ocw_connector_find and ocw_skill_draft, then the three connection tools, then ocw_skill_find", () => {
    expect(BUILTIN_TOOLS.skillDraft).toBe("ocw_skill_draft");
    expect([...BOOTSTRAP_TOOL_NAMES]).toEqual([
      "ocw_profile_propose",
      "ocw_skill_read",
      "ocw_connector_find",
      "ocw_skill_draft",
      "ocw_connect",
      "ocw_connections",
      "ocw_api_draft",
      "ocw_skill_find",
    ]);
    const names = Object.values(BUILTIN_TOOLS) as string[];
    expect(names.filter((n) => n === "ocw_skill_draft")).toHaveLength(1);
    // A builtin: the word "draft" never refuses it, it is never approvable and never a catalog pattern.
    expect(isDangerousToolName("ocw_skill_draft")).toBe(false);
    expect(isDangerousToolName("ocw_skill_draft", "sandbox")).toBe(false);
    expect(isApprovableTool("ocw_skill_draft")).toBe(false);
    expect(ToolPattern.safeParse("ocw_skill_draft").success).toBe(false);
  });

  it("TURN_CATALOG_TOOLS_MAX reserves slots for search, research and project proposals", () => {
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - expectedReserve);
    expect(TURN_PLATFORM_RESERVE + TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX);
  });

  const summary = (i: number) => ({ name: `skill-${i}`, description: "Supplier emails in our tone." });

  it("TurnContext.skills accepts 30 summaries and refuses 31; moreInstalled is a non-negative integer", () => {
    expect(TURN_SKILLS_LISTED_MAX).toBe(30);
    const thirty = Array.from({ length: 30 }, (_, i) => summary(i));
    expect(TurnContext.safeParse({ ...turn, skills: thirty, moreInstalled: 12 }).success).toBe(true);
    expect(TurnContext.safeParse({ ...turn, skills: [...thirty, summary(30)] }).success).toBe(false);
    // D-22: a required skill is listed first and marked.
    expect(TurnSkillSummary.parse({ ...summary(0), required: true }).required).toBe(true);
    expect(TurnSkillSummary.parse(summary(0)).required).toBeUndefined();
    expect(TurnSkillSummary.safeParse({ ...summary(0), required: "yes" }).success).toBe(false);
    expect(TurnContext.safeParse({ ...turn, moreInstalled: 0 }).success).toBe(true);
    expect(TurnContext.safeParse({ ...turn, moreInstalled: -1 }).success).toBe(false);
    expect(TurnContext.safeParse({ ...turn, moreInstalled: 1.5 }).success).toBe(false);
  });

  const invoked = (text: string) => ({ name: "supplier-emails", version: "3", text });

  it("an invoked_skill block over 64 KiB of text is refused", () => {
    expect(TURN_INVOKED_SKILL_BYTES).toBe(65_536);
    expect(TurnInvokedSkill.safeParse(invoked("x".repeat(65_536))).success).toBe(true);
    expect(TurnInvokedSkill.safeParse(invoked("x".repeat(65_537))).success).toBe(false);
    // The cap counts UTF-8 bytes, not characters.
    expect(TurnInvokedSkill.safeParse(invoked("é".repeat(32_769))).success).toBe(false);
    expect(TurnContext.safeParse({ ...turn, invokedSkill: invoked("x".repeat(65_537)) }).success).toBe(false);
    // Closed: name, version and text only; a version is 1-64 characters; the name is a skill name.
    expect(TurnInvokedSkill.safeParse({ ...invoked("hi"), path: "/tmp/x" }).success).toBe(false);
    expect(TurnInvokedSkill.safeParse({ ...invoked("hi"), version: "" }).success).toBe(false);
    expect(TurnInvokedSkill.safeParse({ ...invoked("hi"), version: "v".repeat(65) }).success).toBe(false);
    expect(TurnInvokedSkill.safeParse({ ...invoked("hi"), name: "../x" }).success).toBe(false);
    const full = {
      ...turn,
      skills: [{ ...summary(0), required: true }, summary(1)],
      moreInstalled: 4,
      invokedSkill: invoked("# Supplier emails\n"),
    };
    expect(TurnContext.parse(full)).toEqual(full);
    expect(TurnContext.parse(turn)).toEqual(turn);
  });

  it("SKILL_DRAFT_FLAGS is side-effecting and not untrusted", () => {
    expect(SKILL_DRAFT_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
    expect(SKILL_DRAFT_FLAGS).toEqual(PROFILE_PROPOSE_FLAGS);
  });
});

it("reserves the workspace and research tools while web tools use the internet capability", async () => {
  const c = await import("./index");
  const tools = [...c.OCW_WEB_TOOL_NAMES, ...c.SEARCH_TOOL_NAMES, ...c.RESEARCH_TOOL_NAMES];
  expect(tools).toEqual([
    "ocw_web_search",
    "ocw_web_read",
    "ocw_search",
    "ocw_recall",
    "ocw_memory_search",
    "ocw_research_start",
    "ocw_research_plan",
    "ocw_research_note",
    "ocw_research_finish",
  ]);
  for (const name of tools) {
    expect(Object.values(BUILTIN_TOOLS)).toContain(name);
    expect(isDangerousToolName(name)).toBe(false);
  }
  expect(c.OCW_WEB_TOOL_FLAGS).toEqual({ untrustedOutput: true, sideEffecting: false });
  expect(c.SEARCH_TOOL_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: false });
  expect(c.RESEARCH_TOOL_FLAGS).toEqual(c.SEARCH_TOOL_FLAGS);
  expect([
    c.SEARCH_TOOL_RESERVE,
    c.RESEARCH_TOOL_RESERVE,
    c.MAX_TOOL_CALLS_PER_TURN,
    c.MAX_WEB_CALLS_PER_TURN,
  ]).toEqual([3, 4, 40, 5]);
});

it("OCW-009 (ADR-0112): a turn's ordinary tool calls match the sandbox and browser budget, 40", async () => {
  const c = await import("./index");
  expect(c.MAX_TOOL_CALLS_PER_TURN).toBe(c.SANDBOX_LIMITS.callsPerTurn);
  expect(c.MAX_TOOL_CALLS_PER_TURN).toBe(40);
});

describe("07.41 and 07.44 connect by talking: three reserved bootstrap slots (D-01, T-07.41-07-04)", () => {
  it("BOOTSTRAP_TOOL_NAMES carries the connection tools and drafting, then 07.45's skill find", () => {
    expect(BUILTIN_TOOLS.connect).toBe("ocw_connect");
    expect(BUILTIN_TOOLS.connections).toBe("ocw_connections");
    expect(BOOTSTRAP_TOOL_NAMES.slice(-4)).toEqual([
      "ocw_connect",
      "ocw_connections",
      "ocw_api_draft",
      "ocw_skill_find",
    ]);
    expect(BOOTSTRAP_TOOL_NAMES).toHaveLength(8);
    // 61 before 07.41, plus two for connect, one for API drafting, one for the 07.45 skill find (D-36) and the personal
    // work tools (six with ADR-0150's and ADR-0161's), ADR-0151's ocw_teammate, then Phase 34's two personal
    // WhatsApp tools (D-03).
    expect(TURN_PLATFORM_RESERVE).toBe(61 + 2 + 1 + 1 + 1 + PERSONAL_WORK_TOOL_NAMES.length + 2 + 1);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX - 77);
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    const names = Object.values(BUILTIN_TOOLS) as string[];
    for (const name of ["ocw_connect", "ocw_connections", "ocw_api_draft"]) {
      expect(
        names.filter((n) => n === name),
        name,
      ).toHaveLength(1);
      expect(isDangerousToolName(name), name).toBe(false);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(false);
      expect(isApprovableTool(name), name).toBe(false);
      expect(ToolPattern.safeParse(name).success, name).toBe(false);
    }
  });

  it("both tools post platform cards and answer closed codes: side-effecting, trusted output", () => {
    expect(CONNECT_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
    expect(CONNECTIONS_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
  });
});

describe("07.45 ocw_skill_find in the bootstrap reserve (D-23, D-35, D-36)", () => {
  it("is the last bootstrap tool, a builtin never approvable, with the connector find flags", () => {
    expect(BUILTIN_TOOLS.skillFind).toBe("ocw_skill_find");
    expect(BOOTSTRAP_TOOL_NAMES.at(-1)).toBe("ocw_skill_find");
    expect(BOOTSTRAP_TOOL_NAMES).toHaveLength(8);
    const names = Object.values(BUILTIN_TOOLS) as string[];
    expect(names.filter((n) => n === "ocw_skill_find")).toHaveLength(1);
    expect(isDangerousToolName("ocw_skill_find")).toBe(false);
    expect(isDangerousToolName("ocw_skill_find", "sandbox")).toBe(false);
    expect(isApprovableTool("ocw_skill_find")).toBe(false);
    expect(ToolPattern.safeParse("ocw_skill_find").success).toBe(false);
    expect(SKILL_FIND_FLAGS).toEqual(CONNECTOR_FIND_FLAGS);
    expect(SKILL_FIND_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
  });

  it("TurnContext.skillCatalogHint is true or absent", () => {
    const base = TurnContext.parse(turn);
    expect(base.skillCatalogHint).toBeUndefined();
    expect(TurnContext.parse({ ...turn, skillCatalogHint: true }).skillCatalogHint).toBe(true);
    expect(TurnContext.safeParse({ ...turn, skillCatalogHint: false }).success).toBe(false);
    expect(TurnContext.safeParse({ ...turn, skillCatalogHint: "yes" }).success).toBe(false);
  });
});

describe("Phase 34 personal WhatsApp tools (D-03)", () => {
  it("are two builtins, never dangerous and never approvable, with no messaging word in their names", () => {
    expect(BUILTIN_TOOLS.whatsappRead).toBe("ocw_whatsapp_read");
    expect(BUILTIN_TOOLS.whatsappDraft).toBe("ocw_whatsapp_draft");
    const names = Object.values(BUILTIN_TOOLS) as string[];
    for (const name of [BUILTIN_TOOLS.whatsappRead, BUILTIN_TOOLS.whatsappDraft]) {
      expect(
        names.filter((n) => n === name),
        name,
      ).toHaveLength(1);
      expect(isDangerousToolName(name), name).toBe(false);
      expect(isDangerousToolName(name, "sandbox"), name).toBe(false);
      expect(isApprovableTool(name), name).toBe(false);
      expect(ToolPattern.safeParse(name).success, name).toBe(false);
      // The prohibition: no tool name carries send, message(s), messaging, sms or sessions.
      expect(name.split("_")).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^(send|messages?|messaging|sms|sessions)$/)]),
      );
    }
  });

  it("reads are untrusted output (they taint the turn); drafting is side-effecting and never reads", () => {
    expect(WHATSAPP_READ_FLAGS).toEqual({ untrustedOutput: true, sideEffecting: false });
    expect(WHATSAPP_DRAFT_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
  });

  it("the descriptions say reads are outside content and a send goes out only from its card", () => {
    expect(WHATSAPP_READ_TOOL_DESCRIPTION).toMatch(/outside content/i);
    // ADR-0189: every send waits on its card; the owner's tap or a yes to it, nothing else.
    expect(WHATSAPP_DRAFT_TOOL_DESCRIPTION).toMatch(
      /Nothing goes out until your owner taps the card or says yes to it/,
    );
    expect(WHATSAPP_DRAFT_TOOL_DESCRIPTION).not.toMatch(/permission/i);
    for (const d of [WHATSAPP_READ_TOOL_DESCRIPTION, WHATSAPP_DRAFT_TOOL_DESCRIPTION]) {
      expect(d).not.toMatch(/[{}]/);
      expect(d.length).toBeLessThanOrEqual(600);
    }
  });

  it("the reserve grew by exactly the two names and the whole budget still fits TURN_TOOLS_MAX", () => {
    expect(TURN_PLATFORM_RESERVE).toBe(expectedReserve);
    expect(TURN_PLATFORM_RESERVE).toBe(77);
    expect(TURN_PLATFORM_RESERVE + TURN_CATALOG_TOOLS_MAX).toBe(TURN_TOOLS_MAX);
    expect(TURN_CATALOG_TOOLS_MAX).toBeGreaterThan(0);
  });

  it("a turn can offer both with their flags", () => {
    const offered = {
      ...turn,
      tools: [...turn.tools, BUILTIN_TOOLS.whatsappRead, BUILTIN_TOOLS.whatsappDraft],
      toolFlags: {
        ...turn.toolFlags,
        [BUILTIN_TOOLS.whatsappRead]: WHATSAPP_READ_FLAGS,
        [BUILTIN_TOOLS.whatsappDraft]: WHATSAPP_DRAFT_FLAGS,
      },
    };
    expect(TurnContext.parse(offered)).toEqual(offered);
  });
});
