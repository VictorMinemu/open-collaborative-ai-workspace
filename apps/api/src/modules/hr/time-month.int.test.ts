import { randomUUID } from "node:crypto";
import { addDays, computeMonth, isoWeekday, periodBounds } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { canonicalHash } from "../../lib/canonical-json";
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
import { createPermissionService } from "../organization";
import { createHrAgentService } from "./agent-service";
import { loadEngineInput } from "./load";
import { localTimeToInstant } from "./time-zone";

/**
 * 07.20-10 (HRT-04, HRT-05; D-25, D-31, D-40, PD-02, PD-16 … PD-19, PD-31, research Pitfalls 1, 7, 9; ADR-0055): the
 * month with time. Build now snapshots `timeCutoff` = the organization's yesterday and loads clock days up to it; a
 * missed deduct day becomes a deduction line and the card says days after the cutoff count as worked; today's taps never
 * stale Confirm (the snapshot's cutoff is reused); a 07.19 organization (no `clock_from`) and a month built before
 * 07.20 see no change. Real PostgreSQL + pg-boss; past clock events are seeded by the superuser at fixed instants; the
 * build's "now" is a fixed instant (only `Date` is faked, only around the job). Every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const MADRID = "Europe/Madrid";
const MARCH = "2031-03";
/** Built while `clock_from` is still null: the clock counts nothing in it. */
const MAY = "2031-05";
/** Monday 24 March 2031, 09:00 in Madrid (UTC+1 before the 30 March switch). */
const BUILD_NOW = "2031-03-24T08:00:00.000Z";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let spainId: string;
let dani: { client: TestClient; userId: string; personId: string };
let kimId: string;
let ivoId: string;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0] as Json;
const req = (as: TestClient, method: string, path: string, body?: Json) =>
  as.request(method, `/api/v1${path}`, body);
/** An organization the helpers act in (the first one by default). */
type Org = { admin: TestClient; orgId: string };
const main = (): Org => ({ admin, orgId });
const monthOf = (period: string, o: Org = main()) =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [o.orgId, period]);
const decide = async (as: TestClient, approvalId: string) => {
  const r = await one("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return req(as, "POST", `/approvals/${approvalId}/decision`, {
    outcome: "approved",
    actionHash: r.action_hash,
  });
};

/** Runs `fn` with only `Date` faked to `iso` (the build job's "now"); timers and the network stay real. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/** Build now → the job (at `now` when given); returns the proposed month. */
async function build(period: string, now?: string, o: Org = main()): Promise<Json> {
  const res = await req(o.admin, "POST", "/hr/months/build", { period });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  const drain = () => stack.built.core.jobs.drain("hr.month_build");
  expect(now ? await at(now, drain) : await drain()).toBe(1);
  const m = await monthOf(period, o);
  expect(m.status).toBe("proposed");
  return m;
}

/** One closed day 09:00 → 17:00 local (8 h, no break), seeded by the superuser. */
async function seedDay(
  personId: string,
  date: string,
  from = "09:00",
  to = "17:00",
  o: Org = main(),
): Promise<void> {
  for (const [kind, time] of [
    ["clock_in", from],
    ["clock_out", to],
  ] as const) {
    await su.query(
      "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, $3, $4, $5, 'sidebar')",
      [o.orgId, personId, kind, localTimeToInstant(date, time, MADRID), date],
    );
  }
}

/** The weekdays of `period` up to day `upTo`, as dates. */
function weekdays(period: string, upTo: number): string[] {
  const { first } = periodBounds(period);
  const out: string[] = [];
  for (let d = first; Number(d.slice(8, 10)) <= upTo && d.startsWith(period); d = addDays(d, 1)) {
    if (isoWeekday(d) <= 5) out.push(d);
  }
  return out;
}

const personOf = (snapshot: Json, personId: string) =>
  (snapshot.people as Json[]).find((p) => p.personId === personId) as Json;
const linesOf = (output: Json, personId: string) =>
  (output.lines as Json[])
    .filter((l) => l.personId === personId)
    .map((l) => ({ kind: l.kind, amountMinor: l.amountMinor, breakdown: l.breakdown, source: l.source }));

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
  const route = await addRoute(admin, { name: "Spain direct", payerUserId: adminId });
  const group = await req(admin, "POST", "/hr/groups", {
    name: "Spain",
    timePolicy: "deduct",
    currency: "EUR",
    defaultRouteId: route.id,
  });
  expect(group.status, JSON.stringify(group.body)).toBe(200);
  spainId = (group.body as Json).id;

  const member = await addMember(stack, admin, "Dani Vela");
  const daniPerson = await addPerson(admin, {
    displayName: "Dani Vela",
    userId: member.userId,
    startDate: "2026-01-01",
    groupIds: [spainId],
  });
  dani = { ...member, personId: daniPerson.id as string };
  await addTerms(admin, dani.personId, {
    effectiveFrom: "2026-01-01",
    basis: "daily",
    amountMinor: 7_000,
    currency: "EUR",
    paidVacations: true,
    paidHolidays: true,
  });
  // Kim has no account but uses the clock (seeded taps); the manager typed her March days (manual wins).
  kimId = (await addPerson(admin, { displayName: "Kim Ostra", startDate: "2026-01-01", groupIds: [spainId] }))
    .id as string;
  await addTerms(admin, kimId, { effectiveFrom: "2026-01-01", basis: "daily", amountMinor: 7_000 });
  const kimInputs = await req(admin, "PUT", `/hr/people/${kimId}/inputs/${MARCH}`, {
    days: [{ from: "2031-03-01", to: "2031-03-31", quantity: "20" }],
  });
  expect(kimInputs.status, JSON.stringify(kimInputs.body)).toBe(200);
  // Ivo invoices: no account, no clock.
  ivoId = (await addPerson(admin, { displayName: "Ivo Marsh", startDate: "2026-01-01", groupIds: [spainId] }))
    .id as string;
  await addTerms(admin, ivoId, { effectiveFrom: "2026-01-01", basis: "invoice", amountMinor: null });

  // Every scheduled day up to the 21st, except Friday the 14th for Dani; every one for Kim.
  for (const date of weekdays(MARCH, 21)) {
    if (date !== "2031-03-14") await seedDay(dani.personId, date);
    await seedDay(kimId, date);
  }
}, 180_000);

afterAll(async () => {
  vi.useRealTimers();
  await su?.end();
  await stack?.stop();
});

describe("while clock_from is null the clock changes nothing (PD-31, PD-02, review HI-03)", () => {
  it("a build carries its cutoff but no clock key, and pays exactly what the 07.19 loader pays", async () => {
    const m = await build(MAY);
    // Review HI-03: the cutoff is kept so absences decided later reconcile; nothing marks the clock as counting.
    expect(typeof m.snapshot.timeCutoff).toBe("string");
    for (const key of ["timeFrom", "timeRules", "calendars"]) expect(m.snapshot).not.toHaveProperty(key);
    for (const p of m.snapshot.people as Json[]) {
      for (const key of ["time", "absenceDays", "calendarId"]) expect(p).not.toHaveProperty(key);
    }
    const [plain, withCutoff] = await stack.built.core.db.withTenant(
      { organizationId: orgId, userId: null },
      async (tx) => [
        await loadEngineInput(tx, {
          period: MAY,
          quotes: m.snapshot.quotes,
          routeIssues: m.snapshot.routeIssues,
        }),
        await loadEngineInput(tx, {
          period: MAY,
          quotes: m.snapshot.quotes,
          routeIssues: m.snapshot.routeIssues,
          timeCutoff: m.snapshot.timeCutoff,
        }),
      ],
    );
    // Without a cutoff (a month built before 07.20) the loader is the 07.19 one: no time key at all.
    for (const key of ["timeCutoff", "timeFrom", "timeRules", "calendars"])
      expect(plain).not.toHaveProperty(key);
    for (const g of plain.groups) expect(g).not.toHaveProperty("schedule");
    expect(canonicalHash(withCutoff)).toBe(m.snapshot_hash);
    expect(computeMonth(plain).lines).toEqual(m.output.lines);
  });

  it("confirms with its hash unchanged while clock_from is still null (its own cutoff reloads it)", async () => {
    const before = await monthOf(MAY);
    const res = await decide(admin, before.approval_request_id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as Json).status).toBe("applied");
    const after = await monthOf(MAY);
    // Nobody had anything to pay in May (no inputs, no clock counted), so the Confirm closes it at once (WR-07).
    expect(["confirmed", "closed"]).toContain(after.status);
    expect(after.snapshot_hash).toBe(before.snapshot_hash);
  });
});

describe("a missed deduct day reaches the month card; today's taps never stale Confirm (D-25, D-40, PD-18)", () => {
  let march: Json;

  it("Build now on the 24th snapshots yesterday as the cutoff and the clock days up to it", async () => {
    const patched = await req(admin, "PATCH", "/hr/settings", { clockFrom: "2031-03-01" });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    march = await build(MARCH, BUILD_NOW);
    expect(march.snapshot.timeCutoff).toBe("2031-03-23");
    expect(march.snapshot).not.toHaveProperty("timeFrom");
    expect(march.snapshot.timeRules).toEqual({
      minWorkedMinutes: 240,
      weeklyDeviationPercent: 15,
      longDayMinutes: 720,
      longBreakMinutes: 120,
    });
    const spain = (march.snapshot.groups as Json[]).find((g) => g.groupId === spainId);
    expect(spain?.schedule).toEqual({ workDays: [1, 2, 3, 4, 5], dailyMinutes: 480 });
    const d = personOf(march.snapshot, dani.personId);
    expect(d.time.days).toHaveLength(14);
    expect(d.time.days[0]).toEqual({
      date: "2031-03-03",
      workedMinutes: 480,
      breakMinutes: 0,
      longestBreakMinutes: 0,
      closed: true,
      invalid: false,
    });
    expect((d.time.days as Json[]).map((x) => x.date)).not.toContain("2031-03-14");
    expect(d).not.toHaveProperty("absenceDays");
    expect(d).not.toHaveProperty("calendarId");
  });

  it("Dani's lines: base for the expected days and one deduction for the 14th, both from the clock", () => {
    expect(linesOf(march.output, dani.personId)).toEqual([
      { kind: "base", amountMinor: 147_000, breakdown: "21 days × 70.00 EUR", source: "time" },
      {
        kind: "deduction",
        amountMinor: -7_000,
        breakdown: "1 day × 70.00 EUR not worked (14 Mar)",
        source: "time",
      },
    ]);
  });

  it("an invoice external without account or events snapshots without time keys; manual days still win", () => {
    const ivo = personOf(march.snapshot, ivoId);
    for (const key of ["time", "absenceDays", "calendarId"]) expect(ivo).not.toHaveProperty(key);
    const kim = personOf(march.snapshot, kimId);
    expect(kim.time.days).toHaveLength(15);
    expect(linesOf(march.output, kimId)).toEqual([
      { kind: "base", amountMinor: 140_000, breakdown: "20 days × 70.00 EUR", source: "input" },
    ]);
  });

  it("the card counts the missing entry and says days after the cutoff count as worked", async () => {
    const [card] = await rows("select fields from app.message_cards where message_id = $1", [
      march.card_message_id,
    ]);
    const attention = (card!.fields as Json[]).find((f) => f.label === "Needs attention")?.value as string;
    expect(attention).toContain("1 day without a clock entry");
    expect(attention).toContain(
      "Days after 23 Mar are counted as worked; any difference settles next month.",
    );
  });

  it("Dani clocks in today after the build; Confirm still applies with the deduction in the ledger", async () => {
    const tap = await req(dani.client, "POST", "/hr/clock", {
      action: "clock_in",
      clientKey: "tap-after-build",
    });
    expect(tap.status, JSON.stringify(tap.body)).toBe(200);
    // The build's own "today" (24 Mar) gets a tap too: past the snapshot's cutoff, so it never stales the month.
    await su.query(
      "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, 'clock_in', $3, '2031-03-24', 'sidebar')",
      [orgId, dani.personId, BUILD_NOW],
    );
    const res = await decide(admin, march.approval_request_id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as Json).status).toBe("applied");
    const m = await monthOf(MARCH);
    expect(m.status).toBe("confirmed");
    const ledger = await rows(
      "select kind, amount_minor::int as amount_minor, breakdown, source from app.hr_ledger where month_id = $1 and person_id = $2 and stage = 'confirmed' order by kind",
      [m.id, dani.personId],
    );
    expect(ledger).toEqual([
      { kind: "base", amount_minor: 147_000, breakdown: "21 days × 70.00 EUR", source: "time" },
      {
        kind: "deduction",
        amount_minor: -7_000,
        breakdown: "1 day × 70.00 EUR not worked (14 Mar)",
        source: "time",
      },
    ]);
  });
});

describe("absences, holidays, hourly clock time and unpaid leave reach the month; the agent quotes the same (D-32, D-43, D-44)", () => {
  /** Monday 28 April 2031, 09:00 in Madrid (UTC+2 after the 30 March switch): the cutoff is Sunday the 27th. */
  const APRIL = "2031-04";
  const APRIL_NOW = "2031-04-28T07:00:00.000Z";
  let latamId: string;
  let calendarId: string;
  let teo: { client: TestClient; userId: string; personId: string };
  let ana: { client: TestClient; userId: string; personId: string };
  let hal: { client: TestClient; userId: string; personId: string };
  let april: Json;

  beforeAll(async () => {
    // The first organization, already counting from 1 March; these people have groups of their own.
    const eur = await addRoute(admin, { name: "Spain south direct", payerUserId: adminId });
    const usd = await addRoute(admin, { name: "LatAm direct", payCurrency: "USD", payerUserId: adminId });
    calendarId = (
      await one(
        "insert into app.hr_calendars (organization_id, name) values ($1, 'Spain south') returning id",
        [orgId],
      )
    ).id;
    await su.query(
      "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, '2031-04-18', 'Spring holiday')",
      [orgId, calendarId],
    );
    const south = await req(admin, "POST", "/hr/groups", {
      name: "Spain south",
      timePolicy: "deduct",
      currency: "EUR",
      defaultRouteId: eur.id,
      calendarId,
    });
    expect(south.status, JSON.stringify(south.body)).toBe(200);
    const latam = await req(admin, "POST", "/hr/groups", {
      name: "LatAm",
      timePolicy: "monitor",
      currency: "USD",
      defaultRouteId: usd.id,
    });
    expect(latam.status, JSON.stringify(latam.body)).toBe(200);
    latamId = (latam.body as Json).id;
    const person = async (name: string, groupId: string, terms: Json) => {
      const m = await addMember(stack, admin, name);
      const p = await addPerson(admin, {
        displayName: name,
        userId: m.userId,
        startDate: "2026-01-01",
        groupIds: [groupId],
      });
      await addTerms(admin, p.id as string, { effectiveFrom: "2026-01-01", ...terms });
      return { ...m, personId: p.id as string };
    };
    teo = await person("Teo Dalia", (south.body as Json).id, {
      basis: "daily",
      amountMinor: 7_000,
      currency: "EUR",
      paidVacations: true,
      paidHolidays: true,
    });
    ana = await person("Ana Ruiz", latamId, { basis: "monthly", amountMinor: 124_000, currency: "USD" });
    hal = await person("Hal Brisk", latamId, {
      basis: "hourly",
      amountMinor: 300,
      currency: "USD",
      paidVacations: true,
    });
    const absence = (personId: string, typeKey: string, date: string) =>
      su.query(
        `insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via,
                                      requested_by_user_id, decided_by_user_id, decided_at)
         values ($1, $2, $3, $4, $4, 'approved', 'manager', $5, $5, now())`,
        [orgId, personId, typeKey, date, adminId],
      );
    await absence(teo.personId, "vacation", "2031-04-07");
    await absence(teo.personId, "sick", "2031-04-08");
    await absence(teo.personId, "unpaid", "2031-04-09");
    await absence(ana.personId, "unpaid", "2031-04-09");
    await absence(hal.personId, "vacation", "2031-04-29");
    const off = new Set(["2031-04-07", "2031-04-08", "2031-04-09", "2031-04-18"]);
    for (const date of weekdays(APRIL, 25)) {
      if (!off.has(date)) await seedDay(teo.personId, date);
      // Monitor: Ana clocks only a few short days; her pay never depends on it.
      if (date <= "2031-04-04") await seedDay(ana.personId, date, "09:00", "13:00");
      await seedDay(hal.personId, date, "09:00", "17:30");
    }
    april = await build(APRIL, APRIL_NOW);
  }, 120_000);

  it("snapshots the approved absence days with paid and reducesMonthly resolved, and the calendar's holidays", () => {
    expect(april.snapshot.timeCutoff).toBe("2031-04-27");
    const t = personOf(april.snapshot, teo.personId);
    expect(t.absenceDays).toEqual([
      { date: "2031-04-07", typeKey: "vacation", paid: true, half: false, reducesMonthly: false },
      { date: "2031-04-08", typeKey: "sick", paid: true, half: false, reducesMonthly: false },
      { date: "2031-04-09", typeKey: "unpaid", paid: false, half: false, reducesMonthly: true },
    ]);
    expect(t.calendarId).toBe(calendarId);
    expect(april.snapshot.calendars).toEqual([{ calendarId, dates: ["2031-04-18"] }]);
    expect(personOf(april.snapshot, ana.personId)).not.toHaveProperty("calendarId");
  });

  it("a deduct daily person: the base carries the paid holiday, vacation and sick parts; the unpaid day is neither", () => {
    const lines = linesOf(april.output, teo.personId);
    expect(lines).toHaveLength(1);
    const [base] = lines;
    expect(base).toMatchObject({ kind: "base", amountMinor: 147_000, source: "time" });
    for (const part of [
      "18 days × 70.00",
      "1 paid holiday day × 70.00",
      "1 paid vacation day × 70.00",
      "1 paid absence day × 70.00",
    ]) {
      expect(base?.breakdown).toContain(part);
    }
  });

  it("monthly on monitor: one unpaid day off the month, and the clock never changes the pay", () => {
    const lines = linesOf(april.output, ana.personId);
    expect(lines.find((l) => l.kind === "base")?.amountMinor).toBe(124_000);
    expect(lines.filter((l) => l.source === "time")).toEqual([
      {
        kind: "deduction",
        amountMinor: -5_364,
        breakdown: "1 unpaid day × 1,240.00 USD / 22 working days (9 Apr)",
        source: "time",
      },
    ]);
  });

  it("hourly: exact clock minutes, scheduled minutes after the cutoff and the paid vacation hours", () => {
    expect(linesOf(april.output, hal.personId)).toEqual([
      {
        kind: "base",
        amountMinor: 55_650,
        breakdown: "177 h 30 min × 3.00 + 8 h paid vacation × 3.00 USD",
        source: "time",
      },
    ]);
  });

  it("the agent's calc of a person's own month quotes the build's lines (the asker's yesterday as cutoff)", async () => {
    const { core } = stack.built;
    const service = createHrAgentService(core, createPermissionService(core));
    for (const who of [teo, ana, hal]) {
      const answer = await at(APRIL_NOW, () =>
        core.db.withTenant({ organizationId: orgId, userId: who.userId }, (tx) =>
          service.calc(
            tx,
            { userId: who.userId, dm: true },
            { eventId: randomUUID(), agentId: randomUUID(), personId: who.personId, period: APRIL },
          ),
        ),
      );
      expect(answer.ok, JSON.stringify(answer)).toBe(true);
      const text = (answer as { text: string }).text;
      for (const line of linesOf(april.output, who.personId)) expect(text).toContain(line.breakdown);
    }
  });

  it("with reducesMonthly false on the unpaid policy the monthly pay keeps the day", async () => {
    await su.query(
      "insert into app.hr_absence_policies (organization_id, type_key, group_id, reduces_monthly) values ($1, 'unpaid', $2, false)",
      [orgId, latamId],
    );
    const rebuilt = await build(APRIL, APRIL_NOW);
    expect(personOf(rebuilt.snapshot, ana.personId).absenceDays).toEqual([
      { date: "2031-04-09", typeKey: "unpaid", paid: false, half: false, reducesMonthly: false },
    ]);
    expect(linesOf(rebuilt.output, ana.personId).filter((l) => l.source === "time")).toEqual([]);
  });
});
