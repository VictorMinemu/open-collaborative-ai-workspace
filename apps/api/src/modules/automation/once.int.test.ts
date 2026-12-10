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
