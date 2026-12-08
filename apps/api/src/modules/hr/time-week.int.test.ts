import { isoWeekday, weekStart } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { localDateOf, localTimeToInstant } from "./time-zone";

/**
 * 07.20-16 (HRT-06; D-20, D-21, D-33, PD-25, PD-31; ADR-0055): the managers' team week. Every cell and total is derived
 * on the server from the stored events, absences, holidays and corrections, read under the HR lens; members get 403.
 * The week of 30 Nov 2026 is seeded at fixed local times by the superuser; the live cells use the database's now.
 * Every name is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const BOGOTA = "America/Bogota";
const MADRID = "Europe/Madrid";
const WEEK = "2026-11-30";
const MON = "2026-11-30";
const TUE = "2026-12-01";
const WED = "2026-12-02";
const THU = "2026-12-03";
const FRI = "2026-12-04";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let latamId: string;
let spainId: string;
let ana: { client: TestClient; userId: string; personId: string };
let ben: { client: TestClient; userId: string; personId: string };
let caraId: string;
let benFriOut: string;
let benMonOut: string;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const week = (as: TestClient, query = "") => as.request("GET", `/api/v1/hr/time/week${query}`);
const rowOf = (body: Json, personId: string) => (body.rows as Json[]).find((r) => r.personId === personId);
const cellOf = (body: Json, personId: string, date: string) =>
  (rowOf(body, personId)?.cells as Json[] | undefined)?.find((c) => c.date === date);

async function timePerson(name: string, groupId: string, tz: string) {
  const { client, userId } = await addMember(stack, admin, name);
  const person = await addPerson(admin, {
    displayName: name,
    userId,
    startDate: "2025-01-01",
    groupIds: [groupId],
  });
  await su.query("update app.hr_people set time_zone = $2 where id = $1", [person.id, tz]);
  return { client, userId, personId: person.id as string };
}

async function seed(personId: string, kind: string, date: string, time: string, tz: string): Promise<string> {
  const [row] = await rows(
    "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, break_type) values ($1, $2, $3, $4, $5, 'sidebar', $6) returning id",
    [orgId, personId, kind, localTimeToInstant(date, time, tz), date, kind === "break_start" ? "Meal" : null],
  );
  return row!.id as string;
}

/** An event `minutesAgo` before the database's now, on that instant's local day in `tz`. */
async function seedAgo(personId: string, kind: string, minutesAgo: number, tz: string): Promise<string> {
  const [now] = await rows(`select now() - make_interval(mins => $1) as at`, [minutesAgo]);
  const at = new Date(now!.at as string | Date);
  const date = localDateOf(at, tz);
  await su.query(
    "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, break_type) values ($1, $2, $3, $4, $5, 'sidebar', $6)",
    [orgId, personId, kind, at.toISOString(), date, kind === "break_start" ? "Meal" : null],
  );
  return date;
}

async function absence(personId: string, typeKey: string, date: string, status: "approved" | "requested") {
  await su.query(
    `insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via,
                                  requested_by_user_id, decided_by_user_id, decided_at)
     values ($1, $2, $3, $4, $4, $5, 'manager', $6, $7, $8)`,
    [
      orgId,
      personId,
      typeKey,
      date,
      status,
      adminId,
      status === "approved" ? adminId : null,
      status === "approved" ? new Date().toISOString() : null,
    ],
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
  await setupHr(admin, "A");
  const groups = (await admin.request("GET", "/api/v1/hr/groups")).body as unknown as Json[];
  latamId = groups.find((g) => g.name === "LatAm")!.id;
  spainId = groups.find((g) => g.name === "Spain")!.id;
  await su.query("update app.hr_settings set clock_from = '2026-11-01' where organization_id = $1", [orgId]);

  ana = await timePerson("Ana Ruiz", latamId, BOGOTA);
  ben = await timePerson("Ben Hollow", spainId, MADRID);
  const cara = await addPerson(admin, {
    displayName: "Cara Lune",
    startDate: "2025-01-01",
    groupIds: [latamId],
  });
  caraId = cara.id as string;

  const [latam] = await rows("select calendar_id from app.hr_groups where id = $1", [latamId]);
  let calendarId = latam?.calendar_id as string | null;
  if (!calendarId) {
    const [cal] = await rows(
      "insert into app.hr_calendars (organization_id, name) values ($1, 'LatAm days') returning id",
      [orgId],
    );
    calendarId = cal!.id as string;
    await su.query("update app.hr_groups set calendar_id = $2 where id = $1", [latamId, calendarId]);
  }
  await su.query(
    "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, $3, 'Founders Day')",
    [orgId, calendarId, THU],
  );

  // Ana: Mon 09:00-17:05; Tue in at 09:00 and a break at 13:12, never out; Wed approved vacation; Thu the holiday;
  // Fri nothing.
  await seed(ana.personId, "clock_in", MON, "09:00", BOGOTA);
  await seed(ana.personId, "clock_out", MON, "17:05", BOGOTA);
  await seed(ana.personId, "clock_in", TUE, "09:00", BOGOTA);
  await seed(ana.personId, "break_start", TUE, "13:12", BOGOTA);
  await absence(ana.personId, "vacation", WED, "approved");

  // Ben: Mon-Wed 09:00-17:00, Thu a vacation still waiting, Fri 09:00-13:00.
  for (const d of [MON, TUE, WED]) {
    await seed(ben.personId, "clock_in", d, "09:00", MADRID);
    const out = await seed(ben.personId, "clock_out", d, "17:00", MADRID);
    if (d === MON) benMonOut = out;
  }
  await absence(ben.personId, "vacation", THU, "requested");
  await seed(ben.personId, "clock_in", FRI, "09:00", MADRID);
  benFriOut = await seed(ben.personId, "clock_out", FRI, "13:00", MADRID);
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("GET /hr/time/week (D-33, D-20)", () => {
  it("answers Ana's week cell by cell: worked, missing out, leave, holiday and no entry, with the totals", async () => {
    const res = await week(admin, `?start=${WEEK}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    expect(body.start).toBe(WEEK);
    expect(body.days).toEqual([MON, TUE, WED, THU, FRI, "2026-12-05", "2026-12-06"]);
    const row = rowOf(body, ana.personId)!;
    expect(row).toMatchObject({ displayName: "Ana Ruiz", usesClock: true });
    expect(row.cells.map((c: Json) => [c.date, c.state, c.workedMinutes, c.expectedMinutes])).toEqual([
      [MON, "worked", 485, 480],
      [TUE, "missing_out", 252, 480],
      [WED, "leave", null, 0],
      [THU, "holiday", null, 0],
      [FRI, "no_entry", null, 480],
      ["2026-12-05", "off", null, 0],
      ["2026-12-06", "off", null, 0],
    ]);
    expect(row.cells[1].anomalies).toEqual(["unclosed_day"]);
    expect(row.cells[2].leave).toEqual({
      typeKey: "vacation",
      label: "Vacation",
      half: false,
      status: "approved",
    });
    expect(row.cells[3].holiday).toBe("Founders Day");
    expect(row.cells[4].anomalies).toEqual(["no_entry"]);
    expect(row).toMatchObject({ totalMinutes: 737, expectedMinutes: 1440, deviation: "hours_under" });
  });

  it("a waiting vacation is a leave cell with its status, and it does not reduce the expected minutes", async () => {
    const body = (await week(admin, `?start=${WEEK}`)).body as Json;
    const thu = cellOf(body, ben.personId, THU)!;
    expect(thu).toMatchObject({ state: "leave", workedMinutes: null, expectedMinutes: 480 });
    expect(thu.leave).toEqual({ typeKey: "vacation", label: "Vacation", half: false, status: "requested" });
    expect(rowOf(body, ben.personId)).toMatchObject({ totalMinutes: 1680, expectedMinutes: 2400 });
  });

  it("someone who does not use the clock never reads no entry", async () => {
    const body = (await week(admin, `?start=${WEEK}`)).body as Json;
    const cara = rowOf(body, caraId)!;
    expect(cara.usesClock).toBe(false);
    expect(cara.cells[4]).toMatchObject({ state: "off", anomalies: [] });
    expect(cara.cells[3]).toMatchObject({ state: "holiday", holiday: "Founders Day" });
    expect(cara.deviation).toBeNull();
  });

  it("only=missing keeps the rows with a missing clock-out; groupId keeps that group's people", async () => {
    const missing = (await week(admin, `?start=${WEEK}&only=missing`)).body as Json;
    expect(missing.rows.map((r: Json) => r.personId)).toEqual([ana.personId]);
    const anomalies = (await week(admin, `?start=${WEEK}&only=anomalies`)).body as Json;
    expect(anomalies.rows.map((r: Json) => r.personId)).toContain(ana.personId);
    expect(anomalies.rows.map((r: Json) => r.personId)).not.toContain(caraId);
    const spain = (await week(admin, `?start=${WEEK}&groupId=${spainId}`)).body as Json;
    expect(spain.rows.map((r: Json) => r.personId)).toEqual([ben.personId]);
    const one = (await week(admin, `?start=${WEEK}&personId=${ana.personId}`)).body as Json;
    expect(one.rows.map((r: Json) => r.personId)).toEqual([ana.personId]);
  });

  it("marks a day a manager corrected and a day whose fix waits for a manager", async () => {
    const manager = await admin.request("POST", "/api/v1/hr/time/corrections", {
      personId: ben.personId,
      date: MON,
      add: [{ kind: "clock_out", time: "17:30" }],
      voidIds: [benMonOut],
      reason: "Stayed for the release",
    });
    expect(manager.status, JSON.stringify(manager.body)).toBe(200);
    const own = await ben.client.request("POST", "/api/v1/hr/time/corrections", {
      date: FRI,
      add: [{ kind: "clock_out", time: "14:00" }],
      voidIds: [benFriOut],
      reason: "Left later",
    });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body).toMatchObject({ status: "pending", step: "manager" });
    const body = (await week(admin, `?start=${WEEK}`)).body as Json;
    expect(cellOf(body, ben.personId, MON)).toMatchObject({ corrected: true, review: false });
    expect(cellOf(body, ben.personId, FRI)).toMatchObject({
      corrected: false,
      review: true,
      workedMinutes: 240,
    });
  });

  it("today's open session reads working now or on a break now, counted to now", async () => {
    const anaDay = await seedAgo(ana.personId, "clock_in", 3, BOGOTA);
    const benDay = await seedAgo(ben.personId, "clock_in", 3, MADRID);
    await seedAgo(ben.personId, "break_start", 1, MADRID);
    const body = (await week(admin, `?start=${weekStart(anaDay)}`)).body as Json;
    const live = cellOf(body, ana.personId, anaDay)!;
    expect(live.state).toBe("working_now");
    expect(live.workedMinutes).toBeGreaterThanOrEqual(2);
    expect(live.anomalies).toEqual([]);
    if (weekStart(benDay) === weekStart(anaDay)) {
      expect(cellOf(body, ben.personId, benDay)).toMatchObject({ state: "on_break_now" });
    }
  });

  it("defaults to the organization's current week", async () => {
    const res = await week(admin);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    expect(isoWeekday(body.start)).toBe(1);
    expect(body.start <= body.today).toBe(true);
    expect(body.days).toHaveLength(7);
  });

  it("a member gets 403; a Wednesday start or a client total is refused", async () => {
    const res = await week(ana.client, `?start=${WEEK}`);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "manager_only" } });
    expect((await week(admin, "?start=2026-12-02")).status).toBe(400);
    expect((await week(admin, `?start=${WEEK}&totalMinutes=9`)).status).toBe(400);
  });

  it("while clock_from is null no day reads no entry and no week deviates (PD-31)", async () => {
    await su.query("update app.hr_settings set clock_from = null where organization_id = $1", [orgId]);
    try {
      const body = (await week(admin, `?start=${WEEK}`)).body as Json;
      expect(cellOf(body, ana.personId, FRI)).toMatchObject({ state: "off", anomalies: [] });
      expect(cellOf(body, ana.personId, TUE)).toMatchObject({ state: "missing_out" });
      expect(rowOf(body, ana.personId)?.deviation).toBeNull();
    } finally {
      await su.query("update app.hr_settings set clock_from = '2026-11-01' where organization_id = $1", [
        orgId,
      ]);
    }
  });
});

describe("GET /hr/time/week for large teams and empty groups (D-06, T-07.20-16-03)", () => {
  it("answers 300 people in one request under 2 s, rows by name then id", async () => {
    await su.query(
      `insert into app.hr_people (organization_id, display_name, start_date, time_zone)
       select $1, 'Load ' || lpad(g::text, 3, '0'), '2025-01-01', 'America/Bogota' from generate_series(1, 298) g`,
      [orgId],
    );
    await su.query(
      `insert into app.hr_people (organization_id, display_name, start_date)
       values ($1, 'Zed Same', '2025-01-01'), ($1, 'Zed Same', '2025-01-01')`,
      [orgId],
    );
    await su.query(
      `insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source)
       select $1, p.id, k.kind, ((d::date + k.t) at time zone 'America/Bogota'), d::date, 'sidebar'
         from app.hr_people p
        cross join generate_series($2::date, $2::date + 4, interval '1 day') d
        cross join (values ('clock_in', time '09:00'), ('clock_out', time '17:00')) k(kind, t)
        where p.organization_id = $1 and p.display_name like 'Load %'`,
      [orgId, WEEK],
    );
    await week(admin, "?start=2026-11-23");
    const t0 = performance.now();
    const res = await week(admin, `?start=${WEEK}`);
    const ms = performance.now() - t0;
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    expect(ms).toBeLessThan(2000);
    const body = res.body as Json;
    expect(body.rows.length).toBeGreaterThanOrEqual(303);
    const load = (body.rows as Json[]).filter((r) => String(r.displayName).startsWith("Load "));
    expect(load).toHaveLength(298);
    expect(load[0]).toMatchObject({ displayName: "Load 001", totalMinutes: 2400, expectedMinutes: 2400 });
    const keys = (body.rows as Json[]).map((r) => [r.displayName as string, r.personId as string] as const);
    const sorted = [...keys].sort(([an, ai], [bn, bi]) =>
      an === bn ? (ai < bi ? -1 : ai > bi ? 1 : 0) : an < bn ? -1 : 1,
    );
    expect(keys).toEqual(sorted);
    expect(keys.filter(([n]) => n === "Zed Same")).toHaveLength(2);
  });

  it("a group with nobody in it answers no rows", async () => {
    const empty = await admin.request("POST", "/api/v1/hr/groups", {
      name: "Night shift",
      timePolicy: "monitor",
      currency: "USD",
    });
    expect(empty.status, JSON.stringify(empty.body)).toBe(200);
    const res = await week(admin, `?start=${WEEK}&groupId=${(empty.body as Json).id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ start: WEEK, rows: [] });
  });
});
