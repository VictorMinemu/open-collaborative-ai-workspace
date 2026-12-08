import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, addTerms, type HrStack, startHrStack } from "../../testing-hr";

/**
 * 07.20-05 (D-05, D-22, D-23, D-24, D-27, D-30, D-41, PD-02, PD-16, PD-17, PD-22, PD-28, PD-30; ADR-0055): the
 * configuration the clock, the engine and the follow-up read, on real PostgreSQL: a group's working week and calendar,
 * a person's time zone, weekly hours on terms (absent when unset, so 07.19 snapshots hash the same), the time
 * settings, the workers channel (created or chosen, with the HR agent in it) and preset A's time structure. Every name
 * is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let otherOrgId: string;
let member: TestClient;
let memberId: string;
let person: Json;
let groupId: string;
let calendarId: string;
let archivedCalendarId: string;
let foreignCalendarId: string;

const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const send = (as: TestClient, method: "POST" | "PATCH" | "PUT", path: string, body: Json) =>
  as.request(method, `/api/v1${path}`, body);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const audits = (action: string, organizationId = orgId) =>
  rows(
    "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
    [organizationId, action],
  );

async function insertCalendar(org: string, name: string, archived = false): Promise<string> {
  const [row] = await rows(
    `insert into app.hr_calendars (organization_id, name, archived_at) values ($1, $2, $3) returning id`,
    [org, name, archived ? new Date().toISOString() : null],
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
  ({ client: member, userId: memberId } = await addMember(stack, admin, "Milo Brand"));
  const outsider = await addMember(stack, admin, "Bea Other");
  otherOrgId = await moveToNewOrganization(su, outsider.userId, "admin");

  const group = await send(admin, "POST", "/hr/groups", {
    name: "Warehouse",
    timePolicy: "deduct",
    currency: "EUR",
  });
  expect(group.status, JSON.stringify(group.body)).toBe(200);
  groupId = (group.body as Json).id;
  person = await addPerson(admin, { displayName: "Milo Brand", userId: memberId, startDate: "2024-01-01" });
  calendarId = await insertCalendar(orgId, "Warehouse holidays");
  archivedCalendarId = await insertCalendar(orgId, "Old holidays", true);
  foreignCalendarId = await insertCalendar(otherOrgId, "Their holidays");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a group's working week and calendar (D-23, PD-16, PD-17)", () => {
  it("a group created without them answers Mon–Fri, 480 minutes and no calendar", async () => {
    const list = await get(admin, "/hr/groups");
    expect(list.status).toBe(200);
    const group = (list.body as unknown as Json[]).find((g) => g.id === groupId);
    expect(group).toMatchObject({ workDays: [1, 2, 3, 4, 5], dailyMinutes: 480, calendarId: null });
  });

  it("a manager sets them; the group read answers them; the audit names the fields only", async () => {
    const res = await send(admin, "PATCH", `/hr/groups/${groupId}`, {
      workDays: [1, 2, 3, 4],
      dailyMinutes: 540,
      calendarId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ workDays: [1, 2, 3, 4], dailyMinutes: 540, calendarId });
    const group = ((await get(admin, "/hr/groups")).body as unknown as Json[]).find((g) => g.id === groupId);
    expect(group).toMatchObject({ workDays: [1, 2, 3, 4], dailyMinutes: 540, calendarId });
    const [audit] = (await audits("hr.group_updated")).slice(-1);
    expect(audit!.metadata).toEqual({ groupId, changed: ["calendarId", "dailyMinutes", "workDays"] });
  });

  it("a group created with them stores them", async () => {
    const res = await send(admin, "POST", "/hr/groups", {
      name: "Weekend crew",
      timePolicy: "monitor",
      currency: "EUR",
      workDays: [6, 7],
      dailyMinutes: 300,
      calendarId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ workDays: [6, 7], dailyMinutes: 300, calendarId });
  });

  it("another tenant's or an archived calendar answers 400 calendar_not_found", async () => {
    for (const id of [foreignCalendarId, archivedCalendarId]) {
      const res = await send(admin, "PATCH", `/hr/groups/${groupId}`, { calendarId: id });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body).toMatchObject({ error: { code: "calendar_not_found" } });
      const created = await send(admin, "POST", "/hr/groups", {
        name: `Refused ${id.slice(0, 4)}`,
        timePolicy: "monitor",
        currency: "EUR",
        calendarId: id,
      });
      expect(created.status).toBe(400);
    }
    const [row] = await rows("select calendar_id from app.hr_groups where id = $1", [groupId]);
    expect(row!.calendar_id).toBe(calendarId);
  });

  it("a member reads groups but cannot change them (403)", async () => {
    expect((await get(member, "/hr/groups")).status).toBe(200);
    const res = await send(member, "PATCH", `/hr/groups/${groupId}`, { dailyMinutes: 60 });
    expect(res.status).toBe(403);
    const [row] = await rows("select daily_minutes from app.hr_groups where id = $1", [groupId]);
    expect(row!.daily_minutes).toBe(540);
  });
});

describe("a person's time zone (D-22)", () => {
  it("a manager sets it, the person read and the member's own My HR answer it, null clears it", async () => {
    expect(person.timeZone).toBeNull();
    const res = await send(admin, "PATCH", `/hr/people/${person.id}`, { timeZone: "America/Bogota" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ timeZone: "America/Bogota" });
    expect((await get(admin, `/hr/people/${person.id}`)).body).toMatchObject({ timeZone: "America/Bogota" });
    expect((await get(member, "/hr/me")).body).toMatchObject({ person: { timeZone: "America/Bogota" } });
    const [audit] = (await audits("hr.person_updated")).slice(-1);
    expect(audit!.metadata).toEqual({ personId: person.id, changed: ["timeZone"] });

    expect((await send(admin, "PATCH", `/hr/people/${person.id}`, { timeZone: "Mars/Base" })).status).toBe(
      400,
    );
    const cleared = await send(admin, "PATCH", `/hr/people/${person.id}`, { timeZone: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ timeZone: null });
  });

  it("a person created with a zone stores it; a member cannot change their own", async () => {
    const created = await addPerson(admin, { displayName: "Ivo Lund", timeZone: "Europe/Lisbon" });
    expect(created.timeZone).toBe("Europe/Lisbon");
    const res = await send(member, "PATCH", `/hr/people/${person.id}`, { timeZone: "Asia/Tokyo" });
    expect(res.status).toBe(403);
  });
});

describe("weekly hours on terms (PD-02, PD-16)", () => {
  it("stores and answers weeklyMinutes when set; terms without it have no weeklyMinutes key at all", async () => {
    const withHours = await addTerms(admin, person.id as string, {
      effectiveFrom: "2031-02-01",
      weeklyMinutes: 2250,
    });
    expect(withHours.weeklyMinutes).toBe(2250);
    const plain = await addTerms(admin, person.id as string, { effectiveFrom: "2031-03-01" });
    expect(Object.hasOwn(plain, "weeklyMinutes")).toBe(false);
    const list = (await get(admin, `/hr/people/${person.id}/terms`)).body as unknown as Json[];
    expect(list.find((t) => t.id === withHours.id)).toMatchObject({ weeklyMinutes: 2250 });
    expect(Object.hasOwn(list.find((t) => t.id === plain.id)!, "weeklyMinutes")).toBe(false);
  });
});

describe("a change on a proposed month queues its rebuild (07.19 CR-01)", () => {
  it("a working-week edit queues the delayed rebuild of the proposed month", async () => {
    const [month] = await rows(
      `insert into app.hr_months (organization_id, period, status, confirmation_seq)
       values ($1, '2026-10', 'proposed', 1) returning id`,
      [orgId],
    );
    const res = await send(admin, "PATCH", `/hr/groups/${groupId}`, { workDays: [1, 2, 3, 4, 5] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const started = (await audits("hr.month_build_started")).filter((a) => a.metadata.monthId === month!.id);
    expect(started).toHaveLength(1);
    expect(started[0]!.metadata).toMatchObject({ trigger: "facts_changed" });
  });
});
