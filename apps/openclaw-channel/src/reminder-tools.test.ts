/**
 * `ocw_reminder_create`, `ocw_reminder_list`, `ocw_reminder_cancel` (07.24 D-18, D-19, D-31). The tracer drives the
 * registered tools through a real Agent Channel client against the fake Agent Channel API over HTTP; the renderings and
 * the local refusals use a recording client. The mirror's parity with the contracts is in plugin-contract.test.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentChannelReminderCancel,
  type AgentChannelReminderCancelResponse,
  type AgentChannelReminderCreate,
  type AgentChannelReminderCreateResponse,
  AgentChannelReminderCreateResponse as AgentChannelReminderCreateResponseSchema,
  type AgentChannelReminderList,
  type AgentChannelReminderListResponse,
  REMINDER_NOTE_MAX,
  REMINDER_TOOL_DESCRIPTIONS,
  REMINDER_TOOL_SENTENCES,
  ReminderRefusal,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError, createAgentChannelClient } from "./api-client.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import {
  createReminderTools,
  REMINDER_CANCEL_TOOL,
  REMINDER_CREATE_TOOL,
  REMINDER_LIST_TOOL,
  REMINDER_LOCAL_SENTENCES,
  type ReminderToolContext,
  registerReminderTools,
} from "./reminder-tools.js";
import {
  FAKE_ERROR_CANARY,
  FAKE_REMINDER_APPROVAL_ID,
  FAKE_REMINDER_ID,
  type FakeAgentChannelApi,
  startFakeAgentChannelApi,
} from "./testing/fake-agent-channel-api.js";
import { createToolGuard } from "./tool-guard.js";

const BOT = "0199a6f0-0000-7000-8000-00000000a026";
const DM = "0199a6f0-0000-7000-8000-00000000c026";
const SESSION = `agent:${openClawAgentIdFor(BOT)}:ocw:direct:${DM}`;
const EVENT = "0199a6f0-0000-7000-8000-00000000e026";
const AUTOMATION = "0199a6f0-0000-7000-8000-00000000a0f1";
const APPROVAL = "0199a6f0-0000-7000-8000-00000000a0f2";
const BOARD = "0199a6f0-0000-7000-8000-00000000b0a1";
const SIDE = { untrustedOutput: false, sideEffecting: true };
const READ = { untrustedOutput: false, sideEffecting: false };
const NO_TURN = "There is no active conversation turn, so I can't use this tool now.";
const TOOLS = [REMINDER_CREATE_TOOL, REMINDER_LIST_TOOL, REMINDER_CANCEL_TOOL] as const;

/** The model's own params: a local wall time and the person's IANA zone, never an instant. */
const NOTICE_REMINDER = {
  kind: "notice",
  name: "Call the accountant",
  note: "Ask about Q4",
  when: { kind: "once", runAt: "2026-12-15T09:00", timeZone: "Europe/Madrid" },
} as const;
const AGENT_RUN = {
  kind: "agent_run",
  name: "Weekly report",
  prompt: "Summarise the week's sales for me.",
  when: { kind: "cron", cron: "0 9 * * 1", timeZone: "Europe/Madrid", endsOn: "2027-03-31" },
} as const;
const BOARD_DATE = {
  kind: "notice",
  name: "Inspections soon",
  when: {
    kind: "board_date",
    fieldKey: "inspection",
    offsetDays: 5,
    time: "09:00",
    timeZone: "Europe/Madrid",
  },
  boardId: BOARD,
} as const;

/** A personal bot's turn for its owner: the card tool and the three reminder tools. */
function ownerTurn(over: Partial<TurnContext> = {}): TurnContext {
  return {
    tools: ["ocw_agent_card", ...TOOLS],
    toolFlags: {
      ocw_agent_card: SIDE,
      [REMINDER_CREATE_TOOL]: SIDE,
      [REMINDER_LIST_TOOL]: READ,
      [REMINDER_CANCEL_TOOL]: SIDE,
    },
    memory: [],
    now: null,
    maxToolCalls: 8,
    maxWebCalls: 5,
    ...over,
  };
}

type ToolResult = { content: Array<{ type: string; text: string }>; details: Record<string, unknown> };
type JsonSchema = {
  type?: string;
  additionalProperties?: boolean;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  minLength?: number;
  maxLength?: number;
  enum?: string[];
  minimum?: number;
  maximum?: number;
};
type Tool = {
  name: string;
  label: string;
  description: string;
  parameters: JsonSchema;
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
};
type Factory = (ctx: ReminderToolContext) => Tool;

const text = (r: ToolResult) => r.content.map((c) => c.text).join("");

function setup(client: () => AgentChannelClient | null): {
  tool: (name: string) => Tool;
  begin: (t?: TurnContext, tainted?: boolean) => void;
  registered: Array<{ name: string }>;
  logs: string[];
} {
  const guard = createToolGuard({ client });
  const registered: Array<{ factory: Factory; opts: { name: string } }> = [];
  const logs: string[] = [];
  registerReminderTools(
    {
      registerTool: (factory: Factory, opts: { name: string }) => registered.push({ factory, opts }),
    } as never,
    { guard, client, logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } },
  );
  const tool = (name: string) => {
    const r = registered.find((x) => x.opts.name === name);
    if (!r) throw new Error(`${name} is not registered`);
    return r.factory({ sessionKey: SESSION, agentId: openClawAgentIdFor(BOT) });
  };
  const begin = (t: TurnContext = ownerTurn(), tainted = false) =>
    guard.beginTurn(SESSION, { eventId: EVENT, agentId: BOT, turn: t, conversationId: DM, tainted });
  return { tool, begin, registered: registered.map((r) => r.opts), logs };
}

describe("the reminder tools through a real client and the fake Agent Channel API (tracer)", () => {
  let api: FakeAgentChannelApi;

  beforeEach(async () => {
    api = await startFakeAgentChannelApi({ agents: [], providers: [] });
  });

  afterEach(async () => {
    await api.close();
  });

  const real = () => {
    const client = createAgentChannelClient({ apiUrl: api.url, token: () => api.token });
    return setup(() => client);
  };
  const knobs = (body: unknown) =>
    fetch(`${api.url}/__test/reminders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("create sends local date-time + zone and never a parsed date: the model's params reach the API unchanged, plus the turn's eventId and agentId", async () => {
    const { tool, begin } = real();
    begin();
    const r = await tool(REMINDER_CREATE_TOOL).execute("call_1", NOTICE_REMINDER);
    expect(api.reminderCreates).toEqual([{ eventId: EVENT, agentId: BOT, ...NOTICE_REMINDER }]);
    // The zone and the wall time travel as the model wrote them: no instant, no offset, no "Z", no default zone.
    expect(api.reminderCreates[0]?.when).toEqual({
      kind: "once",
      runAt: "2026-12-15T09:00",
      timeZone: "Europe/Madrid",
    });
    expect(JSON.stringify(api.reminderCreates)).not.toMatch(/Z"|[+-]\d{2}:\d{2}"|T09:00:00/u);
    expect(r.details).toEqual({ ok: true, status: "created", automationId: FAKE_REMINDER_ID });
    expect(text(r)).toBe(REMINDER_LOCAL_SENTENCES.created(FAKE_REMINDER_ID));
    // An agent run and a board date are sent as given too; the plugin never picks created or proposed itself.
    await tool(REMINDER_CREATE_TOOL).execute("call_2", AGENT_RUN);
    await tool(REMINDER_CREATE_TOOL).execute("call_3", BOARD_DATE);
    expect(api.reminderCreates.slice(1)).toEqual([
      { eventId: EVENT, agentId: BOT, ...AGENT_RUN },
      { eventId: EVENT, agentId: BOT, ...BOARD_DATE },
    ]);
  });

  it("a proposed result returns the API sentence telling the person to approve it; a refusal is its sentence", async () => {
    const { tool, begin } = real();
    begin();
    const sentence = "Sent to your owner for approval: they approve it in Approvals before it starts.";
    await knobs({ answers: { create: { ok: true, status: "proposed", approvalId: APPROVAL, sentence } } });
    const proposed = await tool(REMINDER_CREATE_TOOL).execute("call_1", AGENT_RUN);
    expect(text(proposed)).toBe(sentence);
    expect(proposed.details).toEqual({ ok: true, status: "proposed", approvalId: APPROVAL });
    await knobs({
      answers: {
        create: { ok: false, code: "reminder_cap", sentence: REMINDER_TOOL_SENTENCES.reminder_cap },
      },
    });
    const capped = await tool(REMINDER_CREATE_TOOL).execute("call_2", NOTICE_REMINDER);
    expect(text(capped)).toBe(REMINDER_TOOL_SENTENCES.reminder_cap);
    expect(capped.details).toEqual({ ok: false, code: "reminder_cap" });
    // The fake's own default for an agent run is a proposal too (the real API decides that, never the plugin).
    await knobs({});
    const byDefault = await tool(REMINDER_CREATE_TOOL).execute("call_3", AGENT_RUN);
    expect(byDefault.details).toEqual({
      ok: true,
      status: "proposed",
      approvalId: FAKE_REMINDER_APPROVAL_ID,
    });
  });

  it("list and cancel send only the turn's eventId and the automation id", async () => {
    const { tool, begin } = real();
    begin();
    const listed = await tool(REMINDER_LIST_TOOL).execute("call_1", {});
    expect(api.reminderLists).toEqual([{ eventId: EVENT, agentId: BOT }]);
    expect(text(listed)).toBe(REMINDER_LOCAL_SENTENCES.list_empty);
    const cancelled = await tool(REMINDER_CANCEL_TOOL).execute("call_2", { automationId: AUTOMATION });
    expect(api.reminderCancels).toEqual([{ eventId: EVENT, agentId: BOT, automationId: AUTOMATION }]);
    expect(text(cancelled)).toBe(REMINDER_LOCAL_SENTENCES.cancelled);
    expect(cancelled.details).toEqual({ ok: true, automationId: AUTOMATION });
  });

  it("a 5xx and an ended turn are fixed sentences, never the API's body", async () => {
    const { tool, begin } = real();
    begin();
    await knobs({ status: 503 });
    const down = await tool(REMINDER_CREATE_TOOL).execute("call_1", NOTICE_REMINDER);
    expect(text(down)).toBe(REMINDER_LOCAL_SENTENCES.unreachable.create);
    expect(JSON.stringify(down)).not.toContain(FAKE_ERROR_CANARY);
    await knobs({});
    api.endTurn(EVENT);
    for (const [name, params] of [
      [REMINDER_CREATE_TOOL, NOTICE_REMINDER],
      [REMINDER_LIST_TOOL, {}],
      [REMINDER_CANCEL_TOOL, { automationId: AUTOMATION }],
    ] as const) {
      const gone = await tool(name).execute("call_2", params);
      expect(text(gone), name).toBe(REMINDER_LOCAL_SENTENCES.unknown_turn);
      expect(JSON.stringify(gone)).not.toContain(FAKE_ERROR_CANARY);
    }
  });

  it("the fake routes are strict like the real ones: a person, a conversation or a model in a body is a 400", async () => {
    const post = (route: string, body: unknown) =>
      fetch(`${api.url}/agent-channel/v1${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const ids = { eventId: EVENT, agentId: BOT };
    for (const extra of [{ userId: BOT }, { conversationId: DM }, { model: "x" }]) {
      expect((await post("/reminders", { ...ids, ...NOTICE_REMINDER, ...extra })).status).toBe(400);
      expect((await post("/reminders/list", { ...ids, ...extra })).status).toBe(400);
      expect((await post("/reminders/cancel", { ...ids, automationId: AUTOMATION, ...extra })).status).toBe(
        400,
      );
    }
    expect((await post("/reminders/cancel", ids)).status).toBe(400);
  });
});

type Recorded = {
  creates: AgentChannelReminderCreate[];
  lists: AgentChannelReminderList[];
  cancels: AgentChannelReminderCancel[];
};

/** A client that records the bodies and answers each method's `respond` (default: created, an empty list, cancelled). */
function recording(
  respond: {
    create?: (b: AgentChannelReminderCreate) => Promise<AgentChannelReminderCreateResponse>;
    list?: (b: AgentChannelReminderList) => Promise<AgentChannelReminderListResponse>;
    cancel?: (b: AgentChannelReminderCancel) => Promise<AgentChannelReminderCancelResponse>;
  } = {},
) {
  const calls: Recorded = { creates: [], lists: [], cancels: [] };
  const client = {
    reminderCreate: async (body: AgentChannelReminderCreate) => {
      calls.creates.push(structuredClone(body));
      if (respond.create) return respond.create(body);
      return { ok: true, status: "created", automationId: AUTOMATION } as const;
    },
    reminderList: async (body: AgentChannelReminderList) => {
      calls.lists.push(structuredClone(body));
      if (respond.list) return respond.list(body);
      return { ok: true, items: [] } as const;
    },
    reminderCancel: async (body: AgentChannelReminderCancel) => {
      calls.cancels.push(structuredClone(body));
      if (respond.cancel) return respond.cancel(body);
      return { ok: true } as const;
    },
  } as unknown as AgentChannelClient;
  return { calls, ...setup(() => client) };
}

describe("the reminder tools: schemas, renderings and local refusals", () => {
  it("registers the three tools with the contracts' descriptions and closed schemas", () => {
    const { registered, tool } = recording();
    expect(registered).toEqual(TOOLS.map((name) => ({ name })));
    const create = tool(REMINDER_CREATE_TOOL);
    expect(create.description).toBe(REMINDER_TOOL_DESCRIPTIONS.create);
    expect(create.parameters.additionalProperties).toBe(false);
    expect(Object.keys(create.parameters.properties ?? {})).toEqual([
      "kind",
      "name",
      "note",
      "prompt",
      "when",
      "boardId",
    ]);
    expect(create.parameters.required).toEqual(["kind", "name", "when"]);
    expect(create.parameters.properties?.kind?.enum).toEqual(["notice", "agent_run"]);
    expect(create.parameters.properties?.note?.maxLength).toBe(REMINDER_NOTE_MAX);
    const when = create.parameters.properties?.when;
    expect(when?.additionalProperties).toBe(false);
    expect(when?.properties?.kind?.enum).toEqual(["once", "cron", "board_date"]);
    expect(when?.properties?.offsetDays).toMatchObject({ minimum: 0, maximum: 60 });
    const list = tool(REMINDER_LIST_TOOL);
    expect(list.description).toBe(REMINDER_TOOL_DESCRIPTIONS.list);
    expect(list.parameters).toMatchObject({ type: "object", additionalProperties: false, properties: {} });
    const cancel = tool(REMINDER_CANCEL_TOOL);
    expect(cancel.description).toBe(REMINDER_TOOL_DESCRIPTIONS.cancel);
    expect(Object.keys(cancel.parameters.properties ?? {})).toEqual(["automationId"]);
    expect(cancel.parameters.required).toEqual(["automationId"]);
  });

  it("free text, offsets, seconds and impossible dates are refused by the mirror schema before any request", async () => {
    const { calls, begin, tool, logs } = recording();
    begin();
    const create = tool(REMINDER_CREATE_TOOL);
    const at = (when: Record<string, unknown>) => ({ ...NOTICE_REMINDER, when });
    const zone = "Europe/Madrid";
    const cases: Array<[unknown, string]> = [
      [at({ kind: "once", runAt: "tuesday 9", timeZone: zone }), REMINDER_LOCAL_SENTENCES.bad_when],
      [at({ kind: "once", runAt: "2026-12-15T09:00:00", timeZone: zone }), REMINDER_LOCAL_SENTENCES.bad_when],
      [at({ kind: "once", runAt: "2026-12-15T09:00Z", timeZone: zone }), REMINDER_LOCAL_SENTENCES.bad_when],
      [
        at({ kind: "once", runAt: "2026-12-15T09:00+01:00", timeZone: zone }),
        REMINDER_LOCAL_SENTENCES.bad_when,
      ],
      [at({ kind: "once", runAt: "2026-02-30T09:00", timeZone: zone }), REMINDER_LOCAL_SENTENCES.bad_when],
      [at({ kind: "once", runAt: "2026-12-15T09:00" }), REMINDER_LOCAL_SENTENCES.bad_when],
      [
        at({ kind: "once", runAt: "2026-12-15T09:00", timeZone: "+01:00" }),
        REMINDER_LOCAL_SENTENCES.bad_when,
      ],
      [
        at({ kind: "once", runAt: "2026-12-15T09:00", timeZone: "Mars/Olympus" }),
        REMINDER_LOCAL_SENTENCES.bad_when,
      ],
      [at({ kind: "cron", cron: "every monday", timeZone: zone }), REMINDER_LOCAL_SENTENCES.bad_when],
      [
        at({ kind: "cron", cron: "0 9 * * 1", timeZone: zone, endsOn: "next month" }),
        REMINDER_LOCAL_SENTENCES.bad_when,
      ],
      [{ ...NOTICE_REMINDER, kind: "later" }, REMINDER_LOCAL_SENTENCES.bad_kind],
      [{ ...NOTICE_REMINDER, name: " " }, REMINDER_LOCAL_SENTENCES.bad_name],
      [{ ...NOTICE_REMINDER, note: "n".repeat(REMINDER_NOTE_MAX + 1) }, REMINDER_LOCAL_SENTENCES.bad_note],
      [{ ...NOTICE_REMINDER, prompt: "Do it." }, REMINDER_LOCAL_SENTENCES.bad_prompt],
      [{ ...AGENT_RUN, prompt: undefined }, REMINDER_LOCAL_SENTENCES.bad_prompt],
      [{ ...AGENT_RUN, note: "x" }, REMINDER_LOCAL_SENTENCES.bad_note],
      [{ ...BOARD_DATE, boardId: undefined }, REMINDER_LOCAL_SENTENCES.bad_board],
      [{ ...NOTICE_REMINDER, boardId: BOARD }, REMINDER_LOCAL_SENTENCES.bad_board],
      [{ ...BOARD_DATE, boardId: "the inspections board" }, REMINDER_LOCAL_SENTENCES.bad_board],
      [{ ...NOTICE_REMINDER, userId: BOT }, REMINDER_LOCAL_SENTENCES.extra_keys.create],
      [{ ...NOTICE_REMINDER, model: "gpt" }, REMINDER_LOCAL_SENTENCES.extra_keys.create],
      ["remind me tuesday", REMINDER_LOCAL_SENTENCES.bad_kind],
    ];
    for (const [params, sentence] of cases) {
      const r = await create.execute("call_1", params);
      expect(text(r), JSON.stringify(params).slice(0, 120)).toBe(sentence);
      expect(r.details.ok).toBe(false);
    }
    expect(calls.creates).toEqual([]);
    expect(text(await tool(REMINDER_LIST_TOOL).execute("call_2", { userId: BOT }))).toBe(
      REMINDER_LOCAL_SENTENCES.extra_keys.list,
    );
    for (const params of [{}, { automationId: "my reminder" }, { automationId: AUTOMATION, userId: BOT }]) {
      expect(text(await tool(REMINDER_CANCEL_TOOL).execute("call_3", params))).toMatch(
        /^(?:automationId must be|That tool only takes)/u,
      );
    }
    expect(calls.lists).toEqual([]);
    expect(calls.cancels).toEqual([]);
    // Logs carry ids and codes only: never a name, a note, a prompt or a time.
    const all = logs.join("\n");
    expect(all).not.toMatch(/accountant|Q4|tuesday|Madrid/u);
  });

  it("a model's null for an optional field is the same as leaving it out; nothing else is changed", async () => {
    const { calls, begin, tool } = recording();
    begin();
    await tool(REMINDER_CREATE_TOOL).execute("call_1", {
      ...AGENT_RUN,
      note: null,
      boardId: null,
      when: { ...AGENT_RUN.when, endsOn: null },
    });
    expect(calls.creates).toEqual([
      {
        eventId: EVENT,
        agentId: BOT,
        ...AGENT_RUN,
        when: { kind: "cron", cron: "0 9 * * 1", timeZone: "Europe/Madrid" },
      },
    ]);
  });

  it("created names the automation id; proposed is the API's sentence (a fixed one when it sends none); logs ids only", async () => {
    const created = recording();
    created.begin();
    const r1 = await created.tool(REMINDER_CREATE_TOOL).execute("call_1", NOTICE_REMINDER);
    expect(text(r1)).toBe(REMINDER_LOCAL_SENTENCES.created(AUTOMATION));
    expect(text(r1)).toContain(AUTOMATION);
    expect(created.logs.join("\n")).toContain(EVENT);
    expect(created.logs.join("\n")).not.toMatch(/accountant|Q4/u);
    const sentence = "Your owner approves it in Approvals before it starts.";
    const proposed = recording({
      create: async () => ({ ok: true, status: "proposed", approvalId: APPROVAL, sentence }),
    });
    proposed.begin();
    expect(text(await proposed.tool(REMINDER_CREATE_TOOL).execute("call_1", AGENT_RUN))).toBe(sentence);
    const bare = recording({ create: async () => ({ ok: true, status: "proposed", approvalId: APPROVAL }) });
    bare.begin();
    const r2 = await bare.tool(REMINDER_CREATE_TOOL).execute("call_1", AGENT_RUN);
    expect(text(r2)).toBe(REMINDER_LOCAL_SENTENCES.proposed(APPROVAL));
    expect(text(r2)).toMatch(/Approvals/u);
    const odd = recording({
      create: async () => ({
        ok: true,
        status: "proposed",
        approvalId: APPROVAL,
        sentence: "Approve it.\nIn Approvals.",
      }),
    });
    odd.begin();
    expect(text(await odd.tool(REMINDER_CREATE_TOOL).execute("call_1", AGENT_RUN))).toBe(
      "Approve it. In Approvals.",
    );
  });

  it("the list renders the items as returned (local times and zones as stored, ids for cancel)", async () => {
    const { begin, tool } = recording({
      list: async () => ({
        ok: true,
        items: [
          {
            automationId: AUTOMATION,
            kind: "notice",
            name: "Call the accountant",
            when: { kind: "once", runAt: "2026-12-15T09:00", timeZone: "Europe/Madrid" },
            nextRunAt: "2026-12-15T08:00:00.000Z",
          },
          {
            automationId: APPROVAL,
            kind: "agent_run",
            name: "Weekly report",
            when: { cron: "0 9 * * 1", timeZone: "Europe/Madrid", endsOn: "2027-03-31" },
            nextRunAt: null,
          },
          {
            automationId: BOARD,
            kind: "notice",
            name: "Inspections soon",
            when: {
              kind: "board_date",
              fieldKey: "inspection",
              offsetDays: 5,
              time: "09:00",
              timeZone: "Europe/Madrid",
            },
            nextRunAt: "2026-12-11T08:00:00.000Z",
          },
        ],
      }),
    });
    begin();
    const r = await tool(REMINDER_LIST_TOOL).execute("call_1", undefined);
    const lines = text(r).split("\n");
    expect(lines[0]).toBe(REMINDER_LOCAL_SENTENCES.list_header);
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain(AUTOMATION);
    expect(lines[1]).toContain("2026-12-15T09:00 Europe/Madrid");
    expect(lines[1]).toContain("2026-12-15T08:00:00.000Z");
    expect(lines[2]).toContain("0 9 * * 1");
    expect(lines[2]).toContain("2027-03-31");
    expect(lines[3]).toContain("inspection");
    expect(r.details).toEqual({ ok: true, count: 3 });
  });

  it("every refusal renders exactly its fixed sentence; an unknown code from a newer API reads the API's one-line sentence", async () => {
    for (const code of ReminderRefusal.options) {
      const refuse = async () => ({ ok: false as const, code, sentence: REMINDER_TOOL_SENTENCES[code] });
      const { begin, tool } = recording({ create: refuse, list: refuse, cancel: refuse });
      begin();
      for (const [name, params] of [
        [REMINDER_CREATE_TOOL, NOTICE_REMINDER],
        [REMINDER_LIST_TOOL, {}],
        [REMINDER_CANCEL_TOOL, { automationId: AUTOMATION }],
      ] as const) {
        const r = await tool(name).execute("call_1", params);
        expect(text(r), `${name} ${code}`).toBe(REMINDER_TOOL_SENTENCES[code]);
        expect(r.details).toEqual({ ok: false, code });
      }
    }
    const newer = recording({
      create: async () => ({ ok: false, code: "brand_new", sentence: "Not now.\nReally." }),
    });
    newer.begin();
    expect(text(await newer.tool(REMINDER_CREATE_TOOL).execute("call_1", NOTICE_REMINDER))).toBe(
      "Not now. Really.",
    );
  });

  it("a refusal thrown with the API's {ok: false, code, sentence} body (403 tainted) renders the same fixed sentence", async () => {
    const { begin, tool } = recording({
      create: async () => {
        throw new AgentChannelHttpError(403, "/reminders", "403", "tainted", undefined, undefined, {
          ok: false,
          code: "tainted",
          sentence: REMINDER_TOOL_SENTENCES.tainted,
        });
      },
    });
    begin(ownerTurn(), true);
    expect(text(await tool(REMINDER_CREATE_TOOL).execute("call_1", AGENT_RUN))).toBe(
      REMINDER_TOOL_SENTENCES.tainted,
    );
  });

  it("no turn, a turn that does not offer the tool, no client, a network failure and an unreadable answer are fixed sentences", async () => {
    const { calls, begin, tool } = recording();
    expect(text(await tool(REMINDER_CREATE_TOOL).execute("call_1", NOTICE_REMINDER))).toBe(NO_TURN);
    begin(ownerTurn({ tools: ["ocw_agent_card"] }));
    for (const name of TOOLS) {
      expect(text(await tool(name).execute("call_2", {})), name).toBe(REMINDER_TOOL_SENTENCES.not_in_turn);
    }
    expect(calls).toEqual({ creates: [], lists: [], cancels: [] });
    const none = setup(() => null);
    none.begin();
    expect(text(await none.tool(REMINDER_LIST_TOOL).execute("call_1", {}))).toBe(
      REMINDER_LOCAL_SENTENCES.unreachable.list,
    );
    const down = recording({
      cancel: async () => {
        throw new TypeError("fetch failed");
      },
    });
    down.begin();
    expect(text(await down.tool(REMINDER_CANCEL_TOOL).execute("call_1", { automationId: AUTOMATION }))).toBe(
      REMINDER_LOCAL_SENTENCES.unreachable.cancel,
    );
    const bad = recording({
      create: async () => AgentChannelReminderCreateResponseSchema.parse({ ok: true, status: "created" }),
    });
    bad.begin();
    expect(text(await bad.tool(REMINDER_CREATE_TOOL).execute("call_1", NOTICE_REMINDER))).toBe(
      REMINDER_LOCAL_SENTENCES.unreadable.create,
    );
  });

  it("the plugin never computes an instant: reminder-tools.ts has no date parsing or arithmetic", () => {
    const source = readFileSync(path.join(import.meta.dirname, "reminder-tools.ts"), "utf8");
    expect(source).not.toMatch(/new Date\(|Date\.parse|Date\.now|Temporal|getTimezoneOffset/u);
  });
});

describe("createReminderTools (the registered factories)", () => {
  it("builds the same three tools the registration registers", () => {
    const guard = createToolGuard({ client: () => null });
    const ctx: ReminderToolContext = { sessionKey: SESSION, agentId: openClawAgentIdFor(BOT) };
    const built = createReminderTools({ guard, client: () => null });
    expect(built.map((b) => b.name)).toEqual([...TOOLS]);
    for (const b of built) {
      const t = b.factory(ctx);
      expect(t.name).toBe(b.name);
      expect(t.description).toBe(setup(() => null).tool(b.name).description);
    }
  });
});
