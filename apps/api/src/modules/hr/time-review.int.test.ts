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
import { tickHrTimeOrg } from "./time-tick";
import { localTimeToInstant } from "./time-zone";

/**
 * 07.20 code review fixes on the month with time (HI-01, HI-03; ADR-0055): approved absences reach pay before the
 * clock counts, and a person's clock counts from the day they could clock. Real PostgreSQL + pg-boss; past clock events
 * are seeded by the superuser at fixed instants; the build's "now" is a fixed instant (only `Date` is faked, only
 * around the job). Every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const MADRID = "Europe/Madrid";
const MARCH = "2031-03";
/** Monday 24 March 2031, 09:00 in Madrid (UTC+1 before the 30 March switch): the cutoff is Sunday the 23rd. */
const MARCH_NOW = "2031-03-24T08:00:00.000Z";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let groupId: string;
let late: string;
let early: string;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0] as Json;
const req = (as: TestClient, method: string, path: string, body?: Json) =>
  as.request(method, `/api/v1${path}`, body);
const monthOf = (period: string) =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [orgId, period]);

/** Runs `fn` with only `Date` faked to `iso` (the build job's "now"); timers and the network stay real. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/** Approves the month's Confirm card as the admin; returns the month after it. */
async function confirm(period: string): Promise<Json> {
  const m = await monthOf(period);
  const r = await one("select action_hash from app.approval_requests where id = $1", [m.approval_request_id]);
  const res = await req(admin, "POST", `/approvals/${m.approval_request_id}/decision`, {
    outcome: "approved",
    actionHash: r.action_hash,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect((res.body as Json).status).toBe("applied");
  return monthOf(period);
}

/** An approved one-day absence, as a manager's decision leaves it (seeded by the superuser). */
async function approvedAbsence(personId: string, typeKey: string, date: string): Promise<void> {
  await su.query(
    `insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via,
                                  requested_by_user_id, decided_by_user_id, decided_at)
     values ($1, $2, $3, $4, $4, 'approved', 'manager', $5, $5, now())`,
    [orgId, personId, typeKey, date, adminId],
  );
}

/** The `agreed` rows the reconciliation wrote for a month. */
const timeRows = (monthId: string) =>
  rows(
    `select period, person_id, kind, amount_minor::int as amount_minor, currency, reason
       from app.hr_ledger where corrects_month_id = $1 and source = 'time' order by created_at, id`,
    [monthId],
  );

/** Build now → the job (at `now`); returns the proposed month. */
async function build(period: string, now: string): Promise<Json> {
  const res = await req(admin, "POST", "/hr/months/build", { period });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  await at(now, () => stack.built.core.jobs.drain("hr.month_build"));
  const m = await monthOf(period);
  expect(m.status).toBe("proposed");
  return m;
}

/** One closed day 09:00 → 17:00 local (8 h, no break), seeded by the superuser. */
async function seedDay(personId: string, date: string): Promise<void> {
  for (const [kind, time] of [
    ["clock_in", "09:00"],
    ["clock_out", "17:00"],
  ] as const) {
    await su.query(
      "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, $3, $4, $5, 'sidebar')",
      [orgId, personId, kind, localTimeToInstant(date, time, MADRID), date],
    );
  }
}

/** The weekdays of `period` between two days of it, as dates. */
function weekdays(period: string, from: number, to: number): string[] {
  const { first } = periodBounds(period);
  const out: string[] = [];
  for (let d = first; d.startsWith(period); d = addDays(d, 1)) {
    const day = Number(d.slice(8, 10));
    if (day >= from && day <= to && isoWeekday(d) <= 5) out.push(d);
  }
  return out;
}

const personOf = (snapshot: Json, personId: string) =>
  (snapshot.people as Json[]).find((p) => p.personId === personId) as Json;
const linesOf = (output: Json, personId: string) =>
  (output.lines as Json[])
    .filter((l) => l.personId === personId)
    .map((l) => ({ kind: l.kind, amountMinor: l.amountMinor, breakdown: l.breakdown, source: l.source }));

/** A person on the deduct group with an account and daily terms of 70.00 EUR. */
async function deductPerson(name: string): Promise<string> {
  const member = await addMember(stack, admin, name);
  const person = await addPerson(admin, {
    displayName: name,
    userId: member.userId,
    startDate: "2026-01-01",
    groupIds: [groupId],
  });
  await addTerms(admin, person.id as string, {
    effectiveFrom: "2026-01-01",
    basis: "daily",
    amountMinor: 7_000,
    currency: "EUR",
  });
  return person.id as string;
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
  await req(admin, "PATCH", "/hr/settings", { timeZone: MADRID, clockFrom: "2031-03-01" });
  const route = await addRoute(admin, { name: "Spain direct", payerUserId: adminId });
  const group = await req(admin, "POST", "/hr/groups", {
    name: "Spain",
    timePolicy: "deduct",
    currency: "EUR",
    defaultRouteId: route.id,
  });
  expect(group.status, JSON.stringify(group.body)).toBe(200);
  groupId = (group.body as Json).id;
}, 180_000);

afterAll(async () => {
  vi.useRealTimers();
  await su?.end();
  await stack?.stop();
});

describe("approved absences reach pay while the clock does not count yet (review HI-03)", () => {
  /** Monday 27 January 2031, 09:00 in Madrid: the cutoff is Sunday the 26th; `clock_from` (1 March) is later. */
  const JANUARY = "2031-01";
  const JANUARY_NOW = "2031-01-27T08:00:00.000Z";
  /** Monday 3 February 2031, 09:00 in Madrid: the first open period from now is February. */
  const FEBRUARY_NOW = "2031-02-03T08:00:00.000Z";
  let ana: string;
  let teo: string;
  let january: Json;

  beforeAll(async () => {
    const member = await addMember(stack, admin, "Ana Ruiz");
    ana = (
      await addPerson(admin, {
        displayName: "Ana Ruiz",
        userId: member.userId,
        startDate: "2026-01-01",
        groupIds: [groupId],
      })
    ).id as string;
    await addTerms(admin, ana, {
      effectiveFrom: "2026-01-01",
      basis: "monthly",
      amountMinor: 100_000,
      currency: "EUR",
    });
    teo = (await addPerson(admin, { displayName: "Teo Dalia", startDate: "2026-01-01", groupIds: [groupId] }))
      .id as string;
    await addTerms(admin, teo, {
      effectiveFrom: "2026-01-01",
      basis: "daily",
      amountMinor: 7_000,
      currency: "EUR",
      paidVacations: true,
    });
    const inputs = await req(admin, "PUT", `/hr/people/${teo}/inputs/${JANUARY}`, {
      days: [{ from: "2031-01-01", to: "2031-01-31", quantity: "20" }],
    });
    expect(inputs.status, JSON.stringify(inputs.body)).toBe(200);
    await approvedAbsence(ana, "unpaid", "2031-01-15");
    await approvedAbsence(teo, "vacation", "2031-01-16");
    january = await build(JANUARY, JANUARY_NOW);
  }, 120_000);

  it("snapshots the absences with the cutoff, but no clock key", () => {
    expect(january.snapshot.timeCutoff).toBe("2031-01-26");
    for (const key of ["timeRules", "timeFrom"]) expect(january.snapshot).not.toHaveProperty(key);
    expect(personOf(january.snapshot, ana)).not.toHaveProperty("time");
    expect(personOf(january.snapshot, ana).absenceDays).toEqual([
      { date: "2031-01-15", typeKey: "unpaid", paid: false, half: false, reducesMonthly: true },
    ]);
  });

  it("unpaid leave reduces monthly pay; paid vacation adds to the entered days", () => {
    expect(linesOf(january.output, ana)).toEqual([
      { kind: "base", amountMinor: 100_000, breakdown: "1,000.00 EUR monthly", source: "terms" },
      {
        kind: "deduction",
        amountMinor: -4_348,
        breakdown: "1 unpaid day × 1,000.00 EUR / 23 working days (15 Jan)",
        source: "time",
      },
    ]);
    expect(linesOf(january.output, teo)).toEqual([
      {
        kind: "base",
        amountMinor: 147_000,
        breakdown: "20 days × 70.00 + 1 paid vacation day × 70.00 EUR",
        source: "input",
      },
    ]);
  });

  it("unpaid leave approved after the Confirm settles in the next open month", async () => {
    const confirmed = await confirm(JANUARY);
    await approvedAbsence(ana, "unpaid", "2031-01-29");
    await runTimeChanged(
      stack.built.core,
      { organizationId: orgId, personId: ana, from: "2031-01-29", to: "2031-01-29" },
      new Date(FEBRUARY_NOW),
    );
    expect(await timeRows(confirmed.id)).toEqual([
      {
        period: "2031-02",
        person_id: ana,
        kind: "deduction",
        amount_minor: -4_348,
        currency: "EUR",
        reason: "Time correction for 2031-01",
      },
    ]);
  });
});

describe("a person's clock counts from the day they could clock (review HI-01)", () => {
  it("records the link day once and keeps it on a re-link", async () => {
    const id = await deductPerson("Lia Moreno");
    const linked = await one(
      "select user_id, clock_start::text as clock_start from app.hr_people where id = $1",
      [id],
    );
    expect(linked.clock_start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await su.query("update app.hr_people set clock_start = '2031-03-10' where id = $1", [id]);
    await req(admin, "PATCH", `/hr/people/${id}`, { userId: null });
    await req(admin, "PATCH", `/hr/people/${id}`, { userId: linked.user_id });
    const after = await one("select clock_start::text as clock_start from app.hr_people where id = $1", [id]);
    expect(after.clock_start).toBe("2031-03-10");
  });

  it("never deducts the days before the account was linked; days after it without entry still are", async () => {
    // Linked on the 17th (no tap before): the 3rd … 14th are not missed work; the 19th has no entry and is.
    late = await deductPerson("Bo Varga");
    await su.query("update app.hr_people set clock_start = '2031-03-17' where id = $1", [late]);
    for (const date of weekdays(MARCH, 17, 21)) if (date !== "2031-03-19") await seedDay(late, date);
    // Linked on the 17th but already tapping (recorded by a manager) since the 11th: counts from the 11th.
    early = await deductPerson("Cy Okafor");
    await su.query("update app.hr_people set clock_start = '2031-03-17' where id = $1", [early]);
    for (const date of weekdays(MARCH, 11, 21)) await seedDay(early, date);

    const march = await build(MARCH, MARCH_NOW);
    expect(personOf(march.snapshot, late).time.from).toBe("2031-03-17");
    expect(personOf(march.snapshot, early).time.from).toBe("2031-03-11");
    expect(linesOf(march.output, late)).toEqual([
      { kind: "base", amountMinor: 147_000, breakdown: "21 days × 70.00 EUR", source: "time" },
      {
        kind: "deduction",
        amountMinor: -7_000,
        breakdown: "1 day × 70.00 EUR not worked (19 Mar)",
        source: "time",
      },
    ]);
    expect(linesOf(march.output, early)).toEqual([
      { kind: "base", amountMinor: 147_000, breakdown: "21 days × 70.00 EUR", source: "time" },
    ]);
  });
});

describe("the days after a confirmed month's cutoff settle once the month is over (review CR-01)", () => {
  /** Monday 31 March 2031, 09:00 in Madrid (UTC+2 after the 30 March switch): March is not over yet. */
  const LAST_DAY = "2031-03-31T07:00:00.000Z";
  /** Tuesday 1 April 2031, 09:00 in Madrid: the organization's yesterday is March's last day. */
  const APRIL_NOW = "2031-04-01T07:00:00.000Z";
  const deps = { online: { onlineUserIds: async () => new Set<string>() } };
  const tick = (now: string) => tickHrTimeOrg(stack.built.core, deps, orgId, new Date(now));
  const drainChanged = (now: string) => at(now, () => stack.built.core.jobs.drain("hr.time_changed"));
  let march: Json;

  it("confirms March on the 24th with nothing corrected afterwards", async () => {
    march = await confirm(MARCH);
    expect(march.status).toBe("confirmed");
    expect(march.snapshot.timeCutoff).toBe("2031-03-23");
    // After the cutoff Bo works the 24th … 27th and misses the 28th and the 31st; Cy never clocks again.
    for (const date of weekdays(MARCH, 24, 27)) await seedDay(late, date);
  });

  it("waits while the month is not over", async () => {
    expect((await tick(LAST_DAY)).tails).toBe(0);
    expect(await drainChanged(LAST_DAY)).toBe(0);
    expect((await monthOf(MARCH)).tail_reconciled_at).toBeNull();
  });

  it("then writes the missed tail days into the next open month, without any correction", async () => {
    expect((await tick(APRIL_NOW)).tails).toBe(1);
    expect(await drainChanged(APRIL_NOW)).toBeGreaterThanOrEqual(2);
    const rowsOf = async (personId: string) =>
      (await timeRows(march.id)).filter((r) => r.person_id === personId);
    expect(await rowsOf(late)).toEqual([
      {
        period: "2031-04",
        person_id: late,
        kind: "deduction",
        amount_minor: -14_000,
        currency: "EUR",
        reason: "Time correction for 2031-03",
      },
    ]);
    expect(await rowsOf(early)).toEqual([
      {
        period: "2031-04",
        person_id: early,
        kind: "deduction",
        amount_minor: -42_000,
        currency: "EUR",
        reason: "Time correction for 2031-03",
      },
    ]);
    expect((await monthOf(MARCH)).tail_reconciled_at).not.toBeNull();
  });

  it("sweeps a month once: the next tick queues nothing and writes nothing", async () => {
    const before = (await timeRows(march.id)).length;
    expect((await tick(APRIL_NOW)).tails).toBe(0);
    await drainChanged(APRIL_NOW);
    expect(await timeRows(march.id)).toHaveLength(before);
  });

  it("each tick moves the organization to the back of the due list (review ME-05)", async () => {
    const stamp = async () =>
      (await one("select time_ticked_at from app.hr_settings where organization_id = $1", [orgId]))
        .time_ticked_at as Date;
    const before = await stamp();
    expect(before).not.toBeNull();
    await tick(APRIL_NOW);
    expect((await stamp()).getTime()).toBeGreaterThan(before.getTime());
  });
});
