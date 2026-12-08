import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";

/**
 * 07.20-09 Task 3 (HRT-05; D-30, D-33, PD-17, PD-20, PD-24; ADR-0055): holiday calendars. Managers keep the calendars
 * and their holidays (one by one or pasted), every member reads them, a removed holiday stays as history, and every
 * change queues the month of each person on that calendar. Managers see the month's people × days with the holidays.
 * Real PostgreSQL; every name is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let latamId: string;
let spainId: string;
let latamCalendar: string;
let madridId: string;
let ana: { client: TestClient; userId: string; personId: string };
let ben: { client: TestClient; userId: string; personId: string };
let dani: { client: TestClient; userId: string; personId: string };
let cleo: { client: TestClient; userId: string; personId: string };
let eve: { client: TestClient; userId: string; personId: string };

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const changedJobs = () =>
  rows("select data from pgboss.job where name = 'hr.time_changed' order by created_on, data->>'personId'");
const clearChanged = () => su.query("delete from pgboss.job where name = 'hr.time_changed'");

async function hrMember(name: string, groupIds: string[]) {
  const { client, userId } = await addMember(stack, admin, name);
  const person = await addPerson(admin, { displayName: name, userId, startDate: "2025-01-01", groupIds });
  return { client, userId, personId: person.id as string };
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
  const latam = groups.find((g) => g.name === "LatAm")!;
  latamId = latam.id;
  latamCalendar = latam.calendarId;
  spainId = groups.find((g) => g.name === "Spain")!.id;
  ana = await hrMember("Ana Ruiz", [latamId]);
  ben = await hrMember("Ben Hollow", [latamId]);
  dani = await hrMember("Dani Vega", [spainId]);
  cleo = await hrMember("Cleo Marsh", []);
  eve = await hrMember("Eve Stone", [latamId]);
  await su.query("update app.hr_people set status = 'left', end_date = '2026-01-31' where id = $1", [
    eve.personId,
  ]);
  await su.query(
    "update app.hr_absence_policies set days_per_year_halves = 44, carry_over_cap_halves = 0 where organization_id = $1 and type_key = 'vacation' and group_id = $2",
    [orgId, latamId],
  );
  await su.query(
    `insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via, requested_by_user_id, decided_by_user_id, decided_at)
     values ($1, $2, 'vacation', '2031-03-03', '2031-03-05', 'approved', 'panel', $3, $3, now())`,
    [orgId, ana.personId, ana.userId],
  );
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("calendars and holidays (D-30, PD-17)", () => {
  it("a manager creates a calendar; every member reads the list; a member cannot write", async () => {
    expect(latamCalendar).toBeTruthy();
    const res = await admin.request("POST", "/api/v1/hr/calendars", { name: "Madrid" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    madridId = (res.body as Json).id;
    expect(res.body).toMatchObject({ name: "Madrid", archivedAt: null, holidayCount: 0 });
    const list = await ana.client.request("GET", "/api/v1/hr/calendars");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect((list.body as unknown as Json[]).map((c) => c.name).sort()).toEqual(["LatAm", "Madrid", "Spain"]);
    expect((await ana.client.request("POST", "/api/v1/hr/calendars", { name: "Mine" })).status).toBe(403);
    const renamed = await admin.request("PATCH", `/api/v1/hr/calendars/${madridId}`, { name: "Madrid city" });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body).toMatchObject({ name: "Madrid city" });
  });

  it("holidays are added one by one or pasted (existing dates skipped, bad lines reported)", async () => {
    const one = await admin.request("POST", `/api/v1/hr/calendars/${madridId}/holidays`, {
      date: "2031-01-06",
      name: "Epiphany",
    });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({ calendarId: madridId, date: "2031-01-06", name: "Epiphany" });
    const again = await admin.request("POST", `/api/v1/hr/calendars/${madridId}/holidays`, {
      date: "2031-01-06",
      name: "Epiphany",
    });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: "holiday_exists" } });

    const paste = await admin.request("POST", `/api/v1/hr/calendars/${madridId}/holidays/paste`, {
      text: "2031-01-06 Epiphany\n01/05/2031 Labour Day\nnot-a-date Party\n\n2031-12-25",
    });
    expect(paste.status, JSON.stringify(paste.body)).toBe(200);
    expect(paste.body).toEqual({ added: 2, skipped: 1, errors: [{ line: 3, reason: "date" }] });

    const list = await ben.client.request("GET", `/api/v1/hr/calendars/${madridId}/holidays`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect((list.body as unknown as Json[]).map((h) => [h.date, h.name])).toEqual([
      ["2031-01-06", "Epiphany"],
      ["2031-05-01", "Labour Day"],
      ["2031-12-25", "Holiday"],
    ]);
    const cals = (await ben.client.request("GET", "/api/v1/hr/calendars")).body as unknown as Json[];
    expect(cals.find((c) => c.id === madridId)).toMatchObject({ holidayCount: 3 });

    const holidayId = (one.body as Json).id;
    expect(
      (
        await ben.client.request("POST", `/api/v1/hr/calendars/${madridId}/holidays`, {
          date: "2031-02-02",
          name: "X",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await ben.client.request("POST", `/api/v1/hr/calendars/${madridId}/holidays/paste`, {
          text: "2031-02-02",
        })
      ).status,
    ).toBe(403);
    expect(
      (await ben.client.request("DELETE", `/api/v1/hr/calendars/${madridId}/holidays/${holidayId}`)).status,
    ).toBe(403);
  });

  it("removing a holiday keeps the row (removed_at) and frees its date", async () => {
    const [h] = await rows("select id from app.hr_holidays where calendar_id = $1 and date = '2031-12-25'", [
      madridId,
    ]);
    const res = await admin.request("DELETE", `/api/v1/hr/calendars/${madridId}/holidays/${h!.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(204);
    const [row] = await rows("select removed_at from app.hr_holidays where id = $1", [h!.id]);
    expect(row!.removed_at).not.toBeNull();
    const list = (await ana.client.request("GET", `/api/v1/hr/calendars/${madridId}/holidays`))
      .body as unknown as Json[];
    expect(list.map((x) => x.date)).not.toContain("2031-12-25");
    const again = await admin.request("POST", `/api/v1/hr/calendars/${madridId}/holidays`, {
      date: "2031-12-25",
      name: "Christmas",
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((await admin.request("DELETE", `/api/v1/hr/calendars/${madridId}/holidays/${h!.id}`)).status).toBe(
      404,
    );
  });

  it("a concurrent add of the same date is 409 holiday_exists, and a paste counts it as skipped (07.20 LO-05)", async () => {
    // A second connection holds the same date uncommitted: the API's check cannot see it and its insert waits.
    const other = new pg.Client({ connectionString: stack.db.superuserUrl });
    await other.connect();
    try {
      const hold = async (date: string) => {
        await other.query("begin");
        await other.query(
          "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, $3, 'Held')",
          [orgId, madridId, date],
        );
      };
      await hold("2031-11-11");
      const add = admin.request("POST", `/api/v1/hr/calendars/${madridId}/holidays`, {
        date: "2031-11-11",
        name: "Armistice",
      });
      await new Promise((r) => setTimeout(r, 300));
      await other.query("commit");
      const res = await add;
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "holiday_exists" } });

      await hold("2031-11-12");
      const paste = admin.request("POST", `/api/v1/hr/calendars/${madridId}/holidays/paste`, {
        text: "2031-11-12 Held\n2031-11-13 Fresh",
      });
      await new Promise((r) => setTimeout(r, 300));
      await other.query("commit");
      const pasted = await paste;
      expect(pasted.status, JSON.stringify(pasted.body)).toBe(200);
      expect(pasted.body).toEqual({ added: 1, skipped: 1, errors: [] });
    } finally {
      await other.end();
    }
  });
});

describe("every holiday change reaches the people on that calendar (PD-17, PD-20)", () => {
  let holidayId: string;

  it("adding a holiday to LatAm queues one hr.time_changed per active LatAm person, none for others; audited", async () => {
    await clearChanged();
    const res = await admin.request("POST", `/api/v1/hr/calendars/${latamCalendar}/holidays`, {
      date: "2031-03-04",
      name: "Carnival",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    holidayId = (res.body as Json).id;
    const jobs = (await changedJobs()).map((j) => j.data);
    expect(jobs).toHaveLength(2);
    expect(jobs).toEqual(
      expect.arrayContaining([
        { organizationId: orgId, personId: ana.personId, from: "2031-03-04", to: "2031-03-04" },
        { organizationId: orgId, personId: ben.personId, from: "2031-03-04", to: "2031-03-04" },
      ]),
    );
    const audits = await rows(
      "select metadata from app.audit_events where action = 'hr.calendar_changed' and resource_id = $1",
      [latamCalendar],
    );
    expect(audits.map((a) => a.metadata)).toEqual([{ calendarId: latamCalendar }]);
  });

  it("a new holiday inside an approved vacation counts one working day fewer", async () => {
    const mine = (await ana.client.request("GET", "/api/v1/hr/absences/mine?year=2031")).body as Json;
    expect((mine.balances as Json[]).find((b) => b.typeKey === "vacation")).toMatchObject({
      approvedHalves: 4,
      remainingHalves: 40,
    });
    expect((mine.absences as Json[])[0]).toMatchObject({ from: "2031-03-03", workingHalves: 4 });
  });

  it("GET /hr/absences/calendar gives managers the month's people × absences and holidays; members 403", async () => {
    const res = await admin.request("GET", `/api/v1/hr/absences/calendar?month=2031-03&groupId=${latamId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    expect(body.month).toBe("2031-03");
    expect(body.days).toHaveLength(31);
    expect(body.days[0]).toBe("2031-03-01");
    expect((body.people as Json[]).map((p) => [p.displayName, p.calendarId])).toEqual([
      ["Ana Ruiz", latamCalendar],
      ["Ben Hollow", latamCalendar],
    ]);
    expect((body.people as Json[])[0]!.entries).toEqual([
      expect.objectContaining({
        typeKey: "vacation",
        from: "2031-03-03",
        to: "2031-03-05",
        status: "approved",
      }),
    ]);
    expect(body.holidays).toEqual([{ calendarId: latamCalendar, date: "2031-03-04", name: "Carnival" }]);

    const all = (await admin.request("GET", "/api/v1/hr/absences/calendar?month=2031-03")).body as Json;
    expect((all.people as Json[]).map((p) => p.displayName)).toEqual([
      "Ana Ruiz",
      "Ben Hollow",
      "Cleo Marsh",
      "Dani Vega",
    ]);
    expect((await ana.client.request("GET", "/api/v1/hr/absences/calendar?month=2031-03")).status).toBe(403);
  });

  it("removing it queues the same people again and the vacation counts its three days", async () => {
    await clearChanged();
    const res = await admin.request("DELETE", `/api/v1/hr/calendars/${latamCalendar}/holidays/${holidayId}`);
    expect(res.status).toBe(204);
    const jobs = (await changedJobs()).map((j) => j.data.personId).sort();
    expect(jobs).toEqual([ana.personId, ben.personId].sort());
    const mine = (await ana.client.request("GET", "/api/v1/hr/absences/mine?year=2031")).body as Json;
    expect((mine.balances as Json[]).find((b) => b.typeKey === "vacation")).toMatchObject({
      approvedHalves: 6,
    });
  });

  it("the organization's default calendar reaches people whose groups set none", async () => {
    const set = await admin.request("PATCH", "/api/v1/hr/settings", { calendarId: madridId });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    await clearChanged();
    const res = await admin.request("POST", `/api/v1/hr/calendars/${madridId}/holidays/paste`, {
      text: "2031-08-15 Assumption\n2031-11-01 All Saints",
    });
    expect(res.body).toMatchObject({ added: 2, skipped: 0 });
    expect((await changedJobs()).map((j) => j.data)).toEqual([
      { organizationId: orgId, personId: cleo.personId, from: "2031-08-15", to: "2031-11-01" },
    ]);
    expect(dani.personId).toBeTruthy();
  });
});
