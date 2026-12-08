import { addDays } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { localDateOf, localTimeToInstant } from "./time-zone";

/**
 * 07.20-06 Task 3 (HRT-02; D-23, D-33, PD-16, PD-25, PD-27; ADR-0055): My time and the day read for managers. Every
 * total is derived on the server from the stored events; the routes take no duration. The week of 16 Nov 2026 (older than the unclosed look-back) is
 * seeded at fixed local times by the superuser. Every name is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const BOGOTA = "America/Bogota";
const MADRID = "Europe/Madrid";
const WEEK = "2026-11-16";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let latamId: string;
let spainId: string;
let ana: { client: TestClient; userId: string; personId: string };
let ben: { client: TestClient; userId: string };
let today: string;
let monIn: string;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const mine = (as: TestClient, query = "") => as.request("GET", `/api/v1/hr/time/mine${query}`);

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

async function seed(
  personId: string,
  kind: string,
  date: string,
  time: string,
  tz = BOGOTA,
): Promise<string> {
  const [row] = await rows(
    "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, break_type) values ($1, $2, $3, $4, $5, 'sidebar', $6) returning id",
    [orgId, personId, kind, localTimeToInstant(date, time, tz), date, kind === "break_start" ? "Meal" : null],
  );
  return row!.id as string;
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
  await setupHr(admin, "A");
  const groups = (await admin.request("GET", "/api/v1/hr/groups")).body as unknown as Json[];
  latamId = groups.find((g) => g.name === "LatAm")!.id;
  spainId = groups.find((g) => g.name === "Spain")!.id;
  ana = await timePerson("Ana Ruiz", latamId, BOGOTA);
  ben = await addMember(stack, admin, "Ben Hollow");
  today = localDateOf(new Date(), BOGOTA);

  // Mon 16 Nov: 09:00-17:00; Tue 17 Nov: 09:00-18:00 with a 1 h meal; Wed 18 Nov: an open clock_in; Sat 21 Nov: 2 h.
  monIn = await seed(ana.personId, "clock_in", "2026-11-16", "09:00");
  await seed(ana.personId, "clock_out", "2026-11-16", "17:00");
  await seed(ana.personId, "clock_in", "2026-11-17", "09:00");
  await seed(ana.personId, "break_start", "2026-11-17", "13:00");
  await seed(ana.personId, "break_end", "2026-11-17", "14:00");
  await seed(ana.personId, "clock_out", "2026-11-17", "18:00");
  await seed(ana.personId, "clock_in", "2026-11-18", "09:00");
  await seed(ana.personId, "clock_in", "2026-11-21", "10:00");
  await seed(ana.personId, "clock_out", "2026-11-21", "12:00");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("GET /hr/time/mine (D-33, PD-16)", () => {
  it("answers the week by day with expected minutes from the schedule, the totals, today and the entries", async () => {
    const res = await mine(ana.client, `?weekOf=2026-11-18`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    expect(body).toMatchObject({ personId: ana.personId, timeZone: BOGOTA, today: { date: today } });
    expect(body.week.start).toBe(WEEK);
    expect(
      body.week.days.map((d: Json) => [d.date, d.workedMinutes, d.scheduled, d.expectedMinutes]),
    ).toEqual([
      ["2026-11-16", 480, true, 480],
      ["2026-11-17", 480, true, 480],
      ["2026-11-18", 0, true, 480],
      ["2026-11-19", 0, true, 480],
      ["2026-11-20", 0, true, 480],
      ["2026-11-21", 120, false, 0],
      ["2026-11-22", 0, false, 0],
    ]);
    expect(body.week.days[0]).toMatchObject({ closed: true, open: false });
    expect(body.week.days[2]).toMatchObject({ closed: false, open: true });
    expect(body.week).toMatchObject({ workedMinutes: 1080, expectedMinutes: 2400 });
    expect(body.recent).toHaveLength(9);
    const ats = (body.recent as Json[]).map((e) => Date.parse(e.at));
    expect([...ats].sort((a, b) => b - a)).toEqual(ats);
    expect(body.pending).toEqual([]);
  });

  it("lists an open past day in unclosed", async () => {
    const day = addDays(today, -2);
    await seed(ana.personId, "clock_in", day, "08:00");
    const body = (await mine(ana.client)).body as Json;
    expect(body.unclosed).toContain(day);
    expect(body.week.start <= today).toBe(true);
  });

  it("terms with 2250 weekly minutes make a weekday expect 450", async () => {
    const terms = await admin.request("POST", `/api/v1/hr/people/${ana.personId}/terms`, {
      effectiveFrom: "2025-01-01",
      basis: "monthly",
      amountMinor: 100_000,
      currency: "USD",
    });
    expect(terms.status, JSON.stringify(terms.body)).toBe(200);
    await su.query("update app.hr_terms set weekly_minutes = 2250 where person_id = $1", [ana.personId]);
    const body = (await mine(ana.client, `?weekOf=${WEEK}`)).body as Json;
    expect(body.week.days.map((d: Json) => d.expectedMinutes)).toEqual([450, 450, 450, 450, 450, 0, 0]);
    expect(body.week.expectedMinutes).toBe(2250);
  });

  it("a voided entry is marked in recent and a pending correction is listed", async () => {
    const fix = await ana.client.request("POST", "/api/v1/hr/time/corrections", {
      date: "2026-11-16",
      add: [{ kind: "clock_in", time: "08:30" }],
      voidIds: [monIn],
      reason: "Started earlier",
    });
    expect(fix.status, JSON.stringify(fix.body)).toBe(200);
    const body = (await mine(ana.client, `?weekOf=${WEEK}`)).body as Json;
    expect((body.recent as Json[]).find((e) => e.id === monIn)).toMatchObject({ voided: true });
    expect((body.recent as Json[]).some((e) => e.kind === "void")).toBe(false);
    expect(body.week.days[0].workedMinutes).toBe(510);

    const dani = await timePerson("Dani Vega", spainId, MADRID);
    const day = addDays(today, -3);
    await seed(dani.personId, "clock_in", day, "09:00", MADRID);
    const pending = await dani.client.request("POST", "/api/v1/hr/time/corrections", {
      date: day,
      add: [{ kind: "clock_out", time: "17:00" }],
      reason: "Forgot to clock out",
    });
    expect(pending.status, JSON.stringify(pending.body)).toBe(200);
    const theirs = (await mine(dani.client)).body as Json;
    expect(theirs.pending).toEqual([
      expect.objectContaining({ id: (pending.body as Json).id, step: "manager" }),
    ]);
    expect(theirs.unclosed).toContain(day);
  });

  it("takes no duration from the client and answers 404 no_record without an HR record", async () => {
    expect((await mine(ana.client, "?weekOf=2026-11-16&workedMinutes=999")).status).toBe(400);
    const res = await mine(ben.client);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "no_record" } });
  });
});

describe("GET /hr/time/day for managers (PD-27, T-07.20-06-05)", () => {
  it("a manager reads Ana's day through the lens; a member who is not a manager gets 404", async () => {
    const res = await admin.request("GET", `/api/v1/hr/time/day?personId=${ana.personId}&date=2026-11-17`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      personId: ana.personId,
      displayName: "Ana Ruiz",
      summary: { state: "closed", workedMinutes: 480, breakMinutes: 60 },
    });
    const ben404 = await ben.client.request(
      "GET",
      `/api/v1/hr/time/day?personId=${ana.personId}&date=2026-11-17`,
    );
    expect(ben404.status).toBe(404);
  });
});
