import { HR_TOOL_FLAGS, HR_TOOL_LIMITS, HR_TOOL_NAMES, HR_TOOL_SENTENCES } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentMention } from "../../lib/chat-agent-bridge";
import { controlFakeFx } from "../../testing-hr";
import { DECEMBER, type HrAgentStack, type Json, startHrAgentStack } from "../../testing-hr-agent";
import { createHrAgentService } from "../hr";
import { createPermissionService } from "../organization";
import { buildMentionEvents } from "./mentions";

/**
 * 07.19-15 (HRC-08; D-21, D-29, D-30, PD-19; ADR-0054): the HR agent's tools on the Agent Channel API. Only the
 * organization's HR agent, on a person's turn, is offered the eleven `ocw_hr_*` tools; every route re-decides the stored
 * turn as its human, the tool, the agent and the per-turn bound, and answers server-rendered text built from the engine
 * and the stored rates. Real PostgreSQL + pg-boss; the FX comes from the fake source; every name and amount is fictional.
 */

let s: HrAgentStack;
let scoutId: string;

const hrCall = (verb: string, event: Json, body: Json = {}) =>
  s.cell(`/hr/${verb}`, { eventId: event.eventId, agentId: event.agent.id, ...body });
const rows = async (q: string, params: unknown[] = []) => (await s.su.query(q, params)).rows as Json[];

/** Mara's turn in her own DM with the HR agent. */
const maraTurn = async () => s.turnOf(s.mara, await s.dmWith(s.mara, s.agentId), s.agentId);
/** Ada's (a manager's) turn in her own DM with the HR agent. */
const adaTurn = async () => s.turnOf(s.admin, await s.dmWith(s.admin, s.agentId), s.agentId);

beforeAll(async () => {
  s = await startHrAgentStack();
  const scout = await s.admin.request("POST", "/api/v1/agents", {
    name: "Scout",
    username: "scout",
    instructions: "You are Scout.",
    modelProvider: "mock",
    modelId: "mock-1",
  });
  expect(scout.status, JSON.stringify(scout.body)).toBe(200);
  scoutId = (scout.body as Json).id as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("the HR tool offer (D-30)", () => {
  it("a member's DM turn of the HR agent carries the eleven HR tools with their flags", async () => {
    const event = await maraTurn();
    for (const name of HR_TOOL_NAMES) {
      expect(event.turn.tools).toContain(name);
      expect(event.turn.toolFlags[name]).toEqual(HR_TOOL_FLAGS[name]);
    }
    const [stored] = await rows("select tools from app.agent_turns where event_id = $1", [event.eventId]);
    expect(stored!.tools).toEqual(expect.arrayContaining([...HR_TOOL_NAMES]));
  });

  it("the same message to another team bot carries no HR tool", async () => {
    const event = await s.turnOf(s.mara, await s.dmWith(s.mara, scoutId), scoutId);
    expect((event.turn.tools as string[]).filter((t) => t.startsWith("ocw_hr_"))).toEqual([]);
  });

  it("an unattended delivery of the HR agent (a consult hop, an automation run) carries no HR tool", async () => {
    const dm = await s.dmWith(s.mara, s.agentId);
    const core = s.stack.built.core;
    const perms = createPermissionService(core);
    const hr = createHrAgentService(core, perms);
    const [anchor] = await rows(
      "select id, created_at from app.messages where conversation_id = $1 order by created_at limit 1",
      [dm],
    );
    for (const trigger of ["mention", "consult", "automation"] as const) {
      const delivered: string[][] = [];
      const rollback = new Error("rollback");
      await expect(
        core.db.withTenant({ organizationId: s.orgId, userId: s.maraId }, async (tx) => {
          const mention: AgentMention = {
            organizationId: s.orgId,
            conversationId: dm,
            threadRootId: anchor!.id as string,
            messageId: anchor!.id as string,
            agentIds: [s.agentId],
            author: { kind: "user", id: s.maraId, displayName: "Mara Quill" },
            body: "what am I paid?",
            createdAt: new Date(anchor!.created_at as string).toISOString(),
            delivery: "dm",
            trigger,
          };
          for (const ev of await buildMentionEvents(tx, mention, { core, perms, hr })) {
            delivered.push([...(ev.turn?.tools ?? [])]);
          }
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      // The delivery happens (one turn), and only the person's own mention carries the HR tools.
      expect(delivered, trigger).toHaveLength(1);
      const hrTools = delivered[0]!.filter((t) => t.startsWith("ocw_hr_"));
      expect(hrTools, trigger).toEqual(trigger === "mention" ? [...HR_TOOL_NAMES] : []);
    }
  });
});

describe("ocw_hr_me (D-30)", () => {
  it("answers the asker's own record from the server: name, group, current terms and last payments", async () => {
    const event = await maraTurn();
    const res = await hrCall("me", event);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ ok: true, personal: true });
    const text = res.body!.text as string;
    expect(text).toContain("Mara Quill");
    expect(text).toContain("LatAm");
    expect(text).toContain("1,180.00 USD a month from 1 Jan 2026");
    expect(text).toContain("November 2026 · Provider · 1,180.00 USD · paid 28 Nov 2026");
    // One claim row for the turn, outside the cap of 8 (the turn's counter is untouched).
    const calls = await rows("select tool, decision from app.agent_tool_calls where event_id = $1", [
      event.eventId,
    ]);
    expect(calls).toEqual([{ tool: "ocw_hr_me", decision: "allowed" }]);
    const [turn] = await rows("select tool_calls from app.agent_turns where event_id = $1", [event.eventId]);
    expect(turn!.tool_calls).toBe(0);
  });

  it("an unknown event is 404 unknown_turn, audited without a human", async () => {
    const eventId = crypto.randomUUID();
    const res = await s.cell("/hr/me", { eventId, agentId: s.agentId });
    expect(res.status).toBe(404);
    expect(res.body?.error?.code ?? res.body?.code).toBe("unknown_turn");
    const audit = await rows(
      "select result, metadata from app.audit_events where action = 'bot.tool_call' and metadata->>'eventId' = $1",
      [eventId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      result: "denied",
      metadata: { tool: "ocw_hr_me", reason: "unknown_turn" },
    });
  });

  it("a tool the turn does not carry is not_in_turn", async () => {
    const event = await maraTurn();
    await s.su.query(
      "update app.agent_turns set tools = array_remove(tools, 'ocw_hr_me') where event_id = $1",
      [event.eventId],
    );
    const res = await hrCall("me", event);
    expect(res.body).toEqual({ ok: false, code: "not_in_turn", sentence: HR_TOOL_SENTENCES.not_in_turn });
    const calls = await rows("select decision, reason from app.agent_tool_calls where event_id = $1", [
      event.eventId,
    ]);
    expect(calls).toEqual([{ decision: "denied", reason: "not_in_turn" }]);
  });

  it("another bot's turn calling an HR route is not_hr_agent", async () => {
    const event = await s.turnOf(s.mara, await s.dmWith(s.mara, scoutId), scoutId);
    const res = await hrCall("me", event);
    expect(res.body).toEqual({ ok: false, code: "not_hr_agent", sentence: HR_TOOL_SENTENCES.not_hr_agent });
  });
});

describe("calculations, simulations and conversions are server text (D-21, D-29)", () => {
  it("ocw_hr_calc: the engine's lines for the person and month, with the breakdown and the total", async () => {
    const res = await hrCall("calc", await maraTurn(), { personId: s.people.mara, period: DECEMBER });
    expect(res.body).toMatchObject({ ok: true, personal: true });
    expect(res.body!.text).toContain("1,180.00 USD monthly");
    expect(res.body!.text).toContain("Total 1,180.00 USD");
  });

  it("ocw_hr_simulate: hypothetical terms and inputs, run in memory, nothing written", async () => {
    const before = await rows(
      "select (select count(*) from app.hr_terms)::int as terms, (select count(*) from app.hr_monthly_inputs)::int as inputs",
    );
    const res = await hrCall("simulate", await maraTurn(), {
      personId: s.people.mara,
      period: DECEMBER,
      terms: { basis: "daily", amount: "70.00", currency: "EUR" },
      inputs: { days: "22" },
    });
    expect(res.body).toMatchObject({ ok: true, personal: true });
    expect(res.body!.text).toContain("Simulation, not saved: 22 days × 70.00 EUR = 1,540.00 EUR");
    const after = await rows(
      "select (select count(*) from app.hr_terms)::int as terms, (select count(*) from app.hr_monthly_inputs)::int as inputs",
    );
    expect(after).toEqual(before);
  });

  it("ocw_hr_simulate refuses an amount the currency cannot hold", async () => {
    const res = await hrCall("simulate", await maraTurn(), {
      personId: s.people.mara,
      terms: { basis: "monthly", amount: "10.5", currency: "JPY" },
    });
    expect(res.body).toMatchObject({ ok: false, code: "invalid" });
  });

  it("ocw_hr_convert: the stored rate, divided as the source gave it, in the engine's format", async () => {
    const res = await hrCall("convert", await maraTurn(), { amount: "1000.00", from: "USD", to: "EUR" });
    expect(res.body).toEqual({
      ok: true,
      personal: false,
      text: "1,000.00 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00) = 919.95 EUR",
    });
    const other = await hrCall("convert", await maraTurn(), { amount: "10.00", from: "USD", to: "GBP" });
    expect(other.body).toEqual({
      ok: false,
      code: "fx_unavailable",
      sentence: HR_TOOL_SENTENCES.fx_unavailable,
    });
  });

  it("ocw_hr_convert with a period: a manager gets the month's frozen rate", async () => {
    const res = await hrCall("convert", await adaTurn(), {
      amount: "1180.00",
      from: "USD",
      to: "EUR",
      period: DECEMBER,
    });
    expect(res.body!.text).toBe(
      "1,180.00 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00) = 1,085.54 EUR",
    );
  });

  it("ocw_hr_fx_rate: the rate in use; a refresh is a manager's, fetched from the source and stored", async () => {
    const plain = await hrCall("fx_rate", await maraTurn(), { from: "USD", to: "EUR" });
    expect(plain.body).toMatchObject({ ok: true, personal: false });
    expect(plain.body!.text).toContain("EUR/USD 1.087015");
    expect(plain.body!.text).toContain("Airwallex, 24 Dec 2026 09:00");

    const member = await hrCall("fx_rate", await maraTurn(), { from: "USD", to: "EUR", refresh: true });
    expect(member.body).toMatchObject({ ok: false, code: "manager_only" });

    await controlFakeFx(s.stack, { airwallexRate: 1.09 });
    const before = (await rows("select count(*)::int as n from app.hr_fx_rates where month_id is null"))[0]!
      .n;
    const fresh = await hrCall("fx_rate", await adaTurn(), { from: "USD", to: "EUR", refresh: true });
    expect(fresh.body).toMatchObject({ ok: true, personal: false });
    expect(fresh.body!.text).toContain("Fresh rate, stored: EUR/USD 1.09");
    const after = (await rows("select count(*)::int as n from app.hr_fx_rates where month_id is null"))[0]!.n;
    expect(after).toBe(before + 1);
    await controlFakeFx(s.stack, { airwallexRate: 1.087015 });
  });
});

describe("the per-turn bound and the gate (PD-19)", () => {
  it(`the ${HR_TOOL_LIMITS.callsPerTurn + 1}th HR call of one turn is limit_reached; the cap of 8 is untouched`, async () => {
    const event = await maraTurn();
    for (let i = 0; i < HR_TOOL_LIMITS.callsPerTurn; i += 1) {
      const res = await hrCall(
        i % 2 === 0 ? "me" : "convert",
        event,
        i % 2 === 0
          ? {}
          : {
              amount: "1.00",
              from: "USD",
              to: "EUR",
            },
      );
      expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
    }
    const over = await hrCall("me", event);
    expect(over.body).toEqual({
      ok: false,
      code: "limit_reached",
      sentence: HR_TOOL_SENTENCES.limit_reached,
    });
    const [turn] = await rows("select tool_calls from app.agent_turns where event_id = $1", [event.eventId]);
    expect(turn!.tool_calls).toBe(0);
  });

  it("POST /tool-calls naming an HR tool is refused (HR tools only through their own routes)", async () => {
    const event = await maraTurn();
    const res = await s.cell("/tool-calls", {
      eventId: event.eventId,
      agentId: event.agent.id,
      tool: "ocw_hr_me",
      params: {},
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ allowed: false, reason: "not_in_turn" });
  });
});

describe("code review WR-01: a member's own calc applies their group's raise rules, as the month does", () => {
  it("Mara's calc of her own December equals a manager's calc of it once LatAm has a raise rule", async () => {
    const before = await hrCall("calc", await maraTurn(), { personId: s.people.mara, period: DECEMBER });
    expect(before.body).toMatchObject({ ok: true });
    const rule = await s.admin.request("POST", "/api/v1/hr/raise-rules", {
      groupId: s.groups.latam,
      kind: "after_months",
      months: 6,
      amountMinor: 130_000,
      currency: "USD",
    });
    expect(rule.status, JSON.stringify(rule.body)).toBe(200);
    try {
      const managers = await hrCall("calc", await adaTurn(), { personId: s.people.mara, period: DECEMBER });
      const own = await hrCall("calc", await maraTurn(), { personId: s.people.mara, period: DECEMBER });
      expect(managers.body).toMatchObject({ ok: true });
      // The group rule changes the amount, and the person sees exactly what a manager (and the month) sees.
      expect(managers.body!.text).not.toBe(before.body!.text);
      expect(own.body!.text).toBe(managers.body!.text);
    } finally {
      const off = await s.admin.request(
        "POST",
        `/api/v1/hr/raise-rules/${(rule.body as Json).id}/disable`,
        {},
      );
      expect(off.status, JSON.stringify(off.body)).toBe(200);
    }
  });
});

describe("code review WR-10: the HR agent is locked away from every outside channel", () => {
  /** What an HR agent's turn may carry: its HR tools, a card in its own conversation, the turn's own files. */
  const HR_AGENT_TOOLS = new Set<string>([...HR_TOOL_NAMES, "ocw_agent_card", "ocw_attachment_read"]);
  const caps = (agentId: string, body: Json) =>
    s.admin.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, body);

  it("refuses to switch on internet, memory, sandbox, browser or long tasks, or to grant tools, on the HR agent", async () => {
    for (const body of [
      { internet: true },
      { memory: true },
      { sandbox: true },
      { browser: true },
      { longTasks: true },
      { tools: [{ sourceKind: "mcp", sourceId: crypto.randomUUID(), tool: "fetch_page" }] },
    ]) {
      const res = await caps(s.agentId, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body, JSON.stringify(body)).toMatchObject({ error: { code: "hr_agent_locked" } });
    }
    const [row] = await rows("select capabilities from app.agents where id = $1", [s.agentId]);
    expect(row!.capabilities).toMatchObject({
      internet: false,
      memory: false,
      sandbox: false,
      browser: false,
    });
    // What keeps it safe stays editable; another bot is not locked.
    expect((await caps(s.agentId, { dailyLimit: 250 })).status).toBe(200);
    expect((await caps(scoutId, { memory: true })).status).toBe(200);
  });

  it("a turn of an HR agent switched on behind the API's back still carries no outside tool", async () => {
    await s.su.query(
      `update app.agents set capabilities = coalesce(capabilities, '{}'::jsonb)
         || '{"internet": true, "memory": true, "longTasks": true}'::jsonb where id = any($1::uuid[])`,
      [[s.agentId, scoutId]],
    );
    try {
      // The same switches give another bot tools beyond that set (the check below is not vacuous) …
      const scout = await s.turnOf(s.mara, await s.dmWith(s.mara, scoutId), scoutId);
      expect((scout.turn.tools as string[]).filter((t) => !HR_AGENT_TOOLS.has(t)).length).toBeGreaterThan(0);
      // … while the HR agent's turn keeps only its own, says why, and its stored turn (what every gate checks) agrees.
      const event = await maraTurn();
      const tools = event.turn.tools as string[];
      expect(tools.filter((t) => !HR_AGENT_TOOLS.has(t))).toEqual([]);
      expect(tools).toEqual(expect.arrayContaining([...HR_TOOL_NAMES]));
      expect(event.turn.memory ?? []).toEqual([]);
      expect(event.turn.task).toBeUndefined();
      expect((event.turn.withheld as Json[]).map((w) => w.reason)).toContain("hr_agent");
      const [stored] = await rows("select tools from app.agent_turns where event_id = $1", [event.eventId]);
      expect((stored!.tools as string[]).filter((t) => !HR_AGENT_TOOLS.has(t))).toEqual([]);
    } finally {
      await s.su.query(
        `update app.agents set capabilities = capabilities
           || '{"internet": false, "memory": false, "longTasks": false}'::jsonb where id = any($1::uuid[])`,
        [[s.agentId, scoutId]],
      );
    }
  });
});

describe("code review WR-02: the HR module turned off for a person holds on the agent's tools too", () => {
  const hrFor = (enabled: boolean) =>
    s.admin.request("PUT", "/api/v1/module-access", {
      module: "hr",
      scopeUnitId: null,
      subject: { kind: "user", userId: s.maraId },
      enabled,
    });

  it("no HR tool is offered, and a turn from before the switch is refused, while HR is off for the asker", async () => {
    const earlier = await maraTurn();
    const off = await hrFor(false);
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    try {
      // The REST surface refuses her (the module deny is part of `hr.read`) …
      expect((await s.mara.request("GET", "/api/v1/hr/me")).status).toBe(403);
      // … so the agent offers her no HR tool …
      const now = await maraTurn();
      expect((now.turn.tools as string[]).filter((t) => t.startsWith("ocw_hr_"))).toEqual([]);
      // … and every HR route refuses a turn that still carries them.
      for (const [verb, body] of [
        ["me", {}],
        ["history", {}],
        ["calc", { personId: s.people.mara, period: DECEMBER }],
        ["convert", { amount: "1.00", from: "USD", to: "EUR" }],
      ] as const) {
        const res = await hrCall(verb, earlier, body);
        expect(res.body, verb).toEqual({
          ok: false,
          code: "not_in_turn",
          sentence: HR_TOOL_SENTENCES.not_in_turn,
        });
      }
      // A manager is unaffected.
      expect((await hrCall("me", await adaTurn())).body).toMatchObject({ ok: true });
    } finally {
      const on = await hrFor(true);
      expect(on.status, JSON.stringify(on.body)).toBe(200);
    }
    expect((await hrCall("me", await maraTurn())).body).toMatchObject({ ok: true });
  });
});
