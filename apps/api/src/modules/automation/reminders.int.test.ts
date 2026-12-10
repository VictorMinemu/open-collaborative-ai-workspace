import { randomUUID } from "node:crypto";
import { NoticeList, onceInstant } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { tickOnce } from "./runner";

/**
 * 07.24-25 (AGS2-05; D-16, D-19, D-23, D-25, D-26): reminders are automations with a `reminder` action. Their run lands
 * one `reminder` notice for the owner and starts no agent run (no cell event, no turn, no message); they are personal
 * agents' only, counted against the one-off cap per person × bot, end on their end date, and a reminder draft goes
 * through the same `automation.create` approval kind. Real PostgreSQL + Redis + pg-boss. Organization A: Víctor Ruiz
 * (admin), Sam Lee (standard), the team bot Scout and Sam's personal agents Nova and Iris.
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;

const ZONE = "Europe/Madrid";
const NOTE = "Ask about the Q4 VAT";
const core = () => s.stack.built.core;
const drain = () => core().jobs.drain("automation.fire");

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

/** The local day (`YYYY-MM-DD`) `days` after `at`'s day in `zone`. */
function localDay(at: Date, days = 0, zone = ZONE): string {
  const day = localWall(at, zone).slice(0, 10);
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A daily cron whose next run is `at` (to the minute), in Madrid. */
function dailyAt(at: Date): string {
  const [hour, minute] = localWall(at).slice(11).split(":").map(Number) as [number, number];
  return `${minute} ${hour} * * *`;
}

/** A once reminder for `agentId` (Nova by default) `minutes` ahead. */
const reminder = (extra: Json = {}, minutes = 10): Json => ({
  name: "Call the accountant",
  agentId: novaId,
  actionKind: "reminder",
  reminderNote: NOTE,
  trigger: {
    kind: "schedule",
    schedule: { kind: "once", runAt: localWall(new Date(Date.now() + minutes * 60_000)), timeZone: ZONE },
  },
  target: { kind: "dm" },
  ...extra,
});

const createRes = (body: Json, as = s.sam) => as.request("POST", "/api/v1/automations", body) as Promise<Res>;

/** `as` creates an automation through REST (201) and gets its DTO. */
async function create(body: Json, as = s.sam): Promise<Json> {
  return (await ok(createRes(body, as), 201)).automation as Json;
}

async function fails(res: Promise<Res>, status: number, code: string): Promise<Json> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect((r.body as Json | null)?.error?.code, JSON.stringify(r.body)).toBe(code);
  return (r.body ?? {}) as Json;
}

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const row = async (id: string) => (await q("select * from app.automations where id = $1", [id]))[0] as Json;
const runsOf = (automationId: string) =>
  q("select * from app.automation_runs where automation_id = $1 order by scheduled_for, created_at, id", [
    automationId,
  ]);
/** Sam's `reminder` notices written for the runs of `automationId`. */
const remindersOf = (automationId: string, userId = s.samId) =>
  q(
    `select n.* from app.notices n join app.automation_runs r on r.id = n.source_ref_id
      where n.user_id = $1 and n.kind = 'reminder' and r.automation_id = $2 order by n.created_at, n.id`,
    [userId, automationId],
  );
const audits = (action: string, automationId: string) =>
  q(
    "select user_id, agent_id, metadata from app.audit_events where action = $1 and metadata->>'automationId' = $2 order by occurred_at",
    [action, automationId],
  );
const count = async (text: string, values: unknown[]) => Number((await q(text, values))[0]?.n ?? 0);
/** What a run of an agent would leave behind: events to the cell, turns, the bot's messages. */
const agentTraces = async () => ({
  cell: await count("select count(*)::int as n from app.stream_events where stream_id = $1", [
    `cell:${s.orgA}`,
  ]),
  turns: await count("select count(*)::int as n from app.agent_turns where agent_id = $1", [novaId]),
  messages: await count(
    "select count(*)::int as n from app.messages where author_kind = 'agent' and author_id = $1",
    [novaId],
  ),
});

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ---------------------------------------------------------------- Task 1: the tracer

describe("a reminder lands in Notices at its time and starts no agent run (D-16, D-25, D-26)", () => {
  it("Sam creates a once reminder 'Call the accountant' with a note for his bot; at its time the tick writes one reminder notice (title 'Reminder «Call the accountant»', body = note) and starts no turn; the automation ends 'once'", async () => {
    const body = reminder();
    const runAt = (body.trigger.schedule as Json).runAt as string;
    const instant = onceInstant(runAt, ZONE).toISOString();
    const a = await create(body);
    expect(a).toMatchObject({
      actionKind: "reminder",
      reminderNote: NOTE,
      instructions: "",
      schedule: { kind: "once", runAt, timeZone: ZONE },
      target: { kind: "dm" },
      nextRunAt: instant,
      maxRunsPerDay: 1,
      endedAt: null,
    });
    expect(await row(a.id)).toMatchObject({
      action_kind: "reminder",
      reminder_note: NOTE,
      instructions: "",
      schedule_kind: "once",
      target_kind: "dm",
      run_as_user_id: s.samId,
      agent_id: novaId,
    });
    // The note is never audited.
    expect(JSON.stringify(await audits("automation.created", a.id))).not.toContain("Q4 VAT");

    const before = await agentTraces();
    expect(await tickOnce(core(), new Date(instant))).toMatchObject({ fired: 1, skipped: 0 });
    expect(await drain()).toBe(1);

    const [run, ...moreRuns] = await runsOf(a.id);
    expect(moreRuns).toEqual([]);
    expect(run).toMatchObject({ trigger: "schedule", status: "answered", reason: null });
    expect(run!.answered_at).not.toBeNull();

    const notices = await remindersOf(a.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      user_id: s.samId,
      kind: "reminder",
      source: "reminder",
      agent_id: novaId,
      source_ref_type: "automation_run",
      source_ref_id: run!.id,
      title: "Reminder «Call the accountant»",
      body: NOTE,
      link_kind: null,
      link_conversation_id: null,
      link_ref_id: null,
      dedupe_key: `run:${run!.id}:reminder`,
      state: "open",
    });
    // Sam reads it in his Notices; the body is the note as plain text.
    const listed = NoticeList.parse(await ok(s.sam.request("GET", "/api/v1/me/notices") as Promise<Res>));
    expect(listed.items.find((n) => n.id === notices[0]!.id)).toMatchObject({
      kind: "reminder",
      title: "Reminder «Call the accountant»",
      body: NOTE,
      link: null,
    });

    // No agent run: nothing for the cell, no turn, no message from Nova (not even in Sam's DM with it).
    expect(await agentTraces()).toEqual(before);
    expect(
      await count("select count(*)::int as n from app.messages where conversation_id = $1", [novaDm]),
    ).toBe(0);

    const ended = await row(a.id);
    expect(ended).toMatchObject({ end_reason: "once", next_run_at: null, status: "active" });
    expect(ended.ended_at).not.toBeNull();
    // Ids only: never the note or the name.
    const [sent, ...moreSent] = await audits("automation.reminder_sent", a.id);
    expect(moreSent).toEqual([]);
    expect(sent).toMatchObject({ user_id: s.samId, agent_id: novaId });
    expect(sent!.metadata).toEqual({
      automationId: a.id,
      runId: run!.id,
      trigger: "schedule",
      noticeId: notices[0]!.id,
    });
  });

  it("re-running the run's fire (retry) writes no second notice (dedupe run:<runId>:reminder)", async () => {
    const a = await create(reminder({ name: "Pay the rent", reminderNote: "Transfer to the landlord" }));
    await tickOnce(core(), new Date(a.nextRunAt));
    expect(await drain()).toBe(1);
    const [run] = await runsOf(a.id);
    expect(run!.status).toBe("answered");

    // A duplicate job for an answered run changes nothing.
    await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      core().jobs.sendInTx(tx, "automation.fire", { organizationId: s.orgA, runId: run!.id }),
    );
    expect(await drain()).toBe(1);
    expect(await remindersOf(a.id)).toHaveLength(1);
    expect(await audits("automation.reminder_sent", a.id)).toHaveLength(1);

    // A fire retried after its notice was written (the run back to queued): the dedupe key holds.
    await s.su.query("update app.automation_runs set status = 'queued', answered_at = null where id = $1", [
      run!.id,
    ]);
    await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      core().jobs.sendInTx(tx, "automation.fire", { organizationId: s.orgA, runId: run!.id }),
    );
    expect(await drain()).toBe(1);
    expect(await remindersOf(a.id)).toHaveLength(1);
    expect((await runsOf(a.id))[0]).toMatchObject({ status: "answered" });
  });

  it("createReminder(tx, { userId: Sam }, { agentId: Nova, name, note, schedule }) creates the same automation", async () => {
    const runAt = localWall(new Date(Date.now() + 20 * 60_000));
    const out = await core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      s.stack.built.automation.reminders.create(
        tx,
        { userId: s.samId },
        {
          agentId: novaId,
          name: "Renew the passport",
          note: "Bring two photos",
          schedule: { kind: "once", runAt, timeZone: ZONE },
        },
      ),
    );
    expect(out).toEqual({ automationId: expect.any(String) });
    expect(await row(out.automationId)).toMatchObject({
      name: "Renew the passport",
      action_kind: "reminder",
      reminder_note: "Bring two photos",
      instructions: "",
      trigger_kind: "schedule",
      schedule_kind: "once",
      target_kind: "dm",
      dm_delivery: "same",
      agent_id: novaId,
      run_as_user_id: s.samId,
      max_runs_per_day: 1,
    });
    expect(new Date((await row(out.automationId)).next_run_at).toISOString()).toBe(
      onceInstant(runAt, ZONE).toISOString(),
    );
    expect(await audits("automation.created", out.automationId)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- Task 2: rules, end date, drafts, the cap

const patch = (id: string, body: Json, as = s.sam) =>
  as.request("PATCH", `/api/v1/automations/${id}`, body) as Promise<Res>;

describe("reminders are personal agents' only and land only as notices (D-16)", () => {
  it("a team bot → 400 reminder_not_allowed; someone else's personal agent reads as unavailable", async () => {
    await fails(createRes(reminder({ agentId: s.scoutId })), 400, "reminder_not_allowed");
    await fails(createRes(reminder(), s.alex), 400, "agent_unavailable");
    expect(
      await q("select id from app.automations where name = 'Call the accountant' and agent_id = $1", [
        s.scoutId,
      ]),
    ).toEqual([]);
  });

  it("a reminder with a prompt, a model, fan-out or a channel target → 400", async () => {
    const channel = randomUUID();
    for (const extra of [
      { instructions: "Call them and summarise" },
      { model: { provider: "mock", modelId: "mock-1" }, dmDelivery: "new_chat" },
      { fanOut: { enabled: true, perRun: 1, perDay: 1 } },
      { target: { kind: "channel", conversationId: channel } },
      { trigger: { kind: "webhook" }, inbound: { action: "post", askBot: true, config: {} } },
    ]) {
      const r = await createRes(reminder(extra));
      expect(r.status, JSON.stringify({ extra, body: r.body })).toBe(400);
    }
  });

  it("an update that would add a prompt, a model, fan-out, another target, trigger or action to a reminder → 400 reminder_not_allowed", async () => {
    const a = await create(reminder({ name: "Book the dentist" }));
    const channel = randomUUID();
    for (const change of [
      { instructions: "Call the dentist for me" },
      { model: { provider: "mock", modelId: "mock-1" } },
      { fanOut: { enabled: true } },
      { target: { kind: "channel", conversationId: channel } },
      { trigger: { kind: "webhook" }, inbound: { action: "post", askBot: true, config: {} } },
      { agentId: s.scoutId },
      { actionKind: "agent_turn", instructions: "Call the dentist for me" },
      { escalation: [{ kind: "user", id: s.victorId }] },
    ]) {
      await fails(patch(a.id, { expectedVersion: a.version, ...change }), 400, "reminder_not_allowed");
    }
    expect(await row(a.id)).toMatchObject({ version: a.version, action_kind: "reminder", instructions: "" });

    // The note and the time change like any field.
    const runAt = localWall(new Date(Date.now() + 40 * 60_000));
    const changed = (
      await ok(
        patch(a.id, {
          expectedVersion: a.version,
          reminderNote: "Ask for a cleaning too",
          trigger: { kind: "schedule", schedule: { kind: "once", runAt, timeZone: ZONE } },
        }),
      )
    ).automation as Json;
    expect(changed).toMatchObject({
      reminderNote: "Ask for a cleaning too",
      schedule: { kind: "once", runAt },
    });
    expect(await row(a.id)).toMatchObject({
      reminder_note: "Ask for a cleaning too",
      action_kind: "reminder",
    });

    // An agent run never takes a note or becomes a reminder.
    const task = await create({
      name: "Morning summary",
      agentId: novaId,
      instructions: "Summarise yesterday.",
      trigger: { kind: "schedule", schedule: { cron: "0 9 * * *", timeZone: ZONE } },
      target: { kind: "dm" },
    });
    await fails(
      patch(task.id, { expectedVersion: task.version, reminderNote: "Hi" }),
      400,
      "reminder_not_allowed",
    );
    await fails(
      patch(task.id, { expectedVersion: task.version, actionKind: "reminder", instructions: undefined }),
      400,
      "reminder_not_allowed",
    );
    await s.su.query("delete from app.automations where id = any($1::uuid[])", [[a.id, task.id]]);
  });
});

describe("a recurring reminder with an end date (D-14, D-16, D-26)", () => {
  // Only this reminder is due at the instants ticked below.
  beforeAll(async () => {
    await s.su.query("delete from app.automations where organization_id = $1 and run_as_user_id = $2", [
      s.orgA,
      s.samId,
    ]);
  });

  it("a recurring reminder with endsOn ends after its last notice: a daily one ending tomorrow writes today's and tomorrow's, then ends end_date", async () => {
    const first = new Date(Date.now() + 10 * 60_000);
    const a = await create(
      reminder({
        name: "Water the plants",
        reminderNote: "The ficus too",
        trigger: {
          kind: "schedule",
          schedule: { kind: "cron", cron: dailyAt(first), timeZone: ZONE, endsOn: localDay(first, 1) },
        },
      }),
    );
    expect(a.schedule).toMatchObject({ kind: "cron", endsOn: localDay(first, 1) });
    const today = Date.parse(a.nextRunAt);

    expect(await tickOnce(core(), new Date(today))).toMatchObject({ fired: 1 });
    expect(await drain()).toBe(1);
    const second = Date.parse((await row(a.id)).next_run_at);
    expect(second - today).toBe(86_400_000);
    expect((await row(a.id)).ended_at).toBeNull();

    expect(await tickOnce(core(), new Date(second))).toMatchObject({ fired: 1 });
    expect(await drain()).toBe(1);
    expect(await row(a.id)).toMatchObject({ end_reason: "end_date", next_run_at: null });

    expect((await tickOnce(core(), new Date(second + 86_400_000))).fired).toBe(0);
    const runs = await runsOf(a.id);
    expect(runs.map((r) => r.status)).toEqual(["answered", "answered"]);
    const notices = await remindersOf(a.id);
    expect(notices.map((n) => [n.title, n.body, n.source_ref_id])).toEqual(
      runs.map((r) => ["Reminder «Water the plants»", "The ficus too", r.id]),
    );
    await s.su.query("delete from app.automations where id = $1", [a.id]);
  });
});

describe("an automation.create draft with action reminder is shown and applied by the approval module (D-16, D-19)", () => {
  /** Sam writes to Nova in their DM; Nova's delivered turn, as the proposal entry point reads it. */
  async function novaTurn() {
    const ev = await s.turnOf(s.sam, novaDm, novaId);
    return {
      eventId: ev.eventId as string,
      agentId: novaId,
      userId: s.samId,
      conversationId: novaDm,
      messageId: ev.message.id as string,
    };
  }

  const proposeAs = (turn: Awaited<ReturnType<typeof novaTurn>>, input: Json) =>
    core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      s.stack.built.automation.proposals.propose(tx, {
        turn,
        input: { eventId: turn.eventId, agentId: turn.agentId, target: { kind: "dm" }, ...input } as never,
      }),
    );

  const requestOf = async (approvalId: string) =>
    (await q("select * from app.approval_requests where id = $1", [approvalId]))[0] as Json;
  const draftOf = async (approvalId: string) =>
    (
      await q(
        "select d.* from app.automation_drafts d join app.approval_requests r on r.resource_id = d.id where r.id = $1",
        [approvalId],
      )
    )[0] as Json;
  const decide = (approvalId: string, actionHash: string) =>
    s.sam.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
      outcome: "approved",
      actionHash,
    }) as Promise<Res>;

  it("a reminder draft with a note and a once schedule shows them in the approval view; approving creates the same reminder", async () => {
    const runAt = localWall(new Date(Date.now() + 2 * 3_600_000));
    const turn = await novaTurn();
    const out = await proposeAs(turn, {
      name: "Call the accountant",
      instructions: "",
      action: "reminder",
      note: NOTE,
      schedule: { kind: "once", runAt, timeZone: ZONE },
    });
    expect(out).toMatchObject({ ok: true, approvalId: expect.any(String) });
    const approvalId = (out as Json).approvalId as string;
    const instant = onceInstant(runAt, ZONE).toISOString();
    const draft = await draftOf(approvalId);
    expect(draft).toMatchObject({
      action_kind: "reminder",
      reminder_note: NOTE,
      instructions: "",
      schedule_kind: "once",
      schedule_cron: null,
      time_zone: ZONE,
      target_kind: "dm",
      max_runs_per_day: 1,
      status: "pending",
    });
    expect(new Date(draft.run_once_at).toISOString()).toBe(instant);

    const detail = await ok(s.sam.request("GET", `/api/v1/approvals/${approvalId}`) as Promise<Res>);
    expect(detail.view).toMatchObject({
      type: "automation_draft",
      draft: {
        name: "Call the accountant",
        instructions: "",
        actionKind: "reminder",
        reminderNote: NOTE,
        schedule: { kind: "once", runAt, timeZone: ZONE },
        target: { kind: "dm" },
        maxRunsPerDay: 1,
        status: "pending",
      },
    });
    const fields = Object.fromEntries((detail.view.fields as Json[]).map((f) => [f.label, f.value]));
    expect(fields).toMatchObject({ Bot: "Nova", Note: NOTE, "Deliver to": "Your Notices" });
    expect(fields.When).toContain(ZONE);
    expect(fields.Instructions).toBeUndefined();

    const request = await requestOf(approvalId);
    const decided = await ok(decide(approvalId, request.action_hash as string));
    expect(decided.status).toBe("applied");
    const applied = await draftOf(approvalId);
    expect(applied).toMatchObject({ status: "applied", edited: false });
    expect(await row(applied.automation_id)).toMatchObject({
      name: "Call the accountant",
      action_kind: "reminder",
      reminder_note: NOTE,
      instructions: "",
      schedule_kind: "once",
      target_kind: "dm",
      agent_id: novaId,
      run_as_user_id: s.samId,
      max_runs_per_day: 1,
    });
    expect(new Date((await row(applied.automation_id)).next_run_at).toISOString()).toBe(instant);
    await s.su.query("delete from app.automations where id = $1", [applied.automation_id]);
  });

  it("the draft hash changes when the note changes: an approval of the old one answers 409 approval_action_changed", async () => {
    const out = (await proposeAs(await novaTurn(), {
      name: "Renew the car insurance",
      instructions: "",
      action: "reminder",
      note: "Compare two quotes",
      schedule: { kind: "once", runAt: localWall(new Date(Date.now() + 3_600_000)), timeZone: ZONE },
    })) as Json;
    const request = await requestOf(out.approvalId);
    await s.su.query("update app.automation_drafts set reminder_note = 'Cancel it' where id = $1", [
      request.resource_id,
    ]);
    const r = await decide(out.approvalId, request.action_hash as string);
    expect(r.status).toBe(409);
    expect((r.body as Json).error.code).toBe("approval_action_changed");
    expect((await draftOf(out.approvalId)).status).toBe("pending");
  });

  it("an agent-run draft keeps its end date through the approval; a team bot's reminder draft is refused", async () => {
    const endsOn = localDay(new Date(), 20);
    const out = (await proposeAs(await novaTurn(), {
      name: "Weekly plan",
      instructions: "Plan my week.",
      schedule: { cron: "0 8 * * 1", timeZone: ZONE, endsOn },
    })) as Json;
    expect(out.ok).toBe(true);
    const detail = await ok(s.sam.request("GET", `/api/v1/approvals/${out.approvalId}`) as Promise<Res>);
    expect(detail.view.draft).toMatchObject({ schedule: { cron: "0 8 * * 1", timeZone: ZONE, endsOn } });
    const request = await requestOf(out.approvalId);
    expect((await ok(decide(out.approvalId, request.action_hash as string))).status).toBe("applied");
    const [created] = await q(
      "select id, action_kind, schedule_cron, ends_on::text as ends_on from app.automations where id = $1",
      [(await draftOf(out.approvalId)).automation_id],
    );
    expect(created).toMatchObject({ action_kind: "agent_turn", schedule_cron: "0 8 * * 1", ends_on: endsOn });
    await s.su.query("delete from app.automations where id = $1", [created!.id]);

    const ev = await s.turnOf(s.sam, s.samDm, s.scoutId);
    const refused = await core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      s.stack.built.automation.proposals.propose(tx, {
        turn: {
          eventId: ev.eventId,
          agentId: s.scoutId,
          userId: s.samId,
          conversationId: s.samDm,
          messageId: ev.message.id,
        },
        input: {
          eventId: ev.eventId,
          agentId: s.scoutId,
          name: "Call the accountant",
          instructions: "",
          action: "reminder",
          note: NOTE,
          schedule: { kind: "once", runAt: localWall(new Date(Date.now() + 3_600_000)), timeZone: ZONE },
          target: { kind: "dm" },
        },
      }),
    );
    expect(refused).toMatchObject({ ok: false, code: "reminder_not_allowed" });
    expect(await q("select id from app.automation_drafts where event_id = $1", [ev.eventId])).toEqual([]);
  });

  it("ocw_automation_propose proposes a once task from a clean turn, and a tainted proposing turn is still refused tainted", async () => {
    const runAt = localWall(new Date(Date.now() + 3_600_000));
    const body = (eventId: string) => ({
      eventId,
      agentId: s.scoutId,
      name: "Send the quarterly numbers",
      instructions: "Post the quarterly numbers in my DM.",
      schedule: { kind: "once", runAt, timeZone: ZONE },
      target: { kind: "dm" },
    });
    const clean = await s.turnOf(s.sam, s.samDm, s.scoutId);
    const r = await s.cell("/automations/propose", body(clean.eventId));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await draftOf((r.body as Json).approvalId)).toMatchObject({
      schedule_kind: "once",
      max_runs_per_day: 1,
    });

    const tainted = await s.turnOf(s.sam, s.samDm, s.scoutId);
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [tainted.eventId]);
    const t = await s.cell("/automations/propose", body(tainted.eventId));
    expect(t.status).toBe(403);
    expect((t.body as Json).code).toBe("tainted");
    expect(await q("select id from app.automation_drafts where event_id = $1", [tainted.eventId])).toEqual(
      [],
    );
  });
});

// ---------------------------------------------------------------- the cap (last: it fills Nova)

/** Rows written directly (as the migrator): `n` automations of one kind for Sam × `agentId`. */
async function seed(kind: "once" | "reminder" | "ended", n: number, agentId: string): Promise<void> {
  const inAMonth = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await s.su.query(
    `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, action_kind,
       instructions, reminder_note, trigger_kind, schedule_kind, time_zone, run_once_at, target_kind,
       max_runs_per_day, next_run_at, ended_at, end_reason)
     select $1, 'Seeded', $2, $3, $3, $4, $5, $6, 'schedule', 'once', $7, $8::timestamptz, 'dm', 1,
       $9::timestamptz, $10::timestamptz, $11
     from generate_series(1, $12)`,
    [
      s.orgA,
      agentId,
      s.samId,
      kind === "reminder" || kind === "ended" ? "reminder" : "agent_turn",
      kind === "once" ? "Post the numbers." : "",
      kind === "once" ? null : "Call the bank",
      ZONE,
      inAMonth,
      kind === "ended" ? null : inAMonth,
      kind === "ended" ? new Date().toISOString() : null,
      kind === "ended" ? "once" : null,
      n,
    ],
  );
}

const activeOneOffs = async (agentId: string) =>
  count(
    `select count(*)::int as n from app.automations where organization_id = $1 and run_as_user_id = $2
       and agent_id = $3 and ended_at is null and (schedule_kind = 'once' or action_kind = 'reminder')`,
    [s.orgA, s.samId, agentId],
  );

describe("the reminder cap per person × bot (D-23)", () => {
  beforeAll(async () => {
    await s.su.query("delete from app.automations where organization_id = $1 and run_as_user_id = $2", [
      s.orgA,
      s.samId,
    ]);
  });

  it("the 101st active reminder/once for Sam × bot → reminder_cap; an ended one frees a slot; another bot counts separately; the 10-automation count is untouched", async () => {
    await seed("once", 60, novaId);
    await seed("reminder", 39, novaId);
    await seed("ended", 5, novaId);
    expect(await activeOneOffs(novaId)).toBe(99);

    expect((await create(reminder())).actionKind).toBe("reminder");
    expect(await activeOneOffs(novaId)).toBe(100);
    const refused = await fails(createRes(reminder()), 409, "reminder_cap");
    expect(refused.error.details).toEqual({ max: 100 });
    // The reminder tools' entry point answers the same cap.
    await expect(
      core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
        s.stack.built.automation.reminders.create(
          tx,
          { userId: s.samId },
          {
            agentId: novaId,
            name: "One more",
            schedule: { kind: "once", runAt: localWall(new Date(Date.now() + 3_600_000)), timeZone: ZONE },
          },
        ),
      ),
    ).rejects.toMatchObject({ code: "reminder_cap" });

    // An ended one frees a slot.
    await s.su.query(
      `update app.automations set ended_at = now(), end_reason = 'once', next_run_at = null
        where id = (select id from app.automations where run_as_user_id = $1 and agent_id = $2
          and action_kind = 'reminder' and ended_at is null limit 1)`,
      [s.samId, novaId],
    );
    await create(reminder());
    await fails(createRes(reminder()), 409, "reminder_cap");

    // Sam's second personal agent counts separately.
    const iris = (
      await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Iris" }) as Promise<Res>)
    ).agent.id as string;
    expect((await create(reminder({ agentId: iris }))).actionKind).toBe("reminder");

    // Reminders never count toward the 10-automation cap of recurring agent runs.
    const usage = async () =>
      ((await ok(s.sam.request("GET", "/api/v1/automations") as Promise<Res>)) as Json).usage as Json;
    expect(await usage()).toMatchObject({ used: 0, max: 10 });
    await create({
      name: "Morning summary",
      agentId: novaId,
      instructions: "Summarise yesterday.",
      trigger: { kind: "schedule", schedule: { cron: "0 9 * * *", timeZone: ZONE } },
      target: { kind: "dm" },
    });
    expect(await usage()).toMatchObject({ used: 1, max: 10 });
  });
});
