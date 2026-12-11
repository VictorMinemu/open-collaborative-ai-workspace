import { AutomationCancelResponse, ScheduledList } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { tickOnce } from "./runner";

/**
 * 07.24-18 (AGS2-04, AGS2-05; D-20, D-26): the Scheduled page's data and its Cancel, over real PostgreSQL + Redis.
 * `GET /agents/:agentId/scheduled?tab=upcoming|done` lists the person's own schedule-triggered reminders and agent runs on
 * one agent (never a webhook, mail or digest automation); `POST /automations/:id/cancel` ends one (kept, under Done).
 * Organization A: Víctor Ruiz (admin), Sam Lee and Alex Kim (standard), the team bot Scout and Sam's personal agent
 * Nova; organization B: Eve (admin).
 */

let s: SandboxStack;
let novaId: string;

const ZONE = "Europe/Madrid";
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

/** A daily cron whose next run is `at` (to the minute), in Madrid. */
function dailyAt(at: Date): string {
  const [hour, minute] = localWall(at).slice(11).split(":").map(Number) as [number, number];
  return `${minute} ${hour} * * *`;
}

const cronBody = (agentId: string, name: string, cron: string): Json => ({
  name,
  agentId,
  instructions: "Summarise yesterday.",
  trigger: { kind: "schedule", schedule: { cron, timeZone: ZONE } },
  target: { kind: "dm" },
  maxRunsPerDay: 24,
});

const onceBody = (agentId: string, name: string, at: Date): Json => ({
  name,
  agentId,
  instructions: "Post the quarterly numbers in my DM.",
  trigger: { kind: "schedule", schedule: { kind: "once", runAt: localWall(at), timeZone: ZONE } },
  target: { kind: "dm" },
  maxRunsPerDay: 1,
});

/** `as` creates an automation through REST (201) and gets its DTO. */
async function create(body: Json, as = s.sam): Promise<Json> {
  return (await ok(as.request("POST", "/api/v1/automations", body) as Promise<Res>, 201)).automation as Json;
}

async function fails(res: Promise<Res>, status: number, code?: string): Promise<Json> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  if (code) expect((r.body as Json | null)?.error?.code, JSON.stringify(r.body)).toBe(code);
  return (r.body ?? {}) as Json;
}

const scheduledRes = (agentId: string, tab?: "upcoming" | "done", as = s.sam) =>
  as.request("GET", `/api/v1/agents/${agentId}/scheduled${tab ? `?tab=${tab}` : ""}`) as Promise<Res>;

/** The list, checked against its contract. */
async function scheduled(agentId: string, tab?: "upcoming" | "done", as = s.sam): Promise<Json[]> {
  const body = await ok(scheduledRes(agentId, tab, as));
  return ScheduledList.parse(body).items as Json[];
}

const ids = (items: Json[]) => items.map((i) => i.id as string);

const cancel = (id: string, as = s.sam) =>
  as.request("POST", `/api/v1/automations/${id}/cancel`) as Promise<Res>;

const row = async (id: string) =>
  (await s.su.query("select * from app.automations where id = $1", [id])).rows[0] as Json;

const sql = (text: string, values: unknown[]) => s.su.query(text, values);

const audits = async (action: string, automationId: string) =>
  (
    await s.su.query(
      "select resource_type, resource_id, user_id, metadata from app.audit_events where action = $1 and metadata->>'automationId' = $2 order by occurred_at",
      [action, automationId],
    )
  ).rows as Json[];

const updates = async (userId: string, automationId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'automation.updated' and payload->>'automationId' = $2 order by seq",
      [`user:${userId}`, automationId],
    )
  ).rows.map((r) => r.payload as Json);

const runsOf = async (automationId: string) =>
  (await s.su.query("select id from app.automation_runs where automation_id = $1", [automationId])).rows;

/** A stored once agent run turned into a reminder (REST serves reminders from plan 07.24-25). */
async function asReminder(id: string, note: string) {
  await sql(
    "update app.automations set action_kind = 'reminder', instructions = '', reminder_note = $2 where id = $1",
    [id, note],
  );
}

/** A stored schedule automation turned into another trigger (webhook or mail; their REST setup is out of scope). */
async function asInbound(id: string, kind: "webhook" | "mail") {
  await sql(
    `update app.automations set trigger_kind = $2, schedule_kind = 'cron', schedule_cron = null, time_zone = null,
       run_once_at = null, next_run_at = null, inbound_action = 'post' where id = $1`,
    [id, kind],
  );
}

async function endedAt(id: string, reason: "once" | "cancelled", at: Date) {
  await sql("update app.automations set ended_at = $2, end_reason = $3, next_run_at = null where id = $1", [
    id,
    at.toISOString(),
    reason,
  ]);
}

beforeAll(async () => {
  s = await startSandboxStack();
  novaId = (await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)).agent
    .id as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ---------------------------------------------------------------- Task 1: Upcoming and Done

describe("Sam's reminders and scheduled tasks for one agent, Upcoming and Done (D-20, D-26)", () => {
  let reminder: Json;
  let cron: Json;
  let attention: Json;
  let paused: Json;
  let webhook: Json;
  let mail: Json;
  let digest: Json;
  let yesterdays: Json;
  let todays: Json;

  beforeAll(async () => {
    const now = Date.now();
    cron = await create(cronBody(novaId, "Morning summary", dailyAt(new Date(now + 2 * 3_600_000))));
    reminder = await create(onceBody(novaId, "Call the accountant", new Date(now + 3_600_000)));
    await asReminder(reminder.id, "Ask about the Q4 invoices.");
    paused = await create(cronBody(novaId, "Weekly review", "0 3 * * 1"));
    await ok(s.sam.request("POST", `/api/v1/automations/${paused.id}/pause`) as Promise<Res>);
    attention = await create(cronBody(novaId, "Backup check", "30 1 * * *"));
    await sql("update app.automations set status = 'needs_attention' where id = $1", [attention.id]);
    webhook = await create(cronBody(novaId, "Webhook orders", "0 4 * * *"));
    await asInbound(webhook.id, "webhook");
    mail = await create(cronBody(novaId, "Mail intake", "0 5 * * *"));
    await asInbound(mail.id, "mail");
    digest = await create(cronBody(novaId, "Daily digest", "0 6 * * *"));
    await sql("update app.automations set action_kind = 'digest' where id = $1", [digest.id]);
    yesterdays = await create(onceBody(novaId, "Send the deck", new Date(now + 3 * 3_600_000)));
    await endedAt(yesterdays.id, "once", new Date(now - 86_400_000));
    todays = await create(onceBody(novaId, "Book the flights", new Date(now + 4 * 3_600_000)));
    await endedAt(todays.id, "cancelled", new Date(now - 60_000));
  });

  it("GET /agents/:agentId/scheduled?tab=upcoming lists Sam's schedule-triggered automations and reminders on that agent sorted by next run (paused last)", async () => {
    const items = await scheduled(novaId, "upcoming");
    // Active by next run soonest first; then paused and needs-attention ones by name.
    expect(ids(items)).toEqual([reminder.id, cron.id, attention.id, paused.id]);
    const [first, second, third, fourth] = items as [Json, Json, Json, Json];
    expect(first).toMatchObject({
      actionKind: "reminder",
      name: "Call the accountant",
      reminderNote: "Ask about the Q4 invoices.",
      schedule: { kind: "once", timeZone: ZONE },
      target: { kind: "dm" },
      nextRunAt: reminder.nextRunAt,
      endedAt: null,
      endReason: null,
      status: "active",
      canCancel: true,
    });
    expect(first.target.label).toEqual(expect.any(String));
    expect(second).toMatchObject({
      actionKind: "agent_turn",
      reminderNote: null,
      schedule: { kind: "cron", cron: cron.schedule.cron, timeZone: ZONE },
      nextRunAt: cron.nextRunAt,
      status: "active",
    });
    expect(third).toMatchObject({ status: "needs_attention", canCancel: true });
    expect(fourth).toMatchObject({ status: "paused", canCancel: true });
    // No tab = Upcoming.
    expect(ids(await scheduled(novaId))).toEqual(ids(items));
  });

  it("each item carries its own model and its last run (the row's model label and skipped-model line)", async () => {
    const before = (await scheduled(novaId, "upcoming")).find((i) => i.id === cron.id) as Json;
    expect(before).toMatchObject({ model: null, lastRun: null });
    await sql("update app.automations set model_provider = 'openai', model_id = 'gpt-5.2' where id = $1", [
      cron.id,
    ]);
    await sql(
      `insert into app.automation_runs (organization_id, automation_id, trigger, scheduled_for, status, reason)
         select organization_id, id, 'schedule', now(), 'skipped', 'model_not_allowed' from app.automations
          where id = $1`,
      [cron.id],
    );
    const after = (await scheduled(novaId, "upcoming")).find((i) => i.id === cron.id) as Json;
    expect(after.model).toEqual({ provider: "openai", modelId: "gpt-5.2" });
    expect(after.lastRun).toMatchObject({ status: "skipped", reason: "model_not_allowed" });
    expect(after.lastRun.at).toEqual(expect.any(String));
    // Back as it was for the cases below.
    await sql("delete from app.automation_runs where automation_id = $1", [cron.id]);
    await sql("update app.automations set model_provider = null, model_id = null where id = $1", [cron.id]);
  });

  it("tab=done lists ended ones newest first", async () => {
    const items = await scheduled(novaId, "done");
    expect(ids(items)).toEqual([todays.id, yesterdays.id]);
    expect(items[0]).toMatchObject({ endReason: "cancelled", nextRunAt: null, canCancel: false });
    expect(items[1]).toMatchObject({ endReason: "once", nextRunAt: null, canCancel: false });
    expect(items[1]?.endedAt).toEqual(expect.any(String));
    const upcoming = ids(await scheduled(novaId, "upcoming"));
    expect(upcoming).not.toContain(todays.id);
    expect(upcoming).not.toContain(yesterdays.id);
  });

  it("webhook and mail automations are absent (and the digest, which keeps its own settings)", async () => {
    const all = [...ids(await scheduled(novaId, "upcoming")), ...ids(await scheduled(novaId, "done"))];
    for (const gone of [webhook.id, mail.id, digest.id]) expect(all).not.toContain(gone);
    // They are still Sam's automations, in Bots › Automations.
    expect(await row(webhook.id)).toMatchObject({ trigger_kind: "webhook" });
  });

  it("Ana sees none of Sam's: another person's personal agent is 404, a team bot lists only her own", async () => {
    // Alex (standard) and Víctor (admin: Scheduled is personal) both get Nova as missing.
    await fails(scheduledRes(novaId, "upcoming", s.alex), 404);
    await fails(scheduledRes(novaId, "done", s.victor), 404);

    const sams = await create(cronBody(s.scoutId, "Sam's sales digest", "0 7 * * *"));
    const alexs = await create(cronBody(s.scoutId, "Alex's standup", "0 8 * * *"), s.alex);
    expect(ids(await scheduled(s.scoutId, "upcoming", s.alex))).toEqual([alexs.id]);
    expect(ids(await scheduled(s.scoutId, "upcoming", s.sam))).toEqual([sams.id]);
    expect(await scheduled(s.scoutId, "upcoming", s.victor)).toEqual([]);
  });

  it("another tenant's agent id → 404 (and an unknown one, and a bad tab is 400)", async () => {
    await fails(scheduledRes(s.scoutId, "upcoming", s.eve), 404);
    await fails(scheduledRes(novaId, "upcoming", s.eve), 404);
    await fails(scheduledRes("00000000-0000-4000-8000-000000000000"), 404);
    await fails(s.sam.request("GET", `/api/v1/agents/${novaId}/scheduled?tab=all`) as Promise<Res>, 400);
  });
});

// ---------------------------------------------------------------- Task 2: Cancel

describe("Cancel ends an item and keeps it listed under Done (D-26)", () => {
  it("POST /automations/:id/cancel by Sam sets ended_at, end_reason 'cancelled', next_run_at null, audits automation.cancelled with ids", async () => {
    const soon = new Date(Date.now() + 2 * 3_600_000);
    const a = await create(cronBody(novaId, "Evening wrap-up", dailyAt(soon)));
    const before = await row(a.id);
    const announced = (await updates(s.samId, a.id)).length;

    const res = AutomationCancelResponse.parse(await ok(cancel(a.id)));
    expect(res).toMatchObject({ automationId: a.id, endReason: "cancelled" });

    const after = await row(a.id);
    expect(after).toMatchObject({ end_reason: "cancelled", next_run_at: null, status: "active" });
    expect(new Date(after.ended_at).toISOString()).toBe(res.endedAt);
    expect(after.version).toBe(before.version + 1);

    const [audit, ...more] = (await audits("automation.cancelled", a.id)) as [Json, ...Json[]];
    expect(more).toEqual([]);
    expect(audit).toMatchObject({ resource_type: "automation", resource_id: a.id, user_id: s.samId });
    // Ids only: never the name, the note or the instructions.
    expect(audit.metadata).toEqual({ automationId: a.id, agentId: novaId });

    const events = await updates(s.samId, a.id);
    expect(events.length).toBe(announced + 1);
    expect(events.at(-1)).toEqual({ automationId: a.id });

    // It moves from Upcoming to Done (most recently ended first) and is still Sam's automation.
    expect(ids(await scheduled(novaId, "upcoming"))).not.toContain(a.id);
    const done = await scheduled(novaId, "done");
    expect(done[0]).toMatchObject({ id: a.id, endReason: "cancelled", canCancel: false });
    await ok(s.sam.request("GET", `/api/v1/automations/${a.id}`) as Promise<Res>);

    // The next ticks fire nothing for it.
    await tickOnce(core(), soon);
    await tickOnce(core(), new Date(soon.getTime() + 86_400_000));
    expect(await runsOf(a.id)).toEqual([]);
  });

  it("a paused item ends with its status kept", async () => {
    const a = await create(cronBody(novaId, "Monthly close", "0 9 1 * *"));
    await ok(s.sam.request("POST", `/api/v1/automations/${a.id}/pause`) as Promise<Res>);
    await ok(cancel(a.id));
    expect(await row(a.id)).toMatchObject({ status: "paused", end_reason: "cancelled", next_run_at: null });
  });

  it("Ana → 404, an org admin → 404 (Scheduled is personal), another tenant → 404; nothing changes", async () => {
    const a = await create(cronBody(s.scoutId, "Pipeline check", "15 9 * * *"));
    await fails(cancel(a.id, s.alex), 404, "not_found");
    await fails(cancel(a.id, s.victor), 404, "not_found");
    await fails(cancel(a.id, s.eve), 404, "not_found");
    await fails(cancel("00000000-0000-4000-8000-000000000000"), 404, "not_found");
    expect(await row(a.id)).toMatchObject({ ended_at: null, end_reason: null });
    expect(await audits("automation.cancelled", a.id)).toEqual([]);
  });

  it("an ended one → 409 automation_ended", async () => {
    const a = await create(cronBody(novaId, "Friday notes", "0 16 * * 5"));
    await ok(cancel(a.id));
    await fails(cancel(a.id), 409, "automation_ended");
    const ranOnce = await create(onceBody(novaId, "Renew the domain", new Date(Date.now() + 3_600_000)));
    await endedAt(ranOnce.id, "once", new Date());
    await fails(cancel(ranOnce.id), 409, "automation_ended");
    expect(await row(ranOnce.id)).toMatchObject({ end_reason: "once" });
    expect(await audits("automation.cancelled", a.id)).toHaveLength(1);
  });
});
