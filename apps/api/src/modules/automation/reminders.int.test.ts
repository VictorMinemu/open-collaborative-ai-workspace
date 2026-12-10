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
