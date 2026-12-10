import { onceInstant } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { tickOnce } from "./runner";

/**
 * 07.24-10 (AGS2-04, AGS2-05; D-13, D-14, D-22, D-23, D-26): run-once automations and end dates in the scheduler, over
 * real PostgreSQL + Redis + pg-boss. The tick that finds no next instant ends the automation in the same row lock
 * (`ended_at`, `end_reason`, `next_run_at` null, `status` untouched); a one-off missed by more than 6 hours ends as
 * `missed` without a run; an ended automation refuses edits; one-offs have their own cap per person × bot. Organization
 * A: Víctor Ruiz (admin), Sam Lee (standard), the team bots Scout and Nova; organization B: Eve (admin).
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

/** The local day (`YYYY-MM-DD`) `days` after `at`'s day in `zone`. */
function localDay(at: Date, days = 0, zone = ZONE): string {
  const day = localWall(at, zone).slice(0, 10);
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const once = (runAt: string, extra: Json = {}): Json => ({
  name: "Send the quarterly numbers",
  agentId: s.scoutId,
  instructions: "Post the quarterly numbers in my DM.",
  trigger: { kind: "schedule", schedule: { kind: "once", runAt, timeZone: ZONE } },
  target: { kind: "dm" },
  maxRunsPerDay: 24,
  ...extra,
});

const daily = (extra: Json = {}, schedule: Json = {}): Json => ({
  name: "Morning summary",
  agentId: s.scoutId,
  instructions: "Summarise yesterday.",
  trigger: { kind: "schedule", schedule: { cron: "0 9 * * *", timeZone: ZONE, ...schedule } },
  target: { kind: "dm" },
  maxRunsPerDay: 24,
  ...extra,
});

/** Sam creates an automation through REST (201) and gets its DTO. */
async function create(body: Json, as = s.sam): Promise<Json> {
  return (await ok(as.request("POST", "/api/v1/automations", body) as Promise<Res>, 201)).automation as Json;
}

async function fails(res: Promise<Res>, status: number, code: string): Promise<Json> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect((r.body as Json | null)?.error?.code, JSON.stringify(r.body)).toBe(code);
  return (r.body ?? {}) as Json;
}

const row = async (id: string) =>
  (await s.su.query("select * from app.automations where id = $1", [id])).rows[0] as Json;

const runsOf = async (automationId: string) =>
  (
    await s.su.query("select * from app.automation_runs where automation_id = $1 order by created_at, id", [
      automationId,
    ])
  ).rows as Json[];

const fireJobs = async (runId: string) =>
  (
    await s.su.query("select data from pgboss.job where name = 'automation.fire' and data->>'runId' = $1", [
      runId,
    ])
  ).rows as Json[];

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
      "select seq from app.stream_events where stream_id = $1 and type = 'automation.updated' and payload->>'automationId' = $2",
      [`user:${userId}`, automationId],
    )
  ).rows.length;

const get = async (id: string, as = s.sam) =>
  (await ok(as.request("GET", `/api/v1/automations/${id}`) as Promise<Res>)) as Json;

beforeAll(async () => {
  s = await startSandboxStack();
  novaId = (await s.newBot("Nova")).id;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ---------------------------------------------------------------- Task 1: the tracer

describe("a run-once automation fires exactly once and ends at the tick (D-13, D-26)", () => {
  it("Sam's once 10 minutes ahead in Madrid: next_run_at is that instant, one run, then ended `once` with its status kept", async () => {
    const runAt = localWall(new Date(Date.now() + 10 * 60_000));
    const instant = onceInstant(runAt, ZONE).toISOString();
    const a = await create(once(runAt));
    expect(a.schedule).toEqual({ kind: "once", runAt, timeZone: ZONE });
    expect(a.trigger).toMatchObject({ kind: "schedule", schedule: null });
    expect(a).toMatchObject({ nextRunAt: instant, endedAt: null, endReason: null, maxRunsPerDay: 1 });
    expect(await row(a.id)).toMatchObject({
      schedule_kind: "once",
      schedule_cron: null,
      time_zone: ZONE,
      max_runs_per_day: 1,
      ended_at: null,
    });
    expect(new Date((await row(a.id)).run_once_at).toISOString()).toBe(instant);

    // Not yet due a minute before.
    expect((await tickOnce(core(), new Date(Date.parse(instant) - 60_000))).fired).toBe(0);
    const before = await updates(s.samId, a.id);

    expect(await tickOnce(core(), new Date(instant))).toMatchObject({ fired: 1, skipped: 0 });
    const runs = await runsOf(a.id);
    expect(runs).toHaveLength(1);
    const [run] = runs as [Json];
    expect(run).toMatchObject({ trigger: "schedule", status: "queued" });
    expect(new Date(run.scheduled_for).toISOString()).toBe(instant);
    expect((await fireJobs(run.id)).map((j) => j.data)).toEqual([{ organizationId: s.orgA, runId: run.id }]);
    expect(await audits("automation.run_started", a.id)).toHaveLength(1);

    const ended = await row(a.id);
    expect(ended).toMatchObject({ end_reason: "once", next_run_at: null, status: "active" });
    expect(ended.ended_at).not.toBeNull();
    const [audit] = (await audits("automation.ended", a.id)) as [Json];
    expect(audit).toMatchObject({ resource_type: "automation", resource_id: a.id, user_id: s.samId });
    // The automation id and the end reason code only.
    expect(audit.metadata).toEqual({ automationId: a.id, endReason: "once" });
    expect(await updates(s.samId, a.id)).toBeGreaterThan(before);

    const view = await get(a.id);
    expect(view).toMatchObject({ status: "active", nextRunAt: null, endReason: "once" });
    expect(view.endedAt).toEqual(expect.any(String));
    expect(view.viewerCan).not.toContain("edit");

    // The next ticks fire nothing.
    expect((await tickOnce(core(), new Date(instant))).fired).toBe(0);
    expect((await tickOnce(core(), new Date(Date.parse(instant) + 86_400_000))).fired).toBe(0);
    expect(await runsOf(a.id)).toHaveLength(1);
    expect(await audits("automation.ended", a.id)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- Task 2: end dates, missed one-offs, ended updates

const patch = (id: string, body: Json, as = s.sam) =>
  as.request("PATCH", `/api/v1/automations/${id}`, body) as Promise<Res>;

describe("end dates, missed one-offs and ended automations (D-13, D-14, D-26)", () => {
  it("a once missed by more than 6 h ends as 'missed' without a run; 5 h late it still fires once, then ends `once`", async () => {
    const late = await create(once(localWall(new Date(Date.now() + 10 * 60_000))));
    const lateAt = Date.parse(late.nextRunAt);
    const tick = await tickOnce(core(), new Date(lateAt + 7 * 3_600_000));
    expect(tick).toMatchObject({ fired: 0, skipped: 1 });
    expect(await runsOf(late.id)).toEqual([]);
    expect(await row(late.id)).toMatchObject({ end_reason: "missed", next_run_at: null, status: "active" });
    expect((await audits("automation.ended", late.id)).map((a) => a.metadata)).toEqual([
      { automationId: late.id, endReason: "missed" },
    ]);
    expect(await audits("automation.run_skipped", late.id)).toEqual([]);

    const recent = await create(once(localWall(new Date(Date.now() + 10 * 60_000))));
    const recentAt = Date.parse(recent.nextRunAt);
    expect((await tickOnce(core(), new Date(recentAt + 5 * 3_600_000))).fired).toBe(1);
    expect(await runsOf(recent.id)).toMatchObject([{ status: "queued", trigger: "schedule" }]);
    expect(await row(recent.id)).toMatchObject({ end_reason: "once", next_run_at: null });
  });

  it("an end-dated daily automation runs on its last day (inclusive, in Madrid), is ended `end_date` by that tick, then never again", async () => {
    const now = new Date();
    const endsOn = localDay(now, 2);
    const a = await create(daily({}, { endsOn }));
    expect(a.schedule).toEqual({ kind: "cron", cron: "0 9 * * *", timeZone: ZONE, endsOn });
    expect(a.trigger.schedule).toEqual({ cron: "0 9 * * *", timeZone: ZONE, endsOn });
    const stored = (
      await s.su.query("select ends_on::text as ends_on, schedule_kind from app.automations where id = $1", [
        a.id,
      ])
    ).rows[0] as Json;
    expect(stored).toEqual({ ends_on: endsOn, schedule_kind: "cron" });

    const dayBefore = onceInstant(`${localDay(now, 1)}T09:00`, ZONE);
    const lastDay = onceInstant(`${endsOn}T09:00`, ZONE);
    await s.su.query("update app.automations set next_run_at = $2 where id = $1", [
      a.id,
      dayBefore.toISOString(),
    ]);
    await tickOnce(core(), dayBefore);
    expect(await row(a.id)).toMatchObject({ ended_at: null, end_reason: null });
    expect(new Date((await row(a.id)).next_run_at).toISOString()).toBe(lastDay.toISOString());

    await tickOnce(core(), lastDay);
    expect(await row(a.id)).toMatchObject({ end_reason: "end_date", next_run_at: null, status: "active" });
    expect(await runsOf(a.id)).toHaveLength(2);
    expect((await audits("automation.ended", a.id)).map((x) => x.metadata)).toEqual([
      { automationId: a.id, endReason: "end_date" },
    ]);

    await tickOnce(core(), new Date(lastDay.getTime() + 86_400_000));
    expect(await runsOf(a.id)).toHaveLength(2);
  });

  it("a save refuses a once too soon or too far, an end date before the first run, a too frequent cron and a board date", async () => {
    await fails(
      s.sam.request(
        "POST",
        "/api/v1/automations",
        once(localWall(new Date(Date.now() + 2 * 60_000))),
      ) as Promise<Res>,
      400,
      "once_too_soon",
    );
    await fails(
      s.sam.request(
        "POST",
        "/api/v1/automations",
        once(localWall(new Date(Date.now() + 400 * 86_400_000))),
      ) as Promise<Res>,
      400,
      "once_too_far",
    );
    await fails(
      s.sam.request(
        "POST",
        "/api/v1/automations",
        daily({}, { endsOn: localDay(new Date(), -1) }),
      ) as Promise<Res>,
      400,
      "ends_before_first_run",
    );
    await fails(
      s.sam.request(
        "POST",
        "/api/v1/automations",
        daily({}, { cron: "*/2 * * * *", endsOn: localDay(new Date(), 3) }),
      ) as Promise<Res>,
      400,
      "schedule_too_frequent",
    );
    // "N days before a date" (07.24-30) needs one of the board's template date fields: a board without a template has none.
    const board = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: "inspections",
          visibility: "public",
          layout: "board",
        }) as Promise<Res>,
      )
    ).id as string;
    await ok(
      s.victor.request("POST", `/api/v1/channels/${board}/members`, {
        kind: "agent",
        id: s.scoutId,
      }) as Promise<Res>,
    );
    await ok(s.sam.request("POST", `/api/v1/channels/${board}/join`) as Promise<Res>);
    await fails(
      s.sam.request(
        "POST",
        "/api/v1/automations",
        daily({
          trigger: {
            kind: "schedule",
            schedule: { kind: "board_date", fieldKey: "due", offsetDays: 2, time: "09:00", timeZone: ZONE },
          },
          target: { kind: "board", conversationId: board },
        }),
      ) as Promise<Res>,
      400,
      "board_date_field_unknown",
    );
  });

  it("an update of an ended automation is refused automation_ended; pause, resume and delete still work on it", async () => {
    const a = await create(once(localWall(new Date(Date.now() + 10 * 60_000))));
    await tickOnce(core(), new Date(a.nextRunAt));
    const ended = await get(a.id);
    expect(ended.endReason).toBe("once");
    await fails(patch(a.id, { expectedVersion: ended.version, name: "Again" }), 409, "automation_ended");
    // Even with a stale version: the ended state answers first.
    await fails(patch(a.id, { expectedVersion: 1, name: "Again" }), 409, "automation_ended");
    expect((await row(a.id)).name).toBe("Send the quarterly numbers");

    const paused = await ok(s.sam.request("POST", `/api/v1/automations/${a.id}/pause`) as Promise<Res>);
    expect(paused).toMatchObject({ status: "paused", endReason: "once", nextRunAt: null });
    const resumed = await ok(s.sam.request("POST", `/api/v1/automations/${a.id}/resume`) as Promise<Res>);
    expect(resumed).toMatchObject({ status: "active", endReason: "once", nextRunAt: null });
    expect(resumed.endedAt).toBe(ended.endedAt);
    await ok(s.sam.request("DELETE", `/api/v1/automations/${a.id}`) as Promise<Res>, 204);
    expect(await row(a.id)).toBeUndefined();
  });

  it("resuming a once whose time passed while paused ends it `missed`; an unchanged once keeps its instant on save", async () => {
    const runAt = localWall(new Date(Date.now() + 10 * 60_000));
    const a = await create(once(runAt));
    // Re-sending the same once keeps it (no time re-check); a new time moves it.
    const kept = (
      await ok(
        patch(a.id, {
          expectedVersion: a.version,
          trigger: { kind: "schedule", schedule: a.schedule },
        }),
      )
    ).automation as Json;
    expect(kept.nextRunAt).toBe(a.nextRunAt);
    const laterAt = localWall(new Date(Date.now() + 60 * 60_000));
    const moved = (
      await ok(
        patch(a.id, {
          expectedVersion: kept.version,
          trigger: { kind: "schedule", schedule: { kind: "once", runAt: laterAt, timeZone: ZONE } },
        }),
      )
    ).automation as Json;
    expect(moved.schedule).toEqual({ kind: "once", runAt: laterAt, timeZone: ZONE });
    expect(moved.nextRunAt).toBe(onceInstant(laterAt, ZONE).toISOString());
    expect(moved.maxRunsPerDay).toBe(1);

    await ok(s.sam.request("POST", `/api/v1/automations/${a.id}/pause`) as Promise<Res>);
    // The clock passes the instant while it is paused.
    const past = new Date(Date.now() - 3_600_000).toISOString();
    await s.su.query("update app.automations set run_once_at = $2, next_run_at = $2 where id = $1", [
      a.id,
      past,
    ]);
    const resumed = await ok(s.sam.request("POST", `/api/v1/automations/${a.id}/resume`) as Promise<Res>);
    expect(resumed).toMatchObject({ status: "active", endReason: "missed", nextRunAt: null });
    expect(await runsOf(a.id)).toEqual([]);
    expect((await audits("automation.ended", a.id)).map((x) => x.metadata)).toEqual([
      { automationId: a.id, endReason: "missed" },
    ]);
  });
});

// ---------------------------------------------------------------- Task 3: the one-off and reminder cap

/** Rows written directly (as the migrator): `n` automations of one kind for `userId` × `agentId`. */
async function seed(
  kind: "once" | "reminder" | "recurring" | "ended",
  n: number,
  agentId: string,
  opts: { organizationId?: string; userId?: string } = {},
): Promise<void> {
  const inAMonth = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const once = kind === "once" || kind === "reminder";
  await s.su.query(
    `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, action_kind,
       reminder_note, trigger_kind, schedule_kind, schedule_cron, time_zone, run_once_at, ends_on, target_kind,
       max_runs_per_day, next_run_at, ended_at, end_reason)
     select $1, 'Seeded', $2, $3, $3, $4, $5, 'schedule', $6, $7, $8, $9::timestamptz, $10::date, 'dm',
       $11, $12::timestamptz, $13::timestamptz, $14
     from generate_series(1, $15)`,
    [
      opts.organizationId ?? s.orgA,
      agentId,
      opts.userId ?? s.samId,
      kind === "reminder" ? "reminder" : "agent_turn",
      kind === "reminder" ? "Call the bank" : null,
      once ? "once" : "cron",
      once ? null : "0 9 * * *",
      ZONE,
      once ? inAMonth : null,
      kind === "ended" ? localDay(new Date(), 1) : null,
      once ? 1 : 24,
      kind === "ended" ? null : inAMonth,
      kind === "ended" ? new Date().toISOString() : null,
      kind === "ended" ? "end_date" : null,
      n,
    ],
  );
}

/** Sam's active (not ended) one-offs and reminders with `agentId` in organization A. */
const activeOneOffs = async (agentId: string) =>
  Number(
    (
      await s.su.query(
        `select count(*)::int as n from app.automations where organization_id = $1 and run_as_user_id = $2
           and agent_id = $3 and ended_at is null and (schedule_kind = 'once' or action_kind = 'reminder')`,
        [s.orgA, s.samId, agentId],
      )
    ).rows[0].n,
  );

const usage = async () =>
  ((await ok(s.sam.request("GET", "/api/v1/automations") as Promise<Res>)) as Json).usage as Json;

const createRes = (body: Json) => s.sam.request("POST", "/api/v1/automations", body) as Promise<Res>;
const soon = () => localWall(new Date(Date.now() + 30 * 60_000));

describe("the one-off and reminder cap per person × bot (D-22, D-23)", () => {
  beforeAll(async () => {
    await s.su.query("delete from app.automations where organization_id = $1 and run_as_user_id = $2", [
      s.orgA,
      s.samId,
    ]);
  });

  it("cross-tenant: organization B's automations run as the same person never count for organization A's Sam", async () => {
    const watcherId = (
      await ok(
        s.eve.request("POST", "/api/v1/agents", {
          name: "Watcher",
          username: "watcher",
          instructions: "You are Watcher.",
          modelProvider: "mock",
          modelId: "mock-1",
        }) as Promise<Res>,
      )
    ).id as string;
    await seed("once", 100, watcherId, { organizationId: s.orgB });
    await seed("recurring", 10, watcherId, { organizationId: s.orgB });

    const recurring = await create(daily());
    const one = await create(once(soon()));
    expect(await usage()).toMatchObject({ used: 1, max: 10 });
    expect(await activeOneOffs(s.scoutId)).toBe(1);
    await s.su.query("delete from app.automations where id = any($1::uuid[])", [[recurring.id, one.id]]);
  });

  it("the 101st active once/reminder for one person × bot is refused reminder_cap under `automations:cap:<user>`", async () => {
    await seed("once", 97, novaId);
    await seed("reminder", 2, novaId);
    await seed("ended", 3, novaId);
    await s.su.query(
      `update app.automations set schedule_kind = 'once', schedule_cron = null, ends_on = null,
         run_once_at = now() - interval '1 day', end_reason = 'once', max_runs_per_day = 1
       where organization_id = $1 and run_as_user_id = $2 and agent_id = $3 and ended_at is not null`,
      [s.orgA, s.samId, novaId],
    );
    expect(await activeOneOffs(novaId)).toBe(99);

    // Two concurrent saves for the 100th and the 101st: exactly one gets in.
    const both = await Promise.all([
      createRes(once(soon(), { agentId: novaId })),
      createRes(once(soon(), { agentId: novaId })),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const refused = both.find((r) => r.status === 409)?.body as Json;
    expect(refused.error).toMatchObject({ code: "reminder_cap", details: { max: 100 } });
    expect(await activeOneOffs(novaId)).toBe(100);

    await fails(createRes(once(soon(), { agentId: novaId })), 409, "reminder_cap");
    // Another bot counts separately; a once stores one run a day whatever was asked.
    const scoutOnce = await create(once(soon(), { maxRunsPerDay: 200 }));
    expect(scoutOnce.maxRunsPerDay).toBe(1);
    // Editing a repeating automation into a one-off with Nova counts it there first.
    const recurring = await create(daily());
    await fails(
      s.sam.request("PATCH", `/api/v1/automations/${recurring.id}`, {
        expectedVersion: recurring.version,
        agentId: novaId,
        trigger: { kind: "schedule", schedule: { kind: "once", runAt: soon(), timeZone: ZONE } },
      }) as Promise<Res>,
      409,
      "reminder_cap",
    );

    // An ended one frees a slot.
    await s.su.query(
      `update app.automations set ended_at = now(), end_reason = 'once', next_run_at = null
       where id = (select id from app.automations where organization_id = $1 and run_as_user_id = $2
         and agent_id = $3 and schedule_kind = 'once' and ended_at is null limit 1)`,
      [s.orgA, s.samId, novaId],
    );
    await create(once(soon(), { agentId: novaId }));
    expect(await activeOneOffs(novaId)).toBe(100);
  });

  it("ended automations, reminders and once automations leave the 10-per-person count", async () => {
    await s.su.query(
      `delete from app.automations where organization_id = $1 and run_as_user_id = $2
         and schedule_kind = 'cron' and action_kind = 'agent_turn'`,
      [s.orgA, s.samId],
    );
    await seed("recurring", 9, s.scoutId);
    await seed("ended", 5, s.scoutId);
    await seed("reminder", 3, s.scoutId);
    // More than 50 once automations are active already (Nova's 100, Scout's one).
    expect(await activeOneOffs(novaId)).toBeGreaterThanOrEqual(50);
    expect(await usage()).toMatchObject({ used: 9, max: 10 });

    const tenth = await create(daily());
    expect(await usage()).toMatchObject({ used: 10, max: 10 });
    await fails(createRes(daily()), 409, "automation_cap");
    // A one-off is not held back by the full recurring count.
    await create(once(soon()));
    // A one-off edited into a repeating automation counts against the recurring cap first.
    const one = await create(once(soon()));
    await fails(
      s.sam.request("PATCH", `/api/v1/automations/${one.id}`, {
        expectedVersion: one.version,
        trigger: { kind: "schedule", schedule: { cron: "0 9 * * *", timeZone: ZONE } },
      }) as Promise<Res>,
      409,
      "automation_cap",
    );
    expect((await get(tenth.id)).endedAt).toBeNull();
  });
});
