import { randomUUID } from "node:crypto";
import {
  BUILTIN_TOOLS,
  onceInstant,
  REMINDER_CANCEL_FLAGS,
  REMINDER_CREATE_FLAGS,
  REMINDER_LIST_FLAGS,
  REMINDER_TOOL_SENTENCES,
  type ReminderRefusal,
} from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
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
  await finishFixtureTurns(s.stack, s.su, conversationId);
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

/** `agentId`'s turn for Sam in their DM; a personal agent's owner turn is offered the reminder tools. */
async function ownerTurn(conversationId: string, agentId: string, extra: Json = {}): Promise<Json> {
  const ev = await turnIn(s.sam, conversationId, agentId, extra);
  expect(ev.turn.tools).toEqual(expect.arrayContaining(TOOLS));
  return ev;
}
/** Nova's turn for Sam in their DM. */
const novaTurn = (extra: Json = {}) => ownerTurn(novaDm, novaId, extra);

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

// ================================================================ Task 2

/** A private board from the "Inspection file" template (Víctor's), read by Sam; Nova is never a member. */
let templateId: string;
async function newBoard(name: string, opts: { sam?: boolean } = {}): Promise<string> {
  const id = (
    await ok(
      s.victor.request("POST", "/api/v1/channels", {
        name,
        layout: "board",
        visibility: "private",
        templateId,
      }) as Promise<Res>,
    )
  ).id as string;
  if (opts.sam !== false) {
    await ok(
      s.victor.request("POST", `/api/v1/channels/${id}/members`, {
        kind: "user",
        id: s.samId,
      }) as Promise<Res>,
    );
  }
  return id;
}
const novaIsMember = (boardId: string) =>
  count(
    "select count(*)::int as n from app.conversation_members where conversation_id = $1 and member_kind = 'agent' and member_id = $2",
    [boardId, novaId],
  );
const BOARD_WHEN = {
  kind: "board_date",
  fieldKey: "inspection",
  offsetDays: 5,
  time: "09:00",
  timeZone: ZONE,
};
const PROMPT = "Prepare the inspection: confirm the visit and list what to bring.";
const run = (extra: Json = {}): Json => ({
  kind: "agent_run",
  name: "Prepare the inspection",
  prompt: PROMPT,
  when: { kind: "once", runAt: inFiveDays(), timeZone: ZONE },
  ...extra,
});
const draftsOf = (agentId: string) =>
  count("select count(*)::int as n from app.automation_drafts where agent_id = $1", [agentId]);
const inboxOf = async (as: TestClient) =>
  (await ok(as.request("GET", "/api/v1/approvals-inbox") as Promise<Res>)).items as Json[];
const decide = async (approvalId: string, as: TestClient = s.sam) => {
  const [request] = await q("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return ok(
    as.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
      outcome: "approved",
      actionHash: request!.action_hash,
    }) as Promise<Res>,
  );
};
const taint = (ev: Json) =>
  s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);

beforeAll(async () => {
  templateId = (
    await ok(
      s.victor.request("POST", "/api/v1/record-templates", {
        unitId: null,
        name: "Inspection file",
        fields: [
          { key: "inspection", label: "Inspection", type: "date" },
          { key: "notes", label: "Notes", type: "text" },
        ],
        columns: [
          { name: "To schedule", category: "backlog" },
          { name: "Done", category: "done" },
        ],
      }) as Promise<Res>,
    )
  ).id as string;
});

describe("anything that runs later is a proposal Sam approves; never after outside content (D-19, D-31)", () => {
  it("kind 'agent_run' (once, repeat or board_date) returns proposed {approvalId} through automation-proposals and appears in Sam's inbox; after outside content it is refused tainted", async () => {
    const board = await newBoard("inspections-proposals");
    const automationsBefore = await automationsOf(novaId, s.samId);
    const asks: Json[] = [
      run(),
      run({
        name: "Weekly supplier check",
        when: { kind: "cron", cron: "0 9 * * 1", timeZone: ZONE, endsOn: localDay(60) },
      }),
      run({ name: "Inspections soon", when: BOARD_WHEN, boardId: board }),
    ];
    const approvalIds: string[] = [];
    for (const ask of asks) {
      const ev = await novaTurn();
      const body = await ok(create(ev, ask));
      expect(body, JSON.stringify(body)).toEqual({
        ok: true,
        status: "proposed",
        approvalId: expect.any(String),
        sentence: expect.any(String),
      });
      approvalIds.push(body.approvalId as string);
    }
    // Nothing exists until Sam approves.
    expect(await automationsOf(novaId, s.samId)).toBe(automationsBefore);
    const inbox = await inboxOf(s.sam);
    for (const id of approvalIds) {
      expect(inbox.find((i) => i.type === "approval" && i.approval.id === id)?.approval).toMatchObject({
        kind: "automation.create",
        status: "pending",
      });
    }

    // After outside content: refused tainted before anything is stored; the turn is not counted.
    const drafts = await draftsOf(novaId);
    for (const ask of asks) {
      const ev = await novaTurn();
      await taint(ev);
      expect(await ok(create(ev, ask))).toEqual(refusalOf("tainted"));
      expect(await toolCalls(ev.eventId as string)).toEqual([{ decision: "denied", reason: "tainted" }]);
    }
    expect(await draftsOf(novaId)).toBe(drafts);
    expect(await automationsOf(novaId, s.samId)).toBe(automationsBefore);
  });

  it("a personal bot's board_date agent_run is a valid proposal and Sam's approval creates it (D-34)", async () => {
    const board = await newBoard("inspections-d34");
    expect(await novaIsMember(board)).toBe(0);
    const ev = await novaTurn();
    const body = await ok(
      create(
        ev,
        run({ name: "Inspections soon", when: { ...BOARD_WHEN, fieldKey: "inspection" }, boardId: board }),
      ),
    );
    expect(body).toMatchObject({ ok: true, status: "proposed" });
    const decided = await decide(body.approvalId as string);
    expect(decided.status).toBe("applied");
    const [draft] = await q(
      "select d.automation_id from app.automation_drafts d join app.approval_requests r on r.resource_id = d.id where r.id = $1",
      [body.approvalId],
    );
    const rows = await q("select * from app.automations where id = $1", [draft!.automation_id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action_kind: "agent_turn",
      target_kind: "board",
      conversation_id: board,
      board_column_id: null,
      dm_delivery: "same",
      schedule_kind: "board_date",
      board_date_field: "inspection",
      board_date_offset_days: 5,
      run_as_user_id: s.samId,
      agent_id: novaId,
      instructions: PROMPT,
    });
    // The board is only the date source: Nova never becomes a member.
    expect(await novaIsMember(board)).toBe(0);

    // A board Sam cannot read: board_not_readable, no draft.
    const hidden = await newBoard("inspections-hidden", { sam: false });
    const drafts = await draftsOf(novaId);
    const ev2 = await novaTurn();
    expect(await ok(create(ev2, run({ when: BOARD_WHEN, boardId: hidden })))).toEqual(
      refusalOf("board_not_readable"),
    );
    expect(await draftsOf(novaId)).toBe(drafts);
  });

  it("a notice reminder after outside content is created (audit outsideContent: true)", async () => {
    const ev = await novaTurn();
    await taint(ev);
    const body = await ok(create(ev, notice()));
    expect(body).toMatchObject({ ok: true, status: "created" });
    const [audit] = await audits("agent.reminder.created", ev.eventId as string);
    expect(audit!.metadata).toEqual({
      agentId: novaId,
      automationId: body.automationId,
      eventId: ev.eventId,
      outsideContent: true,
    });
    const [claim] = await audits("bot.tool_call", ev.eventId as string);
    expect(claim!.metadata).toMatchObject({ reason: null, outsideContent: true });
  });

  it("a kind 'notice' board_date ocw_reminder_create creates a per-card reminder directly", async () => {
    const board = await newBoard("inspections-notice");
    const ev = await novaTurn();
    const body = await ok(create(ev, notice({ name: "Inspections soon", when: BOARD_WHEN, boardId: board })));
    expect(body).toEqual({ ok: true, status: "created", automationId: expect.any(String) });
    expect(await automationRow(body.automationId as string)).toMatchObject({
      action_kind: "reminder",
      target_kind: "board",
      conversation_id: board,
      board_column_id: null,
      schedule_kind: "board_date",
      board_date_field: "inspection",
      run_as_user_id: s.samId,
      agent_id: novaId,
    });
    expect(await novaIsMember(board)).toBe(0);
    const [audit] = await audits("agent.reminder.created", ev.eventId as string);
    expect(Object.keys(audit!.metadata as Json).sort()).toEqual([
      "agentId",
      "automationId",
      "eventId",
      "outsideContent",
    ]);

    const before = await automationsOf(novaId, s.samId);
    const hidden = await newBoard("inspections-notice-hidden", { sam: false });
    const ev2 = await novaTurn();
    expect(await ok(create(ev2, notice({ when: BOARD_WHEN, boardId: hidden })))).toEqual(
      refusalOf("board_not_readable"),
    );
    const ev3 = await novaTurn();
    expect(
      await ok(create(ev3, notice({ when: { ...BOARD_WHEN, fieldKey: "notes" }, boardId: board }))),
    ).toEqual(refusalOf("board_date_field_unknown"));
    expect(await automationsOf(novaId, s.samId)).toBe(before);
  });
});

describe("list and cancel stay within the owner's items with this bot (D-19, T-0724-31-I, T-0724-31-E2)", () => {
  let irisId: string;
  let irisDm: string;
  let orbitId: string;
  let orbitDm: string;
  let orbitItem: string;
  let alexItem: string;
  const mine: string[] = [];

  const irisTurn = () => ownerTurn(irisDm, irisId);
  const restCreate = async (as: TestClient, body: Json) =>
    ((await ok(as.request("POST", "/api/v1/automations", body) as Promise<Res>, 201)).automation as Json)
      .id as string;
  const reminderBody = (agentId: string, name: string): Json => ({
    name,
    agentId,
    instructions: "",
    actionKind: "reminder",
    reminderNote: NOTE,
    trigger: { kind: "schedule", schedule: { kind: "once", runAt: inFiveDays(), timeZone: ZONE } },
    target: { kind: "dm" },
    maxRunsPerDay: 1,
  });
  const taskBody = (agentId: string, name: string): Json => ({
    name,
    agentId,
    instructions: PROMPT,
    trigger: { kind: "schedule", schedule: { cron: "0 9 * * 1", timeZone: ZONE } },
    target: { kind: "dm" },
    maxRunsPerDay: 1,
  });
  const list = (ev: Json) => s.cell("/reminders/list", { eventId: ev.eventId, agentId: ev.agent.id });
  const cancel = (ev: Json, automationId: string) =>
    s.cell("/reminders/cancel", { eventId: ev.eventId, agentId: ev.agent.id, automationId });

  beforeAll(async () => {
    const iris = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Iris" }) as Promise<Res>);
    irisId = iris.agent.id as string;
    irisDm = iris.dmId as string;
    await s.su.query("update app.agents set status = 'ready' where id = $1", [irisId]);
    const orbit = await ok(
      s.sam.request("POST", "/api/v1/agents/personal", { name: "Orbit" }) as Promise<Res>,
    );
    mine.push(await restCreate(s.sam, reminderBody(irisId, "Call the accountant")));
    mine.push(await restCreate(s.sam, reminderBody(irisId, "Renew the passport")));
    mine.push(await restCreate(s.sam, taskBody(irisId, "Weekly supplier check")));
    orbitId = orbit.agent.id as string;
    orbitDm = orbit.dmId as string;
    await s.su.query("update app.agents set status = 'ready' where id = $1", [orbitId]);
    orbitItem = await restCreate(s.sam, reminderBody(orbitId, "Orbit's reminder"));
    alexItem = await restCreate(s.alex, taskBody(s.scoutId, "Alex's weekly report"));
  });

  it("the owner's other agent cannot inspect or change this agent's schedule", async () => {
    const ev = await irisTurn();
    const target = { eventId: ev.eventId, agentId: irisId, automationId: orbitItem };
    for (const command of [{ action: "get" }, { action: "pause", expectedVersion: 1 }]) {
      expect(await ok(s.cell("/automations/manage", { ...target, ...command }))).toMatchObject({
        ok: false,
        code: "not_found",
      });
    }
  });

  it("list returns only Sam's items for Nova", async () => {
    const ev = await irisTurn();
    const body = await ok(list(ev));
    expect(body.ok).toBe(true);
    const items = body.items as Json[];
    expect(items.map((i) => i.automationId).sort()).toEqual([...mine].sort());
    expect(items.find((i) => i.automationId === mine[2])).toMatchObject({
      kind: "agent_run",
      name: "Weekly supplier check",
      when: { cron: "0 9 * * 1", timeZone: ZONE },
      nextRunAt: expect.any(String),
    });
    expect(items.find((i) => i.automationId === mine[0])).toMatchObject({
      kind: "notice",
      name: "Call the accountant",
      when: { kind: "once", timeZone: ZONE },
    });
    expect(await toolCalls(ev.eventId as string, BUILTIN_TOOLS.reminderList)).toEqual([
      { decision: "allowed", reason: null },
    ]);

    // Reading the platform's own records is allowed after outside content.
    const tainted = await irisTurn();
    await taint(tainted);
    expect(((await ok(list(tainted))).items as Json[]).length).toBe(3);
  });

  it("cancel ends one with end_reason 'cancelled', audit agent.reminder.cancelled", async () => {
    const ev = await irisTurn();
    const target = mine[1]!;
    expect(await ok(cancel(ev, target))).toEqual({ ok: true });
    expect(await automationRow(target)).toMatchObject({ end_reason: "cancelled", next_run_at: null });
    const done = (
      await ok(s.sam.request("GET", `/api/v1/agents/${irisId}/scheduled?tab=done`) as Promise<Res>)
    ).items as Json[];
    expect(done.map((i) => i.id)).toContain(target);
    const [audit, ...more] = await audits("agent.reminder.cancelled", ev.eventId as string);
    expect(more).toEqual([]);
    expect(audit).toMatchObject({ resource_type: "automation", resource_id: target, user_id: s.samId });
    expect(audit!.metadata).toEqual({ agentId: irisId, automationId: target, eventId: ev.eventId });

    // Sam's other bot's item, Alex's, and an unknown id read the same: not_found; nothing ends.
    for (const id of [orbitItem, alexItem, randomUUID()]) {
      expect(await ok(cancel(await irisTurn(), id))).toEqual(refusalOf("not_found"));
    }
    expect((await automationRow(orbitItem)).ended_at).toBeNull();
    expect((await automationRow(alexItem)).ended_at).toBeNull();
    // Cancelling it again: automation_ended.
    expect(await ok(cancel(await irisTurn(), target))).toEqual(refusalOf("automation_ended"));
    // Side-effecting: never after outside content.
    const tainted = await irisTurn();
    await taint(tainted);
    expect(await ok(cancel(tainted, mine[0]!))).toEqual(refusalOf("tainted"));
    expect((await automationRow(mine[0]!)).ended_at).toBeNull();
  });

  it("team bot → not_personal; Ana's turn on Sam's bot → not_owner_turn; 101st → reminder_cap", async () => {
    const scout = await turnIn(s.sam, s.samDm, s.scoutId);
    await forgeTools(scout);
    expect(await ok(create(scout, notice()))).toEqual(refusalOf("not_personal"));
    expect(await ok(list(scout))).toEqual(refusalOf("not_personal"));
    expect(await toolCalls(scout.eventId as string)).toEqual([
      { decision: "denied", reason: "not_personal" },
    ]);

    const engId = (
      await ok(s.victor.request("POST", "/api/v1/channels", { name: "eng-reminders" }) as Promise<Res>)
    ).id as string;
    await ok(s.alex.request("POST", `/api/v1/channels/${engId}/join`) as Promise<Res>);
    const forged = await irisTurn();
    await s.su.query(
      "update app.agent_turns set user_id = $2, conversation_id = $3, conversation_kind = 'channel' where event_id = $1",
      [forged.eventId, s.alexId, engId],
    );
    expect(await ok(create(forged, notice()))).toEqual(refusalOf("not_owner_turn"));
    expect(await ok(cancel(forged, mine[0]!))).toEqual(refusalOf("not_owner_turn"));

    // 100 active reminders and one-offs for Sam × Orbit (its first one above, 99 through the service); the tool's
    // 101st is refused (Sam already has the three personal agents the workspace allows).
    await core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, async (tx) => {
      for (let i = 1; i < 100; i++) {
        await s.stack.built.automation.reminders.create(
          tx,
          { userId: s.samId },
          {
            agentId: orbitId,
            name: `Reminder ${i}`,
            schedule: { kind: "once", runAt: inFiveDays(), timeZone: ZONE },
          },
        );
      }
    });
    const ev = await ownerTurn(orbitDm, orbitId);
    expect(await ok(create(ev, notice()))).toEqual(refusalOf("reminder_cap"));
    expect(await automationsOf(orbitId, s.samId)).toBe(100);
    expect(await audits("agent.reminder.refused", ev.eventId as string)).toHaveLength(1);
  });
});

// ================================================================ Task 3

describe("the tools are offered where they belong, and every turn knows the person's own date and zone (D-18, D-32)", () => {
  const hasAll = (ev: Json) => TOOLS.every((t) => (ev.turn.tools as string[]).includes(t));
  const hasNone = (ev: Json) => TOOLS.every((t) => !(ev.turn.tools as string[]).includes(t));

  it("the reminder tools are offered on personal owner turns when the dateTime capability is effective", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    expect(hasAll(ev)).toBe(true);
    expect(ev.turn.toolFlags[BUILTIN_TOOLS.reminderCreate]).toEqual(REMINDER_CREATE_FLAGS);
    expect(ev.turn.toolFlags[BUILTIN_TOOLS.reminderList]).toEqual(REMINDER_LIST_FLAGS);
    expect(ev.turn.toolFlags[BUILTIN_TOOLS.reminderCancel]).toEqual(REMINDER_CANCEL_FLAGS);
    expect(
      (await q("select tools from app.agent_turns where event_id = $1", [ev.eventId]))[0]!.tools,
    ).toEqual(expect.arrayContaining(TOOLS));
    // The other owner-turn offers keep their places.
    expect(ev.turn.tools).toEqual(
      expect.arrayContaining([BUILTIN_TOOLS.chatOpen, BUILTIN_TOOLS.ask, BUILTIN_TOOLS.notice]),
    );

    // Nova's dateTime capability off: no time in the turn, so no reminder tools either.
    await ok(
      s.sam.request("PATCH", `/api/v1/agents/${novaId}/capabilities`, { dateTime: false }) as Promise<Res>,
    );
    try {
      const off = await turnIn(s.sam, novaDm, novaId);
      expect(off.turn.now).toBeNull();
      expect(hasNone(off)).toBe(true);
    } finally {
      await ok(
        s.sam.request("PATCH", `/api/v1/agents/${novaId}/capabilities`, { dateTime: true }) as Promise<Res>,
      );
    }

    // A team bot's turn never lists them; nor does an HR-locked turn of a personal agent.
    expect(hasNone(await turnIn(s.sam, s.samDm, s.scoutId))).toBe(true);
    await s.su.query(
      `insert into app.hr_settings (organization_id, agent_id) values ($1, $2)
       on conflict (organization_id) do update set agent_id = excluded.agent_id`,
      [s.orgA, novaId],
    );
    try {
      expect(hasNone(await turnIn(s.sam, novaDm, novaId))).toBe(true);
    } finally {
      await s.su.query("update app.hr_settings set agent_id = null where organization_id = $1", [s.orgA]);
    }
  });

  it("the turn's now block carries Sam's stored zone and today's local date even when the client zone differs", async () => {
    const dateIn = (zone: string) =>
      new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeZone: zone }).format(new Date());

    // No stored zone: the client's zone, as before.
    await s.su.query("update app.person_preferences set time_zone = null where user_id = $1", [s.samId]);
    const before = await turnIn(s.sam, novaDm, novaId, { clientTimeZone: "Europe/Madrid" });
    expect(before.turn.now).toMatchObject({ timeZone: "Europe/Madrid" });
    expect(before.turn.now.local).toContain(dateIn("Europe/Madrid"));

    await ok(s.sam.request("PUT", "/api/v1/me/time-zone", { timeZone: "Pacific/Auckland" }) as Promise<Res>);
    const ev = await turnIn(s.sam, novaDm, novaId, { clientTimeZone: "Europe/Madrid" });
    expect(ev.turn.now).toMatchObject({ timeZone: "Pacific/Auckland" });
    expect(ev.turn.now.local).toContain(dateIn("Pacific/Auckland"));
    // The zone is personal data: never in the audit log.
    expect(
      await count(
        "select count(*)::int as n from app.audit_events where metadata::text like '%Pacific/Auckland%'",
      ),
    ).toBe(0);
  });
});

describe("personal automation management", () => {
  const manage = (ev: Json, input: Json) =>
    s.cell("/automations/manage", { eventId: ev.eventId, agentId: ev.agent.id, ...input });
  const when = { kind: "cron", cron: "0 18 * * *", timeZone: "America/Bogota" };
  async function fixture() {
    const ev = await novaTurn();
    const created = await ok(create(ev, run({ name: "Plaud and GitHub", when })));
    expect((await decide(created.approvalId)).status).toBe("applied");
    const [d] = await q(
      "select automation_id from app.automation_drafts d join app.approval_requests a on a.resource_id=d.id where a.id=$1",
      [created.approvalId],
    );
    return d!.automation_id as string;
  }
  it("reviews the exact change once and keeps the same Bogotá schedule and identity", async () => {
    const automationId = await fixture();
    const ev = await novaTurn();
    const prior = await automationsOf(novaId, s.samId);
    await s.su.query(
      "insert into app.automation_tool_consents (organization_id,user_id,automation_id,tool,binding) values ($1,$2,$3,'m1234abcd__read',repeat('a',64))",
      [s.orgA, s.samId, automationId],
    );
    const list = await ok(manage(ev, { action: "list" }));
    expect(list).toMatchObject({ ok: true });
    expect(list.items).toContainEqual(expect.objectContaining({ automationId, when }));
    const { item } = await ok(manage(ev, { action: "get", automationId }));
    expect(item).toMatchObject({ instructions: PROMPT, when, preapprovedToolCount: 1 });
    const instructions =
      "Check access first. Report only pending decisions or discrepancies with evidence links. Code alone does not prove completion.";
    const input = { action: "update", automationId, expectedVersion: item.version, instructions };
    const proposed = await ok(manage(ev, input));
    expect(proposed).toMatchObject({ ok: true, status: "proposed" });
    expect(await ok(manage(ev, input))).toEqual(proposed);
    expect((await automationRow(automationId)).instructions).toBe(PROMPT);
    const detail = await ok(s.sam.request("GET", "/api/v1/approvals/" + proposed.approvalId) as Promise<Res>);
    expect(JSON.stringify(detail.view)).toContain(instructions);
    expect(JSON.stringify(detail.view)).toContain("automatic tool permissions");
    expect((await s.eve.request("GET", "/api/v1/approvals/" + proposed.approvalId)).status).toBe(404);
    expect((await s.alex.request("GET", "/api/v1/approvals/" + proposed.approvalId)).status).toBe(404);
    expect((await decide(proposed.approvalId)).status).toBe("applied");
    expect(await automationsOf(novaId, s.samId)).toBe(prior);
    const after = await ok(manage(await novaTurn(), { action: "get", automationId }));
    expect(after.item).toMatchObject({
      instructions,
      when,
      version: item.version + 1,
      preapprovedToolCount: 0,
    });
    expect((await ok(manage(await novaTurn(), input))).code).toBe("version_conflict");
  });
  it("previews the local schedule, refuses a tainted turn and rejects stale approvals", async () => {
    const automationId = await fixture();
    const ev = await novaTurn();
    const preview = await ok(manage(ev, { action: "preview", when }));
    expect(preview).toMatchObject({ ok: true });
    expect(preview.next[0]).toContain("T23:00:");
    const input = { automationId, expectedVersion: (await automationRow(automationId)).version };
    const one = await ok(manage(ev, { ...input, action: "pause" }));
    const two = await ok(
      manage(ev, { ...input, action: "update", instructions: "Do not overwrite a newer version" }),
    );
    expect((await decide(one.approvalId)).status).toBe("applied");
    expect((await decide(two.approvalId)).status).toBe("failed");
    expect((await automationRow(automationId)).instructions).toBe(PROMPT);
    await taint(ev);
    expect(await ok(manage(ev, { action: "get", automationId }))).toMatchObject({
      ok: false,
      code: "tainted",
    });
  });

  it("queues one manual run only after approval, reports its actual status and prevents replay", async () => {
    const automationId = await fixture();
    const ev = await novaTurn();
    const input = {
      action: "run",
      automationId,
      expectedVersion: (await automationRow(automationId)).version,
    };
    const [a, b] = await Promise.all([ok(manage(ev, input)), ok(manage(ev, input))]);
    expect(a).toEqual(b);
    const history = async () => (await ok(manage(ev, { action: "runs", automationId }))).runs;
    expect(await history()).toHaveLength(0);
    expect((await decide(a.approvalId)).status).toBe("applied");
    expect(await history()).toMatchObject([{ trigger: "manual", status: "queued" }]);
    expect(await ok(manage(ev, input))).toMatchObject({ ok: false, code: "already_decided" });
    expect(await history()).toHaveLength(1);
  });
  it("changes the time and note on the original notice, pauses and resumes, and blocks extra authority", async () => {
    const ev = await novaTurn();
    const { automationId } = await ok(create(ev, notice({ when })));
    const next = { ...when, cron: "30 17 * * 1-5" };
    const propose = async (action: string, extra: Json = {}) =>
      ok(
        manage(await novaTurn(), {
          automationId,
          expectedVersion: (await automationRow(automationId)).version,
          action,
          ...extra,
        }),
      );
    const review = await propose("update", { when: next, reminderNote: "New reminder" });
    expect((await decide(review.approvalId)).status).toBe("applied");
    expect(await automationRow(automationId)).toMatchObject({
      schedule_cron: next.cron,
      reminder_note: "New reminder",
    });
    expect((await decide((await propose("pause")).approvalId)).status).toBe("applied");
    expect((await automationRow(automationId)).status).toBe("paused");
    expect((await decide((await propose("resume")).approvalId)).status).toBe("applied");
    expect((await automationRow(automationId)).status).toBe("active");
    expect(
      (
        await manage(await novaTurn(), {
          action: "update",
          automationId,
          expectedVersion: 1,
          instructions: "change",
          preapprovedTools: ["send"],
        })
      ).status,
    ).toBe(400);
  });
  it("exposes work status to the owner, never through another bot or a background turn", async () => {
    const status = (ev: Json) => s.cell("/work/status", { eventId: ev.eventId, agentId: ev.agent.id });
    const ev = await novaTurn();
    expect(await ok(status(ev))).toMatchObject({ ok: true, cases: [] });
    await s.su.query("update app.agent_turns set origin_kind='automation', origin_ref=$2 where event_id=$1", [
      ev.eventId,
      randomUUID(),
    ]);
    expect(await ok(status(ev))).toMatchObject({ ok: false, code: "not_in_turn" });
    expect(await ok(manage(ev, { action: "list" }))).toMatchObject({ ok: false, code: "not_in_turn" });
    const team = await turnIn(s.sam, s.samDm, s.scoutId);
    expect(await ok(status(team))).toMatchObject({ ok: false, code: "not_in_turn" });
  });
});
