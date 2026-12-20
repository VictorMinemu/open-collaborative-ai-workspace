/**
 * `ocw_hr_*` (07.19 D-30, PD-18, PD-19, HRC-08; 07.20 D-32; 07.21 D-27): fourteen thin callers of `POST /agent-channel/v1/hr/<verb>` that relay
 * the API's server-rendered text verbatim (bounded) or its sentence, and never compute an amount. A recording client
 * stands in for the API (the routes are plans 15 and 17).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ZodError, type z } from "zod";
import {
  HR_TOOL_FLAGS,
  HR_TOOL_LIMITS,
  HR_TOOL_NAMES,
  HR_TOOL_SENTENCES,
  type HrToolAnswer,
  HrToolBody,
  type HrToolName,
  type TurnContext,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError, type HrToolVerb } from "./api-client.js";
import { HR_LOCAL_SENTENCES, type HrToolContext, hrVerbOf, registerHrTools } from "./hr-tools.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { registerFull } from "./register-full.js";
import { createToolGuard } from "./tool-guard.js";

const BOT = "0199a6f0-0000-7000-8000-00000000a001";
const CONV = "0199a6f0-0000-7000-8000-00000000c0b1";
const SESSION = `agent:${openClawAgentIdFor(BOT)}:ocw:channel:${CONV}`;
const EVENT = "0199a6f0-0000-7000-8000-00000000e021";
const PERSON = "0199a6f0-0000-7000-8000-0000000000b1";
const ME_TEXT = "You are in Ops. Terms: 1,240.00 USD a month from 1 Jan 2026.\nLast payment: 2026-11, paid.";

function hrTurn(over: Partial<TurnContext> = {}): TurnContext {
  return {
    tools: ["ocw_agent_card", ...HR_TOOL_NAMES],
    toolFlags: { ocw_agent_card: { untrustedOutput: false, sideEffecting: true }, ...HR_TOOL_FLAGS },
    memory: [],
    now: null,
    maxToolCalls: 8,
    maxWebCalls: 5,
    ...over,
  };
}

type ToolResult = { content: Array<{ type: string; text: string }>; details: Record<string, unknown> };
type JsonProp = {
  type?: string;
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  enum?: string[];
  required?: string[];
  properties?: Record<string, JsonProp>;
  additionalProperties?: boolean;
};
type Tool = {
  name: string;
  label: string;
  description: string;
  parameters: {
    type: string;
    additionalProperties: boolean;
    required?: string[];
    properties: Record<string, JsonProp>;
  };
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
};
type Factory = (ctx: HrToolContext) => Tool;

const text = (r: ToolResult) => r.content.map((c) => c.text).join("");
type Recorded = { verb: HrToolVerb; body: unknown };

function setup(respond?: (verb: HrToolVerb, body: unknown) => Promise<HrToolAnswer>) {
  const calls: Recorded[] = [];
  const client = {
    async hr(verb: HrToolVerb, body: unknown) {
      calls.push({ verb, body });
      return respond ? respond(verb, body) : ({ ok: true, text: ME_TEXT, personal: true } as const);
    },
  } as unknown as AgentChannelClient;
  let clientOn = true;
  const guard = createToolGuard({ client: () => client });
  const registered: Array<{ factory: Factory; opts: { name: string } }> = [];
  const logs: string[] = [];
  registerHrTools(
    {
      registerTool: (factory: Factory, opts: { name: string }) => registered.push({ factory, opts }),
    } as never,
    {
      guard,
      client: () => (clientOn ? client : null),
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    },
  );
  const tool = (name: HrToolName) => {
    const r = registered.find((x) => x.opts.name === name);
    if (!r) throw new Error(`${name} not registered`);
    return r.factory({ sessionKey: SESSION, agentId: openClawAgentIdFor(BOT) });
  };
  const begin = (t: TurnContext = hrTurn()) =>
    guard.beginTurn(SESSION, { eventId: EVENT, agentId: BOT, turn: t, conversationId: CONV });
  return {
    calls,
    registered,
    tool,
    begin,
    logs,
    disconnect: () => {
      clientOn = false;
    },
  };
}

/** The keys and required keys of a mirror body, without the turn's ids (the plugin fills those). */
function bodyKeys(name: HrToolName): { keys: string[]; required: string[] } {
  const shape = (HrToolBody[name] as unknown as z.ZodObject).shape as Record<string, z.ZodType>;
  const keys = Object.keys(shape).filter((k) => k !== "eventId" && k !== "agentId");
  return { keys, required: keys.filter((k) => !shape[k]?.safeParse(undefined).success) };
}

describe("ocw_hr_* tracer (07.19 D-30): a turn's call reaches /hr/<verb> and the answer comes back verbatim", () => {
  it("ocw_hr_me posts exactly {eventId, agentId} to the me route and returns the API's text, unchanged", async () => {
    const { calls, begin, tool } = setup();
    begin();
    const r = await tool("ocw_hr_me").execute("tc-1", {});
    expect(calls).toEqual([{ verb: "me", body: { eventId: EVENT, agentId: BOT } }]);
    expect(text(r)).toBe(ME_TEXT);
    expect(r.details).toEqual({ ok: true, personal: true });
  });

  it("a refusal returns the API's sentence verbatim, with its code", async () => {
    const sentence = "Personal HR data is only shared in a private chat with the HR agent.";
    const { begin, tool } = setup(async () => ({ ok: false, code: "personal_dm_only", sentence }));
    begin();
    const r = await tool("ocw_hr_me").execute("tc-1", {});
    expect(text(r)).toBe(sentence);
    expect(r.details).toEqual({ ok: false, code: "personal_dm_only" });
  });

  it("07.20 (D-32): ocw_hr_time posts the strict body to the time route and relays the API's text verbatim", async () => {
    const week = "Week of 2 Nov 2026: 38 h 30 min worked of 40 h.\nMon 2 Nov: in 09:00, out 17:30.";
    const { calls, begin, tool } = setup(async () => ({ ok: true, text: week, personal: true }));
    begin();
    const r = await tool("ocw_hr_time").execute("tc-1", { weekOf: "2026-11-04", date: null });
    expect(calls).toEqual([{ verb: "time", body: { eventId: EVENT, agentId: BOT, weekOf: "2026-11-04" } }]);
    expect(text(r)).toBe(week);
    expect(r.details).toEqual({ ok: true, personal: true });
  });

  it("07.21 (D-27): ocw_hr_profile posts the strict body to the profile route and relays the API's text verbatim", async () => {
    const card = "Proposed. Lina confirms the profile on the card in her private chat.";
    const { calls, begin, tool } = setup(async () => ({
      ok: true,
      text: card,
      personal: true,
      approvalId: "0199a6f0-0000-7000-8000-0000000000d2",
    }));
    begin();
    const propose = { legal_name: "Lina Sol", address: "1 Example Street" };
    const r = await tool("ocw_hr_profile").execute("tc-1", { personId: null, propose });
    expect(calls).toEqual([{ verb: "profile", body: { eventId: EVENT, agentId: BOT, propose } }]);
    expect(text(r)).toBe(card);
    expect(r.details).toEqual({
      ok: true,
      personal: true,
      approvalId: "0199a6f0-0000-7000-8000-0000000000d2",
    });
  });

  it("a text over textMaxChars is cut at 4000 characters", async () => {
    const long = "a".repeat(4500);
    const { begin, tool } = setup(async () => ({ ok: true, text: long, personal: false }));
    begin();
    const r = await tool("ocw_hr_month").execute("tc-1", {});
    expect(HR_TOOL_LIMITS.textMaxChars).toBe(4000);
    expect(text(r)).toBe("a".repeat(4000));
  });
});

describe("ocw_hr_*: the fourteen definitions", () => {
  it("registers the fourteen names in HR_TOOL_NAMES order, each with a closed schema matching the mirror body", () => {
    const { registered, tool } = setup();
    expect(registered).toHaveLength(14);
    expect(registered.map((r) => r.opts.name)).toEqual([...HR_TOOL_NAMES]);
    for (const name of HR_TOOL_NAMES) {
      const t = tool(name);
      expect(t.name).toBe(name);
      expect(t.label.length).toBeGreaterThan(0);
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.parameters.type).toBe("object");
      expect(t.parameters.additionalProperties).toBe(false);
      const { keys, required } = bodyKeys(name);
      expect(Object.keys(t.parameters.properties), name).toEqual(keys);
      expect(t.parameters.required ?? [], name).toEqual(required);
      for (const forbidden of ["eventId", "agentId", "userId", "conversationId"]) {
        expect(Object.keys(t.parameters.properties), `${name} ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("07.20 (D-32): the time and absences descriptions say what they show and that personal data stays private", () => {
    const { tool } = setup();
    expect(tool("ocw_hr_time").description).toMatch(
      /^Your own hours for a day, a week or a month; managers may name a person\./u,
    );
    expect(tool("ocw_hr_absences").description).toMatch(
      /^Your own time-off balances and requests; managers may name a person\./u,
    );
    for (const name of ["ocw_hr_time", "ocw_hr_absences"] as const) {
      expect(tool(name).description, name).toMatch(/Personal data is answered only in a private chat\./u);
    }
    expect(tool("ocw_hr_time").parameters.properties.date).toMatchObject({ type: "string", format: "date" });
    expect(tool("ocw_hr_time").parameters.properties.period?.pattern).toBe("^\\d{4}-(0[1-9]|1[0-2])$");
    expect(tool("ocw_hr_absences").parameters.properties.year).toMatchObject({
      type: "integer",
      minimum: 2000,
      maximum: 2100,
    });
  });

  it("07.21 (D-22, D-27): the profile description and its closed propose schema", () => {
    const { tool } = setup();
    expect(tool("ocw_hr_profile").description).toBe(
      "Read or propose a person's HR profile (legal name, ID, address …). With no personId: your own. Managers " +
        "may name a person. Propose sends a summary card the person confirms. Personal: only in a private chat.",
    );
    expect(tool("ocw_hr_profile").parameters.required).toBeUndefined();
    expect(tool("ocw_hr_profile").parameters.properties.personId).toMatchObject({
      type: "string",
      format: "uuid",
    });
    expect(tool("ocw_hr_profile").parameters.properties.propose).toMatchObject({
      type: "object",
      maxProperties: 20,
      propertyNames: { pattern: "^[a-z][a-z0-9_]{1,31}$" },
      additionalProperties: { type: "string", maxLength: 1000 },
    });
  });

  it("the calc and simulate descriptions tell the model to quote the answer, never its own arithmetic", () => {
    const { tool } = setup();
    expect(tool("ocw_hr_calc").description).toBe(
      "Compute a person's month with the HR engine. Quote the answer's text, never your own arithmetic.",
    );
    expect(tool("ocw_hr_simulate").description).toMatch(/never your own arithmetic/u);
  });

  it("the schemas carry the mirror's bounds and enums", () => {
    const { tool } = setup();
    expect(tool("ocw_hr_people").parameters.properties.query?.maxLength).toBe(80);
    expect(tool("ocw_hr_people").parameters.properties.status?.enum).toEqual([
      "onboarding",
      "active",
      "left",
    ]);
    expect(tool("ocw_hr_history").parameters.properties.months).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 12,
    });
    const terms = tool("ocw_hr_simulate").parameters.properties.terms;
    expect(terms?.additionalProperties).toBe(false);
    expect(terms?.required).toEqual(["basis", "amount", "currency"]);
    expect(terms?.properties?.basis?.enum).toEqual(["monthly", "daily", "hourly", "per_unit", "invoice"]);
    expect(terms?.properties?.currency?.enum).toContain("EUR");
    expect(tool("ocw_hr_convert").parameters.properties.from?.enum).toContain("USD");
    expect(tool("ocw_hr_propose").parameters.properties.change).toMatchObject({
      type: "object",
      required: ["kind"],
    });
    expect(tool("ocw_hr_propose").parameters.properties.note?.maxLength).toBe(HR_TOOL_LIMITS.noteMaxChars);
    expect(tool("ocw_hr_ask").parameters.properties.question).toMatchObject({
      minLength: 1,
      maxLength: HR_TOOL_LIMITS.questionMaxChars,
    });
  });

  it("verbs are the names without ocw_hr_", () => {
    expect(HR_TOOL_NAMES.map(hrVerbOf)).toEqual([
      "me",
      "people",
      "person",
      "month",
      "history",
      "calc",
      "simulate",
      "convert",
      "fx_rate",
      "propose",
      "ask",
      "time",
      "absences",
      "profile",
    ]);
  });
});

describe("ocw_hr_*: bodies", () => {
  it("each tool posts the turn's ids with the model's fields to its own verb", async () => {
    const { calls, begin, tool } = setup();
    begin();
    const cases: Array<[HrToolName, Record<string, unknown>]> = [
      ["ocw_hr_people", { query: "ana", status: "active" }],
      ["ocw_hr_person", { personId: PERSON }],
      ["ocw_hr_month", { period: "2026-11" }],
      ["ocw_hr_history", { personId: PERSON, months: 3 }],
      ["ocw_hr_calc", { personId: PERSON }],
      [
        "ocw_hr_simulate",
        {
          personId: PERSON,
          terms: { basis: "daily", amount: "60", currency: "EUR" },
          inputs: { days: "21", missedDays: "1" },
        },
      ],
      ["ocw_hr_convert", { amount: "1240.00", from: "USD", to: "EUR" }],
      ["ocw_hr_fx_rate", { from: "USD", to: "EUR", refresh: true }],
      ["ocw_hr_ask", { personId: PERSON, question: "How many days did you work in November?" }],
      ["ocw_hr_time", {}],
      ["ocw_hr_time", { weekOf: "2026-11-02", personId: PERSON }],
      ["ocw_hr_absences", { year: 2027 }],
      ["ocw_hr_absences", { personId: PERSON }],
      ["ocw_hr_profile", {}],
      ["ocw_hr_profile", { personId: PERSON }],
      ["ocw_hr_profile", { propose: { legal_name: "Lina Sol" } }],
    ];
    for (const [name, params] of cases) await tool(name).execute("tc", params);
    expect(calls).toEqual(
      cases.map(([name, params]) => ({
        verb: hrVerbOf(name),
        body: { eventId: EVENT, agentId: BOT, ...params },
      })),
    );
  });

  it("ocw_hr_propose passes change through unchanged (opaque, nested nulls kept) with its note", async () => {
    const { calls, begin, tool } = setup(async () => ({
      ok: true,
      text: "Proposed. A manager confirms it on the card.",
      personal: false,
      approvalId: "0199a6f0-0000-7000-8000-0000000000d1",
    }));
    begin();
    const change = {
      kind: "terms.add",
      personId: PERSON,
      effectiveFrom: "2027-01-01",
      basis: "monthly",
      amountMinor: 130000,
      currency: "USD",
      reason: "Raise to Worker",
      extra: { nested: null, list: [1, "2"] },
    };
    const r = await tool("ocw_hr_propose").execute("tc", { change, note: "Agreed in the review" });
    expect(calls).toEqual([
      { verb: "propose", body: { eventId: EVENT, agentId: BOT, change, note: "Agreed in the review" } },
    ]);
    expect(text(r)).toBe("Proposed. A manager confirms it on the card.");
    expect(r.details).toEqual({
      ok: true,
      personal: false,
      approvalId: "0199a6f0-0000-7000-8000-0000000000d1",
    });
  });

  it("an optional field sent as null is the same as leaving it out", async () => {
    const { calls, begin, tool } = setup();
    begin();
    await tool("ocw_hr_month").execute("tc", { period: null });
    expect(calls).toEqual([{ verb: "month", body: { eventId: EVENT, agentId: BOT } }]);
  });

  it("invalid arguments are refused locally with the mirror's invalid sentence and no request", async () => {
    const { calls, begin, tool } = setup();
    begin();
    const cases: Array<[HrToolName, unknown]> = [
      ["ocw_hr_me", { eventId: EVENT }],
      ["ocw_hr_me", { agentId: BOT }],
      ["ocw_hr_me", { userId: PERSON }],
      ["ocw_hr_person", { personId: "Ana" }],
      ["ocw_hr_person", {}],
      ["ocw_hr_people", { query: "x".repeat(81) }],
      ["ocw_hr_month", { period: "2026-13" }],
      ["ocw_hr_history", { months: 13 }],
      ["ocw_hr_history", { months: 2.5 }],
      ["ocw_hr_simulate", { personId: PERSON, terms: { basis: "monthly", amount: 1240, currency: "USD" } }],
      ["ocw_hr_convert", { amount: "1,240.00", from: "USD", to: "EUR" }],
      ["ocw_hr_fx_rate", { from: "usd", to: "EUR" }],
      ["ocw_hr_propose", { change: { personId: PERSON } }],
      ["ocw_hr_propose", { change: { kind: "terms.add", blob: "x".repeat(HR_TOOL_LIMITS.changeMaxBytes) } }],
      ["ocw_hr_propose", { change: { kind: "x" }, note: "n".repeat(HR_TOOL_LIMITS.noteMaxChars + 1) }],
      ["ocw_hr_ask", { personId: PERSON, question: "   " }],
      ["ocw_hr_ask", { personId: PERSON, question: "q".repeat(HR_TOOL_LIMITS.questionMaxChars + 1) }],
      ["ocw_hr_me", "not an object"],
      ["ocw_hr_time", { date: "2026-11-03", period: "2026-11" }],
      ["ocw_hr_time", { date: "2026-11-31" }],
      ["ocw_hr_time", { personId: "Ana" }],
      ["ocw_hr_absences", { year: 1999 }],
      ["ocw_hr_absences", { typeKey: "vacation" }],
      ["ocw_hr_profile", { propose: { "Legal Name": "Lina Sol" } }],
      ["ocw_hr_profile", { propose: { legal_name: "x".repeat(1001) } }],
      [
        "ocw_hr_profile",
        { propose: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f_${i}`, "x"])) },
      ],
      ["ocw_hr_profile", { values: { legal_name: "Lina Sol" } }],
    ];
    for (const [name, params] of cases) {
      const r = await tool(name).execute("tc", params);
      expect(text(r), `${name} ${JSON.stringify(params).slice(0, 60)}`).toBe(HR_TOOL_SENTENCES.invalid);
      expect(r.details).toEqual({ ok: false, code: "invalid" });
    }
    expect(calls).toHaveLength(0);
  });
});

describe("ocw_hr_*: what the plugin decides itself", () => {
  it("no active turn: the fixed no-turn sentence, no request", async () => {
    const { calls, tool } = setup();
    const r = await tool("ocw_hr_me").execute("tc", {});
    expect(text(r)).toBe(HR_LOCAL_SENTENCES.no_turn);
    expect(r.details).toEqual({ ok: false, code: "no_turn" });
    expect(calls).toHaveLength(0);
  });

  it("a turn that does not offer the tool: not_in_turn, no request", async () => {
    const { calls, begin, tool } = setup();
    begin(hrTurn({ tools: ["ocw_agent_card", "ocw_hr_me"] }));
    const r = await tool("ocw_hr_calc").execute("tc", { personId: PERSON });
    expect(text(r)).toBe(HR_TOOL_SENTENCES.not_in_turn);
    expect(r.details).toEqual({ ok: false, code: "not_in_turn" });
    expect(calls).toHaveLength(0);
  });

  it("no client, a network error or a 5xx: the unreachable sentence", async () => {
    const offline = setup();
    offline.begin();
    offline.disconnect();
    expect(text(await offline.tool("ocw_hr_me").execute("tc", {}))).toBe(HR_LOCAL_SENTENCES.unreachable);
    expect(offline.calls).toHaveLength(0);
    for (const error of [
      new TypeError("fetch failed"),
      new AgentChannelHttpError(503, "/hr/me", "POST /hr/me → 503"),
      new AgentChannelHttpError(404, "/hr/me", "POST /hr/me → 404"),
    ]) {
      const { begin, tool } = setup(async () => {
        throw error;
      });
      begin();
      const r = await tool("ocw_hr_me").execute("tc", {});
      expect(text(r)).toBe(HR_LOCAL_SENTENCES.unreachable);
      expect(r.details).toEqual({ ok: false, code: "unreachable" });
    }
  });

  it("an answer the mirror cannot read: the unreadable sentence", async () => {
    const { begin, tool } = setup(async () => {
      throw new ZodError([]);
    });
    begin();
    const r = await tool("ocw_hr_me").execute("tc", {});
    expect(text(r)).toBe(HR_LOCAL_SENTENCES.unreadable);
    expect(r.details).toEqual({ ok: false, code: "unreadable" });
  });

  it("an ended turn (404 unknown_turn): the mirror's unknown_turn sentence", async () => {
    const { begin, tool } = setup(async () => {
      throw new AgentChannelHttpError(404, "/hr/me", "POST /hr/me → 404", "unknown_turn");
    });
    begin();
    const r = await tool("ocw_hr_me").execute("tc", {});
    expect(text(r)).toBe(HR_TOOL_SENTENCES.unknown_turn);
    expect(r.details).toEqual({ ok: false, code: "unknown_turn" });
  });

  it("logs carry the turn's id and codes only: never the answer, a question, a note or a change", async () => {
    const { begin, tool, logs } = setup();
    begin();
    await tool("ocw_hr_me").execute("tc", {});
    await tool("ocw_hr_ask").execute("tc", { personId: PERSON, question: "Secret question about pay" });
    await tool("ocw_hr_propose").execute("tc", { change: { kind: "terms.add", reason: "secret reason" } });
    const all = logs.join("\n");
    expect(all).toContain(EVENT);
    for (const secret of ["1,240.00", "Secret question", "secret reason", PERSON]) {
      expect(all).not.toContain(secret);
    }
  });

  it("the plugin never handles an amount: no number formatting in hr-tools.ts", () => {
    const source = readFileSync(path.join(import.meta.dirname, "hr-tools.ts"), "utf8");
    expect(source).not.toMatch(/toFixed|parseFloat|toLocaleString|Intl\.NumberFormat/u);
  });
});

describe("register-full wires the HR family next to the task tools", () => {
  it("registerFull registers the fourteen HR tools", () => {
    const names: string[] = [];
    registerFull(
      {
        registerTool: (_factory: unknown, opts: { name: string }) => names.push(opts.name),
        on: () => {},
        registerHook: () => {},
        logger: {},
      } as never,
      createToolGuard({ client: () => null }),
      () => null,
    );
    for (const name of HR_TOOL_NAMES) expect(names).toContain(name);
    expect(names.indexOf("ocw_hr_me")).toBe(names.indexOf("ocw_subagent_result") + 1);
  });
});
