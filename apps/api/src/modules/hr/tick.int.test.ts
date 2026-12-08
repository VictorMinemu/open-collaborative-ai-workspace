import { HR_PRESET_A } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { type HrSchedule, nextHrRunAt, periodOfRun } from "./schedule";
import { tickHr } from "./tick";

/**
 * 07.19-12 (HRC-06; D-08, D-28, PD-11; ADR-0054): the per-organization schedule. Setup and every settings change store
 * `next_run_at` (the next calc instant in the organization's zone); the minute tick (`hr.tick`) finds due organizations
 * through `app.due_hr_orgs`, advances `next_run_at` from the scheduled instant (a late tick skips ahead once), creates
 * the period's month when absent and queues ONE `hr.month_build` for a draft month only. A month a manager already
 * built or confirmed is never rebuilt by the tick, and one organization's failure never blocks another's. Real
 * PostgreSQL + pg-boss; every name is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;

const core = () => stack.built.core;
const drain = () => core().jobs.drain("hr.month_build");
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const patch = (as: TestClient, body: Json) => as.request("PATCH", "/api/v1/hr/settings", body);
const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);

async function settingsOf(org: string): Promise<Json> {
  const [row] = await rows("select * from app.hr_settings where organization_id = $1", [org]);
  return row!;
}
const scheduleOf = (s: Json): HrSchedule => ({
  calcDay: s.calc_day,
  calcTime: s.calc_time,
  timeZone: s.time_zone,
});
const nextRunOf = async (org: string): Promise<Date | null> => {
  const s = await settingsOf(org);
  return s.next_run_at === null ? null : new Date(s.next_run_at);
};
const monthOf = async (org: string, period: string): Promise<Json | undefined> =>
  (await rows("select * from app.hr_months where organization_id = $1 and period = $2", [org, period]))[0];
const monthsOf = (org: string) =>
  rows("select period, status from app.hr_months where organization_id = $1 order by period", [org]);
const audits = (org: string, action: string) =>
  rows(
    "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
    [org, action],
  );
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);
const DAY = 86_400_000;

/**
 * Another organization (one of ours moved out, admin there: the instance setup runs once per stack). With `settings`,
 * its HR settings row is written as the superuser, without an HR agent (the build then audits `no_agent`).
 */
async function otherOrg(label: string, settings?: { timeZone: string; nextRunAt: Date }): Promise<string> {
  const { userId } = await addMember(stack, admin, `${label} Admin`);
  const org = await moveToNewOrganization(su, userId, "admin");
  if (settings) {
    await su.query(
      "insert into app.hr_settings (organization_id, time_zone, next_run_at) values ($1, $2, $3)",
      [org, settings.timeZone, settings.nextRunAt.toISOString()],
    );
  }
  return org;
}

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin, organizationId: orgId } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("next_run_at on setup and settings changes (D-08, D-28)", () => {
  it("setup with preset A stores the next 24th at 09:00 Madrid time", async () => {
    const before = new Date();
    await setupHr(admin, "A");
    const s = await settingsOf(orgId);
    expect(scheduleOf(s)).toEqual({
      calcDay: HR_PRESET_A.settings.calcDay,
      calcTime: HR_PRESET_A.settings.calcTime,
      timeZone: "Europe/Madrid",
    });
    const next = new Date(s.next_run_at);
    expect(next.toISOString()).toBe(nextHrRunAt(scheduleOf(s), before).toISOString());
    const local = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Madrid",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(next);
    expect(local).toBe("24, 09:00");
  });

  it("PATCH /hr/settings { calcDay: 10 } recomputes it; back to 24 recomputes it again", async () => {
    const before = new Date();
    const res = await patch(admin, { calcDay: 10 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const expected = nextHrRunAt({ calcDay: 10, calcTime: "09:00", timeZone: "Europe/Madrid" }, before);
    expect((await nextRunOf(orgId))!.toISOString()).toBe(expected.toISOString());
    expect(res.body!.nextRunAt).toBe(expected.toISOString());

    const back = await patch(admin, { calcDay: 24 });
    expect(back.status).toBe(200);
    expect((await nextRunOf(orgId))!.toISOString()).toBe(
      nextHrRunAt({ calcDay: 24, calcTime: "09:00", timeZone: "Europe/Madrid" }, before).toISOString(),
    );
  });
});

describe("the minute tick (D-28, PD-11)", () => {
  let scheduled: Date;
  let period: string;
  let now: Date;

  it("a due organization gets its month and ONE build; next_run_at moves to the following month", async () => {
    scheduled = (await nextRunOf(orgId))!;
    const s = scheduleOf(await settingsOf(orgId));
    period = periodOfRun(s, scheduled);
    now = plus(scheduled, 30_000);

    const out = await tickHr(core(), now);
    expect(out).toMatchObject({ queued: 1 });
    const month = (await monthOf(orgId, period))!;
    expect(month.status).toBe("draft");
    expect((await nextRunOf(orgId))!.toISOString()).toBe(nextHrRunAt(s, scheduled).toISOString());
    expect(await audits(orgId, "hr.month_build_started")).toEqual([
      {
        metadata: { monthId: month.id, period, trigger: "schedule", scheduledFor: scheduled.toISOString() },
      },
    ]);

    // The job (plan 08) proposes the month with ONE card for the manager.
    expect(await drain()).toBe(1);
    const built = (await monthOf(orgId, period))!;
    expect(built.status).toBe("proposed");
    expect(built.build_seq).toBe(1);
    expect(built.card_message_id).not.toBeNull();
  });

  it("a second tick at the same instant does nothing", async () => {
    const out = await tickHr(core(), now);
    expect(out).toMatchObject({ queued: 0 });
    expect(await drain()).toBe(0);
    expect((await monthOf(orgId, period))!.build_seq).toBe(1);
    expect(await audits(orgId, "hr.month_build_started")).toHaveLength(1);
  });

  it("a tick three months late builds the scheduled instant's period once and jumps past now once", async () => {
    const s = scheduleOf(await settingsOf(orgId));
    const late = (await nextRunOf(orgId))!;
    const latePeriod = periodOfRun(s, late);
    const lateNow = plus(late, 92 * DAY);

    expect(await tickHr(core(), lateNow)).toMatchObject({ queued: 1 });
    expect((await monthOf(orgId, latePeriod))!.status).toBe("draft");
    const next = (await nextRunOf(orgId))!;
    expect(next.getTime()).toBeGreaterThan(lateNow.getTime());
    expect(next.toISOString()).toBe(nextHrRunAt(s, lateNow).toISOString());
    // No catch-up burst: only the scheduled instant's period exists, not the skipped months.
    expect((await monthsOf(orgId)).map((m) => m.period)).toEqual([period, latePeriod]);
    expect(await tickHr(core(), lateNow)).toMatchObject({ queued: 0 });
    expect(await drain()).toBe(1);
  });

  it("a month a manager already built (Build now) is not rebuilt; next_run_at still advances", async () => {
    const s = scheduleOf(await settingsOf(orgId));
    const at = (await nextRunOf(orgId))!;
    const p = periodOfRun(s, at);
    const res = await post(admin, "/hr/months/build", { period: p });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(await drain()).toBe(1);
    expect((await monthOf(orgId, p))!).toMatchObject({ status: "proposed", build_seq: 1 });

    expect(await tickHr(core(), plus(at, 30_000))).toMatchObject({ queued: 0 });
    expect(await drain()).toBe(0);
    expect((await monthOf(orgId, p))!).toMatchObject({ status: "proposed", build_seq: 1 });
    expect((await nextRunOf(orgId))!.toISOString()).toBe(nextHrRunAt(s, at).toISOString());
  });

  it("a confirmed month is never touched; next_run_at still advances", async () => {
    const s = scheduleOf(await settingsOf(orgId));
    const at = (await nextRunOf(orgId))!;
    const p = periodOfRun(s, at);
    await su.query(
      "insert into app.hr_months (organization_id, period, status) values ($1, $2, 'confirmed')",
      [orgId, p],
    );

    expect(await tickHr(core(), plus(at, 30_000))).toMatchObject({ queued: 0 });
    expect(await drain()).toBe(0);
    expect((await monthOf(orgId, p))!).toMatchObject({ status: "confirmed", build_seq: 0 });
    expect((await nextRunOf(orgId))!.toISOString()).toBe(nextHrRunAt(s, at).toISOString());
  });

  it("one organization's failure never blocks another's build", async () => {
    const tickAt = new Date();
    const brokenAt = plus(tickAt, -2 * 3_600_000);
    const healthyAt = plus(tickAt, -3_600_000);
    // The broken organization is first (earlier instant) and its row cannot be scheduled (an unknown zone).
    const broken = await otherOrg("Broken", { timeZone: "Nowhere/Atlantis", nextRunAt: brokenAt });
    const healthy = await otherOrg("Healthy", { timeZone: "UTC", nextRunAt: healthyAt });

    expect(await tickHr(core(), tickAt)).toMatchObject({ due: 2, queued: 1, failed: 1 });
    const hp = periodOfRun({ timeZone: "UTC" }, healthyAt);
    expect((await monthOf(healthy, hp))!.status).toBe("draft");
    expect((await nextRunOf(healthy))!.getTime()).toBeGreaterThan(tickAt.getTime());
    // The broken one rolled back: no month, its instant unchanged (retried next minute).
    expect(await monthsOf(broken)).toEqual([]);
    expect((await nextRunOf(broken))!.toISOString()).toBe(brokenAt.toISOString());
    expect(await drain()).toBe(1);
    expect((await monthOf(healthy, hp))!.status).toBe("proposed");

    // Leave both out of later ticks.
    await su.query("update app.hr_settings set next_run_at = null where organization_id = any($1)", [
      [broken, healthy],
    ]);
  });
});

describe("the schedule through everyday changes (D-28)", () => {
  it("PATCH { timeZone: America/Mexico_City } moves next_run_at to the 24th at 09:00 Mexico City", async () => {
    const before = new Date();
    const res = await patch(admin, { timeZone: "America/Mexico_City" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const next = (await nextRunOf(orgId))!;
    expect(next.toISOString()).toBe(
      nextHrRunAt({ calcDay: 24, calcTime: "09:00", timeZone: "America/Mexico_City" }, before).toISOString(),
    );
    const local = new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Mexico_City",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(next);
    expect(local).toBe("24, 09:00");
  });

  it("a settings change that does not touch the schedule keeps next_run_at", async () => {
    const before = await nextRunOf(orgId);
    const res = await patch(admin, { fxDeviationPercent: "7" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await nextRunOf(orgId))!.toISOString()).toBe(before!.toISOString());
  });

  it("with the HR agent removed the tick still builds; the build audits hr.month_unposted (no_agent)", async () => {
    const s = await settingsOf(orgId);
    await su.query("update app.agents set deleted_at = now() where id = $1", [s.agent_id]);
    // A calc instant of a period this organization has no month for yet (the 24th at 09:00 Mexico City, UTC-6).
    const at = new Date("2040-05-24T15:00:00Z");
    await su.query("update app.hr_settings set next_run_at = $2 where organization_id = $1", [
      orgId,
      at.toISOString(),
    ]);
    const tickAt = plus(at, 30_000);

    expect(await tickHr(core(), tickAt)).toMatchObject({ due: 1, queued: 1, failed: 0 });
    const p = periodOfRun(scheduleOf(s), at);
    expect(p).toBe("2040-05");
    expect((await monthOf(orgId, p))!.status).toBe("draft");
    expect((await nextRunOf(orgId))!.toISOString()).toBe("2040-06-24T15:00:00.000Z");

    expect(await drain()).toBe(1);
    const built = (await monthOf(orgId, p))!;
    expect(built.status).toBe("proposed");
    expect(built.card_message_id).toBeNull();
    expect(built.approval_request_id).not.toBeNull();
    const unposted = await audits(orgId, "hr.month_unposted");
    expect(unposted.at(-1)!.metadata).toMatchObject({ monthId: built.id, period: p, code: "no_agent" });
  });

  it("an organization that never ran setup has no next run and is never due", async () => {
    const org = await otherOrg("Unset");
    expect(await rows("select 1 from app.hr_settings where organization_id = $1", [org])).toEqual([]);
    const far = "2099-01-01T00:00:00Z";
    const due = await rows("select organization_id from app.due_hr_orgs(1000, $1)", [far]);
    expect(due.map((r) => r.organization_id)).not.toContain(org);

    // A settings row without an HR agent (setup never finished) has no next run either.
    await su.query("insert into app.hr_settings (organization_id) values ($1)", [org]);
    expect(await nextRunOf(org)).toBeNull();
    const dueAgain = await rows("select organization_id from app.due_hr_orgs(1000, $1)", [far]);
    expect(dueAgain.map((r) => r.organization_id)).not.toContain(org);
  });
});
