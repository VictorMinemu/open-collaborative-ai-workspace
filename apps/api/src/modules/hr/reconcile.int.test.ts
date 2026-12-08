import { addDays, isoWeekday, periodBounds } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import {
  addMember,
  addPerson,
  addRoute,
  addTerms,
  type HrStack,
  setupHr,
  startHrStack,
} from "../../testing-hr";
import { runTimeChanged } from "./reconcile";
import { localTimeToInstant } from "./time-zone";

/**
 * 07.20-10 (HRT-04, HRT-05; D-40, PD-20, PD-23, spec principle 5, research Pattern 7; ADR-0055): every later change to
 * time facts reaches pay without touching a month past `proposed`. `hr.time_changed` rebuilds a proposed month in range;
 * for a confirmed, paying or closed month built with time facts it writes one `agreed` ledger row per route and currency
 * (source `time`, citing the month) in the first open period, and nothing on a re-run; Confirm re-queues the people who
 * already have such rows, so a reopened month nets out. The worker also answers an `unclosed_day` question once its day
 * derives closed. Real PostgreSQL + pg-boss; clock facts are seeded by the superuser at fixed instants. Every name and
 * amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const MADRID = "Europe/Madrid";
const MARCH = "2031-03";
/** Monday 24 March 2031, 09:00 in Madrid: March's build cutoff is the 23rd. */
const MARCH_NOW = "2031-03-24T08:00:00.000Z";
/** Wednesday 2 April 2031, 09:00 in Madrid: the first period from now is April. */
const APRIL_NOW = "2031-04-02T07:00:00.000Z";
/** Built and confirmed while `clock_from` was still null (as a month confirmed before 07.20). */
const JULY = "2031-07";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let routeId: string;
let daniId: string;
let daniUserId: string;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0] as Json;
const req = (as: TestClient, method: string, path: string, body?: Json) =>
  as.request(method, `/api/v1${path}`, body);
const monthOf = (period: string) =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [orgId, period]);
const decide = async (approvalId: string) => {
  const r = await one("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return req(admin, "POST", `/approvals/${approvalId}/decision`, {
    outcome: "approved",
    actionHash: r.action_hash,
  });
};
/** The `agreed` rows the reconciliation wrote for a month (oldest first), amounts as numbers. */
const timeRows = (monthId: string) =>
  rows(
    `select period, person_id, route_id, kind, stage, amount_minor::int as amount_minor, currency, source, reason,
            month_id, corrects_month_id
       from app.hr_ledger where corrects_month_id = $1 and source = 'time' order by created_at, id`,
    [monthId],
  );
const confirmedCount = async (monthId: string) =>
  Number((await one("select count(*) as n from app.hr_ledger where month_id = $1", [monthId])).n);
const reconcile = (from: string, to: string, now: string) =>
  runTimeChanged(stack.built.core, { organizationId: orgId, personId: daniId, from, to }, new Date(now));

/** Runs `fn` with only `Date` faked to `iso` (a build job's "now"). */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/** Runs the queued builds (at `now` when given) until the month's build counter moves; returns the proposed month. */
async function drainBuild(period: string, now?: string): Promise<Json> {
  const before = (await monthOf(period))?.build_seq ?? 0;
  const drain = () => stack.built.core.jobs.drain("hr.month_build");
  expect(now ? await at(now, drain) : await drain()).toBeGreaterThanOrEqual(1);
  const m = await monthOf(period);
  expect(m.build_seq).toBeGreaterThan(before);
  expect(m.status).toBe("proposed");
  return m;
}

async function build(period: string, now?: string): Promise<Json> {
  const res = await req(admin, "POST", "/hr/months/build", { period });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  return drainBuild(period, now);
}

async function confirm(period: string): Promise<Json> {
  const m = await monthOf(period);
  const res = await decide(m.approval_request_id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect((res.body as Json).status).toBe("applied");
  return monthOf(period);
}

async function seedTap(kind: string, date: string, time: string): Promise<string> {
  return (
    await one(
      "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, $3, $4, $5, 'panel') returning id",
      [orgId, daniId, kind, localTimeToInstant(date, time, MADRID), date],
    )
  ).id;
}

/** A manager's correction voiding `ids` on `date`, as the facts the correction path writes (PD-08). */
async function voidTaps(ids: readonly string[], date: string): Promise<void> {
  const correction = await one(
    `insert into app.hr_time_corrections (organization_id, person_id, local_date, before, void_ids, reason,
                                          requested_by_user_id, via, status, step)
     values ($1, $2, $3, '{}'::jsonb, $4::uuid[], 'Was not at work that day', $5, 'panel', 'pending', 'manager')
     returning id`,
    [orgId, daniId, date, ids, adminId],
  );
  for (const id of ids) {
    await su.query(
      `insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, voids, correction_id)
       values ($1, $2, 'void', now(), $3, 'correction', $4, $5)`,
      [orgId, daniId, date, id, correction.id],
    );
  }
  await su.query(
    "update app.hr_time_corrections set status = 'applied', step = null, decided_by_user_id = $2, decided_at = now() where id = $1",
    [correction.id, adminId],
  );
}

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({
    client: admin,
    organizationId: orgId,
    userId: adminId,
  } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  await setupHr(admin);
  await req(admin, "PATCH", "/hr/settings", { timeZone: MADRID });
  routeId = (await addRoute(admin, { name: "Spain direct", payerUserId: adminId })).id as string;
  const group = await req(admin, "POST", "/hr/groups", {
    name: "Spain",
    timePolicy: "deduct",
    currency: "EUR",
    defaultRouteId: routeId,
  });
  const member = await addMember(stack, admin, "Dani Vela");
  daniUserId = member.userId;
  daniId = (
    await addPerson(admin, {
      displayName: "Dani Vela",
      userId: member.userId,
      startDate: "2026-01-01",
      groupIds: [(group.body as Json).id],
    })
  ).id as string;
  await addTerms(admin, daniId, { effectiveFrom: "2026-01-01", basis: "daily", amountMinor: 7_000 });

  // July is built and confirmed before anyone starts counting: a cutoff, but no timeRules in its snapshot.
  await build(JULY);
  expect((await confirm(JULY)).snapshot).not.toHaveProperty("timeRules");

  await req(admin, "PATCH", "/hr/settings", { clockFrom: "2031-03-01" });
  const { first } = periodBounds(MARCH);
  for (let d = first; d <= "2031-03-31"; d = addDays(d, 1)) {
    if (isoWeekday(d) > 5 || d === "2031-03-14") continue;
    await seedTap("clock_in", d, "09:00");
    await seedTap("clock_out", d, "17:00");
  }
  const march = await build(MARCH, MARCH_NOW);
  expect(march.snapshot.timeCutoff).toBe("2031-03-23");
  const confirmed = await confirm(MARCH);
  expect(confirmed.status).toBe("confirmed");
}, 180_000);

afterAll(async () => {
  vi.useRealTimers();
  await su?.end();
  await stack?.stop();
});

describe("a correction to a confirmed month settles in the next open month, once (D-40, PD-20)", () => {
  let march: Json;
  let inId: string;
  let outId: string;

  it("a full worked 14 Mar after Confirm writes one agreed +70.00 row in April citing March", async () => {
    march = await monthOf(MARCH);
    const hashBefore = march.snapshot_hash;
    const linesBefore = await confirmedCount(march.id);
    inId = await seedTap("clock_in", "2031-03-14", "09:00");
    outId = await seedTap("clock_out", "2031-03-14", "17:00");
    await reconcile("2031-03-14", "2031-03-14", APRIL_NOW);
    expect(await timeRows(march.id)).toEqual([
      {
        period: "2031-04",
        person_id: daniId,
        route_id: routeId,
        kind: "adjustment",
        stage: "agreed",
        amount_minor: 7_000,
        currency: "EUR",
        source: "time",
        reason: "Time correction for 2031-03",
        month_id: null,
        corrects_month_id: march.id,
      },
    ]);
    const after = await monthOf(MARCH);
    expect(after.status).toBe("confirmed");
    expect(after.snapshot_hash).toBe(hashBefore);
    expect(await confirmedCount(march.id)).toBe(linesBefore);
    const audits = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.time_reconciled'",
      [orgId],
    );
    expect(audits.map((a) => a.metadata)).toEqual([{ monthId: march.id, personId: daniId, rows: 1 }]);
  });

  it("running it again, directly or through the queue, writes nothing", async () => {
    await reconcile("2031-03-14", "2031-03-14", APRIL_NOW);
    const { core } = stack.built;
    await core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      core.jobs.sendInTx(tx, "hr.time_changed", {
        organizationId: orgId,
        personId: daniId,
        from: "2031-03-14",
        to: "2031-03-14",
      }),
    );
    expect(await stack.built.core.jobs.drain("hr.time_changed")).toBeGreaterThanOrEqual(1);
    expect(await timeRows(march.id)).toHaveLength(1);
  });

  it("the April build shows it as an adjustment line", async () => {
    const april = await build("2031-04", APRIL_NOW);
    const adjustments = (april.output.lines as Json[]).filter(
      (l) => l.personId === daniId && l.kind === "adjustment",
    );
    expect(adjustments.map((l) => [l.amountMinor, l.breakdown])).toEqual([
      [7_000, "Adjustment for 2031-04: Time correction for 2031-03"],
    ]);
  });

  it("a later change that reverses it writes the opposite row and queues April's rebuild", async () => {
    await voidTaps([inId, outId], "2031-03-14");
    await reconcile("2031-03-14", "2031-03-14", APRIL_NOW);
    const written = await timeRows(march.id);
    expect(written.map((r) => [r.period, r.kind, r.amount_minor])).toEqual([
      ["2031-04", "adjustment", 7_000],
      ["2031-04", "deduction", -7_000],
    ]);
    const april = await monthOf("2031-04");
    const queued = await rows(
      "select id from pgboss.job where name = 'hr.month_build' and singleton_key = $1 and state = 'created'",
      [`facts:${april.id}`],
    );
    expect(queued).toHaveLength(1);
    expect((await monthOf(MARCH)).status).toBe("confirmed");
  });

  it("clock taps never reach a month confirmed while clock_from was null (no timeRules in its snapshot)", async () => {
    const july = await monthOf(JULY);
    await seedTap("clock_in", "2031-07-07", "09:00");
    await seedTap("clock_out", "2031-07-07", "17:00");
    await reconcile("2031-07-07", "2031-07-07", APRIL_NOW);
    expect(await timeRows(july.id)).toEqual([]);
  });
});

describe("Confirm re-queues the people with rows citing the month, so a reopened month nets out (PD-20)", () => {
  it("after a reopen and a new Confirm the worker writes the delta that nets the earlier rows", async () => {
    // Back to a worked 14 Mar: +70.00 again (rows now net to +70.00).
    await seedTap("clock_in", "2031-03-14", "09:30");
    await seedTap("clock_out", "2031-03-14", "17:30");
    await reconcile("2031-03-14", "2031-03-14", APRIL_NOW);
    const march = await monthOf(MARCH);
    const net = async () => (await timeRows(march.id)).reduce((s, r) => s + r.amount_minor, 0);
    expect(await net()).toBe(7_000);

    const reopened = await req(admin, "POST", `/hr/months/${march.id}/reopen`, {});
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    const rebuilt = await drainBuild(MARCH, APRIL_NOW);
    expect(rebuilt.snapshot.timeCutoff).toBe("2031-03-31");
    expect(
      (rebuilt.output.lines as Json[]).filter((l) => l.personId === daniId && l.kind === "deduction"),
    ).toEqual([]);
    await confirm(MARCH);
    const queued = await rows(
      "select data from pgboss.job where name = 'hr.time_changed' and data->>'personId' = $1 and state = 'created'",
      [daniId],
    );
    expect(queued.map((j) => j.data)).toEqual([
      { organizationId: orgId, personId: daniId, from: "2031-03-01", to: "2031-03-31" },
    ]);
    expect(await stack.built.core.jobs.drain("hr.time_changed")).toBe(1);
    expect(await net()).toBe(0);
    expect((await timeRows(march.id)).at(-1)).toMatchObject({
      period: "2031-04",
      kind: "deduction",
      amount_minor: -7_000,
    });
  });

  it("a closed month never changes: its difference still settles in the next open month", async () => {
    const march = await monthOf(MARCH);
    await su.query("update app.hr_months set status = 'closed', closed_at = now() where id = $1", [march.id]);
    const lines = await confirmedCount(march.id);
    const day = await rows(
      "select id from app.hr_time_events where person_id = $1 and local_date = '2031-03-14' and kind <> 'void' and id not in (select voids from app.hr_time_events where voids is not null)",
      [daniId],
    );
    await voidTaps(
      day.map((e) => e.id as string),
      "2031-03-14",
    );
    await reconcile("2031-03-14", "2031-03-14", APRIL_NOW);
    expect((await timeRows(march.id)).at(-1)).toMatchObject({
      period: "2031-04",
      kind: "deduction",
      amount_minor: -7_000,
    });
    const after = await monthOf(MARCH);
    expect(after.status).toBe("closed");
    expect(after.snapshot_hash).toBe(march.snapshot_hash);
    expect(await confirmedCount(march.id)).toBe(lines);
  });
});

describe("the rest of what the worker does (PD-20, PD-23)", () => {
  it("a change on a day of a proposed month queues that month's rebuild (one per minute slot) and nothing else", async () => {
    const may = await build("2031-05");
    const ledgerBefore = await rows("select id from app.hr_ledger where organization_id = $1", [orgId]);
    await reconcile("2031-05-06", "2031-05-06", APRIL_NOW);
    await reconcile("2031-05-06", "2031-05-06", APRIL_NOW);
    const queued = await rows(
      "select id from pgboss.job where name = 'hr.month_build' and singleton_key = $1 and state = 'created'",
      [`facts:${may.id}`],
    );
    expect(queued).toHaveLength(1);
    expect(await rows("select id from app.hr_ledger where organization_id = $1", [orgId])).toHaveLength(
      ledgerBefore.length,
    );
  });

  it("marks the day's open unclosed_day question answered once the day derives closed", async () => {
    const day = "2031-06-11";
    const q = await one(
      `insert into app.hr_questions (organization_id, kind, person_id, target_user_id, text, day)
       values ($1, 'unclosed_day', $2, $3, 'Unclosed day', $4) returning id`,
      [orgId, daniId, daniUserId, day],
    );
    await seedTap("clock_in", day, "09:00");
    await reconcile(day, day, APRIL_NOW);
    expect((await one("select status from app.hr_questions where id = $1", [q.id])).status).toBe("open");
    await seedTap("clock_out", day, "17:00");
    await reconcile(day, day, APRIL_NOW);
    const answered = await one("select status, closed_at from app.hr_questions where id = $1", [q.id]);
    expect(answered.status).toBe("answered");
    expect(answered.closed_at).not.toBeNull();
  });
});
