import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, onceInstant, REMINDER_TOOL_SENTENCES, type ReminderRefusal } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { tickOnce } from "../automation/runner";

/**
 * 07.24-31 (AGS2-05; D-16, D-18, D-19, D-23, D-31, D-32, D-34; T-0724-31-*): the reminder tools
 * (`POST /agent-channel/v1/reminders`, `/reminders/list`, `/reminders/cancel`). A personal agent, on a turn run for its
 * owner, creates a notice-only reminder directly, proposes anything that runs later as an `automation.create` the owner
 * approves, and lists and cancels only that owner's items with it; every turn's `now` is the person's own zone. Decided
 * in `agent-channel` as the turn's human, through the automation module. Real PostgreSQL + Redis + pg-boss.
 *
 * Cast (organization A): Sam Lee owns the personal agents Nova and Orbit; Scout is the organization's team bot (Sam's
 * DM with it); Alex Kim is another member; Víctor is the organization's admin. Organization B: Eve.
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;

const ZONE = "Europe/Madrid";
const NOTE = "Ask about the Q4 VAT";
const NAME = "Call the accountant";
const TOOLS = [BUILTIN_TOOLS.reminderCreate, BUILTIN_TOOLS.reminderList, BUILTIN_TOOLS.reminderCancel];
const core = () => s.stack.built.core;

/** The local wall time (`YYYY-MM-DDTHH:mm`) of `at` in `zone`. */
function localWall(at: Date, zone = ZONE): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** The local day (`YYYY-MM-DD`) `days` after today in `zone`. */
function localDay(days = 0, zone = ZONE): string {
  const d = new Date(`${localWall(new Date(), zone).slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 09:00 in Madrid five days from today: the outline's "2026-12-15T09:00", relative so the test never expires. */
const inFiveDays = () => `${localDay(5)}T09:00`;

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const count = async (text: string, values: unknown[] = []) => Number((await q(text, values))[0]?.n ?? 0);

/** `who` writes in `conversationId`; `agentId`'s one delivered turn for that message. */
async function turnIn(
  who: TestClient,
  conversationId: string,
  agentId: string,
  extra: Json = {},
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `remind me ${randomUUID().slice(0, 6)}`,
      ...extra,
    }) as Promise<Res>,
  );
  const rows = await q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
    [`cell:${s.orgA}`, msg.id, agentId],
  );
  expect(rows, `one delivered turn of ${agentId}`).toHaveLength(1);
  return rows[0]!.payload as Json;
}

/** Puts the reminder tools on a stored turn that was not offered them (the route must still decide everything). */
const forgeTools = (ev: Json) =>
  s.su.query(
    "update app.agent_turns set tools = array(select distinct unnest(tools || $2::text[])) where event_id = $1",
    [ev.eventId, TOOLS],
  );

/** Nova's turn for Sam in their DM, with the reminder tools on it. */
async function novaTurn(extra: Json = {}): Promise<Json> {
  const ev = await turnIn(s.sam, novaDm, novaId, extra);
  await forgeTools(ev);
  return ev;
}

const create = (ev: Json, body: Json) =>
  s.cell("/reminders", { eventId: ev.eventId, agentId: ev.agent.id, ...body });
const notice = (extra: Json = {}): Json => ({
  kind: "notice",
  name: NAME,
  note: NOTE,
  when: { kind: "once", runAt: inFiveDays(), timeZone: ZONE },
  ...extra,
});
const refusalOf = (code: ReminderRefusal) => ({ ok: false, code, sentence: REMINDER_TOOL_SENTENCES[code] });

const automationRow = async (id: string) =>
  (await q("select * from app.automations where id = $1", [id]))[0] as Json;
const automationsOf = (agentId: string, userId: string) =>
  count("select count(*)::int as n from app.automations where agent_id = $1 and run_as_user_id = $2", [
    agentId,
    userId,
  ]);
const audits = (action: string, eventId: string) =>
  q(
    "select actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = $1 and metadata->>'eventId' = $2 order by occurred_at",
    [action, eventId],
  );
const toolCalls = (eventId: string, tool: string = BUILTIN_TOOLS.reminderCreate) =>
  q(
    "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
    [eventId, tool],
  );

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.agent_usage_daily");
});

// ================================================================ Task 1 (tracer)

describe("tracer: Nova sets a reminder for Sam and it reaches him at the time (D-16, D-19)", () => {
  it("in Sam's turn Nova calls ocw_reminder_create {kind:'notice', name, when:{kind:'once', runAt, timeZone:'Europe/Madrid'}, note}; a reminder automation for Sam × Nova exists; audit agent.reminder.created has ids only; at that time Sam gets the reminder notice", async () => {
    const ev = await novaTurn();
    const runAt = inFiveDays();
    const res = await create(ev, notice({ when: { kind: "once", runAt, timeZone: ZONE } }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true, status: "created", automationId: expect.any(String) });
    const automationId = (res.body as Json).automationId as string;

    const instant = onceInstant(runAt, ZONE);
    const row = await automationRow(automationId);
    expect(row).toMatchObject({
      action_kind: "reminder",
      run_as_user_id: s.samId,
      created_by: s.samId,
      agent_id: novaId,
      name: NAME,
      reminder_note: NOTE,
      instructions: "",
      schedule_kind: "once",
      time_zone: ZONE,
      target_kind: "dm",
      ended_at: null,
    });
    expect(new Date(row.next_run_at as string).toISOString()).toBe(instant.toISOString());

    const [audit, ...more] = await audits("agent.reminder.created", ev.eventId as string);
    expect(more).toEqual([]);
    expect(audit).toMatchObject({
      actor_kind: "agent",
      actor_id: novaId,
      agent_id: novaId,
      user_id: s.samId,
      resource_type: "automation",
      resource_id: automationId,
      result: "success",
    });
    // Ids and flags only: never the name, the note, the time or the zone.
    expect(audit!.metadata).toEqual({
      agentId: novaId,
      automationId,
      eventId: ev.eventId,
      outsideContent: false,
    });
    expect(await toolCalls(ev.eventId as string)).toEqual([{ decision: "allowed", reason: null }]);

    // At that instant the tick fires it: one reminder notice for Sam, from Nova, with the note.
    await tickOnce(core(), instant);
    await core().jobs.drain("automation.fire");
    const notices = await q(
      `select n.* from app.notices n join app.automation_runs r on r.id = n.source_ref_id
        where n.kind = 'reminder' and r.automation_id = $1`,
      [automationId],
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      user_id: s.samId,
      agent_id: novaId,
      title: `Reminder «${NAME}»`,
      body: NOTE,
    });
  });

  it("a time 3 minutes ahead → once_too_soon with its fixed sentence, nothing created; free text in runAt → 400 from the schema", async () => {
    const before = await automationsOf(novaId, s.samId);
    const ev = await novaTurn();
    const soon = localWall(new Date(Date.now() + 3 * 60_000));
    expect(await ok(create(ev, notice({ when: { kind: "once", runAt: soon, timeZone: ZONE } })))).toEqual(
      refusalOf("once_too_soon"),
    );
    expect(await automationsOf(novaId, s.samId)).toBe(before);
    const refused = await audits("agent.reminder.refused", ev.eventId as string);
    expect(refused.map((a) => a.metadata)).toEqual([
      { agentId: novaId, eventId: ev.eventId, reason: "once_too_soon" },
    ]);

    const free = await create(ev, notice({ when: { kind: "once", runAt: "tuesday 9", timeZone: ZONE } }));
    expect(free.status).toBe(400);
    expect(await automationsOf(novaId, s.samId)).toBe(before);
  });
});
