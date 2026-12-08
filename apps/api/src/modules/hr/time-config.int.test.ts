import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, addTerms, type HrStack, setupHr, startHrStack } from "../../testing-hr";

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

describe("time settings (D-24, PD-30, PD-31)", () => {
  let agentId: string;

  beforeAll(async () => {
    agentId = (await setupHr(admin)).agentId as string;
  });

  it("answers every time field with its default until a manager sets it; clockFrom stays null", async () => {
    const view = await get(admin, "/hr/settings");
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({
      timeCheckTime: "09:00",
      breakTypes: ["Break", "Meal", "Personal"],
      minWorkedMinutes: 240,
      weeklyDeviationPercent: 15,
      longDayMinutes: 720,
      longBreakMinutes: 120,
      calendarId: null,
      workersConversationId: null,
      clockFrom: null,
    });
    expect(agentId).toBeTruthy();
  });

  it("a manager changes the check time, break types, a threshold and the default calendar", async () => {
    const res = await send(admin, "PATCH", "/hr/settings", {
      timeCheckTime: "08:30",
      breakTypes: ["Break", "Meal"],
      weeklyDeviationPercent: 20,
      calendarId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const view = (await get(admin, "/hr/settings")).body;
    expect(view).toMatchObject({
      timeCheckTime: "08:30",
      breakTypes: ["Break", "Meal"],
      weeklyDeviationPercent: 20,
      calendarId,
      longDayMinutes: 720,
    });
    const [audit] = (await audits("hr.settings_updated")).slice(-1);
    expect([...audit!.metadata.changed].sort()).toEqual([
      "breakTypes",
      "calendarId",
      "timeCheckTime",
      "weeklyDeviationPercent",
    ]);
    // The same break types again change nothing (no audit row).
    const before = (await audits("hr.settings_updated")).length;
    expect((await send(admin, "PATCH", "/hr/settings", { breakTypes: ["Break", "Meal"] })).status).toBe(200);
    expect(await audits("hr.settings_updated")).toHaveLength(before);
  });

  it("refuses an archived or foreign calendar, duplicate break types and non-managers", async () => {
    for (const id of [archivedCalendarId, foreignCalendarId]) {
      const res = await send(admin, "PATCH", "/hr/settings", { calendarId: id });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: "calendar_not_found" } });
    }
    expect((await send(admin, "PATCH", "/hr/settings", { breakTypes: ["Meal", "meal"] })).status).toBe(400);
    expect((await send(member, "PATCH", "/hr/settings", { timeCheckTime: "07:00" })).status).toBe(403);
  });

  it("clockFrom is set only by a manager, audited by field name only (PD-31)", async () => {
    const res = await send(admin, "PATCH", "/hr/settings", { clockFrom: "2026-12-07" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ clockFrom: "2026-12-07" });
    const [audit] = (await audits("hr.settings_updated")).slice(-1);
    expect(audit!.metadata).toEqual({ changed: ["clockFrom"] });
  });
});

describe("the workers channel (D-05, D-27, PD-22)", () => {
  let agentId: string;
  let tess: TestClient;
  let tessId: string;

  const members = async (conversationId: string) =>
    rows(
      "select member_kind, member_id, role from app.conversation_members where conversation_id = $1 order by member_kind",
      [conversationId],
    );
  const workersId = async () =>
    (
      await rows("select workers_conversation_id from app.hr_settings where organization_id = $1", [orgId])
    )[0]!.workers_conversation_id as string | null;

  beforeAll(async () => {
    agentId = ((await get(admin, "/hr/settings")).body as Json).agentId as string;
    ({ client: tess, userId: tessId } = await addMember(stack, admin, "Tess Grove"));
    const named = await send(admin, "PUT", `/hr/managers/${tessId}`, {});
    expect(named.status, JSON.stringify(named.body)).toBe(200);
  });

  it("a DM or a private channel is not a workers channel (400 not_a_channel)", async () => {
    const dm = await send(admin, "POST", "/dms", { participants: [{ kind: "agent", id: agentId }] });
    expect(dm.status, JSON.stringify(dm.body)).toBe(200);
    const priv = await send(admin, "POST", "/channels", { name: "hr-private", visibility: "private" });
    expect(priv.status, JSON.stringify(priv.body)).toBe(200);
    for (const id of [(dm.body as Json).id, (priv.body as Json).id]) {
      const res = await send(admin, "PATCH", "/hr/settings", { workersConversationId: id });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body).toMatchObject({ error: { code: "not_a_channel" } });
    }
    expect(await workersId()).toBeNull();
  });

  it("choosing a public channel stores it and adds the HR agent as a member", async () => {
    const channel = await send(admin, "POST", "/channels", { name: "floor-team" });
    expect(channel.status, JSON.stringify(channel.body)).toBe(200);
    const id = (channel.body as Json).id as string;
    const res = await send(admin, "PATCH", "/hr/settings", { workersConversationId: id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ workersConversationId: id });
    expect(await members(id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ member_kind: "agent", member_id: agentId })]),
    );
    const [audit] = (await audits("hr.workers_channel_set")).slice(-1);
    expect(audit!.metadata).toEqual({ conversationId: id });
  });

  it("POST /hr/workers-channel creates a public channel exactly as POST /channels does, with the HR agent in it", async () => {
    const res = await send(admin, "POST", "/hr/workers-channel", { name: "Workers" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const id = (res.body as Json).conversationId as string;
    const [conv] = await rows("select * from app.conversations where id = $1", [id]);
    expect(conv).toMatchObject({ kind: "channel", name: "workers", slug: "workers", visibility: "public" });
    const created = (await audits("channel.created")).filter((a) => a.metadata.name === "workers");
    expect(created).toHaveLength(1);
    const events = await rows(
      "select payload from app.stream_events where stream_id = $1 and type = 'conversation.created'",
      [`org:${orgId}`],
    );
    expect(events.some((e) => e.payload.conversationId === id)).toBe(true);
    expect(await members(id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ member_kind: "agent", member_id: agentId }),
        expect.objectContaining({ member_kind: "user", role: "owner" }),
      ]),
    );
    expect(await workersId()).toBe(id);
    expect((await get(admin, "/hr/settings")).body).toMatchObject({ workersConversationId: id });
    expect((await audits("hr.workers_channel_set")).slice(-1)[0]!.metadata).toEqual({ conversationId: id });
    // The same name again is the channel's own conflict; nothing else is stored.
    expect((await send(admin, "POST", "/hr/workers-channel", { name: "workers" })).status).toBe(409);
    expect(await workersId()).toBe(id);
  });

  it("a manager who may not create channels gets 403 and nothing is created; a member gets 403", async () => {
    const rule = await send(admin, "POST", "/permission-rules", {
      subjectKind: "user",
      subjectId: tessId,
      permission: "channel.create",
      effect: "deny",
    });
    expect(rule.status, JSON.stringify(rule.body)).toBe(200);
    try {
      const res = await send(tess, "POST", "/hr/workers-channel", { name: "tess-workers" });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(await rows("select id from app.conversations where name = 'tess-workers'")).toHaveLength(0);
    } finally {
      await admin.request("DELETE", `/api/v1/permission-rules/${(rule.body as Json).id as string}`);
    }
    const byMember = await send(member, "POST", "/hr/workers-channel", { name: "milo-workers" });
    expect(byMember.status).toBe(403);
    expect(await rows("select id from app.conversations where name = 'milo-workers'")).toHaveLength(0);
    // With the deny gone, the same manager may.
    const ok = await send(tess, "POST", "/hr/workers-channel", { name: "tess-workers" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it("deleting the channel nulls the workers channel and nothing else", async () => {
    const id = await workersId();
    expect(id).toBeTruthy();
    await su.query("delete from app.conversations where id = $1", [id]);
    const [row] = await rows("select * from app.hr_settings where organization_id = $1", [orgId]);
    expect(row).toMatchObject({
      organization_id: orgId,
      workers_conversation_id: null,
      time_check_time: "08:30",
      agent_id: agentId,
    });
    expect(row!.calendar_id).toBe(calendarId);
  });
});

describe("preset A's time structure (D-30, D-41, PD-13, PD-17, PD-30)", () => {
  const countIn = async (table: string, org: string, extra = "") =>
    Number(
      (await rows(`select count(*)::int as n from ${table} where organization_id = $1 ${extra}`, [org]))[0]!
        .n,
    );
  const settingsOf = async (org: string) =>
    (await rows("select * from app.hr_settings where organization_id = $1", [org]))[0]!;
  const workersMembers = async (conversationId: string) =>
    rows(
      "select member_kind, member_id from app.conversation_members where conversation_id = $1 order by member_kind",
      [conversationId],
    );

  /** Every time row preset A adds, for one organization. */
  async function expectTimeStructure(org: string) {
    const groups = await rows(
      `select g.name, g.calendar_id, c.name as calendar_name from app.hr_groups g
       left join app.hr_calendars c on c.id = g.calendar_id where g.organization_id = $1 order by g.name`,
      [org],
    );
    expect(groups.map((g) => [g.name, g.calendar_name])).toEqual([
      ["LatAm", "LatAm"],
      ["Spain", "Spain"],
    ]);
    expect(new Set(groups.map((g) => g.calendar_id)).size).toBe(2);
    expect(await countIn("app.hr_calendars", org)).toBe(2);
    expect(await countIn("app.hr_holidays", org)).toBe(0);
    const policies = await rows(
      `select p.type_key, p.days_per_year_halves, p.carry_over_cap_halves, p.accrual, p.year_start_month,
         g.name as group_name
       from app.hr_absence_policies p left join app.hr_groups g on g.id = p.group_id
       where p.organization_id = $1 order by g.name nulls first`,
      [org],
    );
    expect(policies).toEqual(
      [null, "LatAm", "Spain"].map((group_name) => ({
        type_key: "vacation",
        days_per_year_halves: null,
        carry_over_cap_halves: null,
        accrual: "upfront",
        year_start_month: 1,
        group_name,
      })),
    );
    const settings = await settingsOf(org);
    expect(settings).toMatchObject({
      break_types: ["Break", "Meal", "Personal"],
      time_check_time: "09:00",
      clock_from: null,
      preset: "A",
    });
    return settings;
  }

  it("a first preset A setup adds the calendars, the unset policies, the break types and the workers channel", async () => {
    const cleo = await addMember(stack, admin, "Cleo Fresh");
    const org = await moveToNewOrganization(su, cleo.userId, "admin");
    const view = await setupHr(cleo.client, "A");
    expect(view).toMatchObject({ preset: "A", clockFrom: null, breakTypes: ["Break", "Meal", "Personal"] });
    const settings = await expectTimeStructure(org);
    const workers = settings.workers_conversation_id as string;
    expect(workers).toBeTruthy();
    const [conv] = await rows("select * from app.conversations where id = $1", [workers]);
    expect(conv).toMatchObject({ kind: "channel", name: "workers", visibility: "public" });
    expect(await workersMembers(workers)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ member_kind: "agent", member_id: settings.agent_id }),
      ]),
    );
    const [audit] = (await audits("hr.setup", org)).slice(-1);
    expect(audit!.metadata).toMatchObject({ presetApplied: true, timeApplied: true });
  });

  it("an organization set up with preset A in 07.19 gets it once on the next setup; again changes nothing", async () => {
    const dara = await addMember(stack, admin, "Dara Legacy");
    const org = await moveToNewOrganization(su, dara.userId, "admin");
    await setupHr(dara.client, "A");
    // Back to a 07.19 organization: groups and routes, no calendar, policy, workers channel or time setting.
    const before = await settingsOf(org);
    await su.query("update app.hr_groups set calendar_id = null where organization_id = $1", [org]);
    await su.query("delete from app.hr_absence_policies where organization_id = $1", [org]);
    await su.query("delete from app.hr_calendars where organization_id = $1", [org]);
    await su.query("delete from app.conversations where id = $1", [before.workers_conversation_id]);
    await su.query(
      `update app.hr_settings set break_types = '["Break"]'::jsonb, time_check_time = '10:00'
       where organization_id = $1`,
      [org],
    );
    // This time the admin may not create channels: the structure lands, the workers channel does not.
    const rule = await send(dara.client, "POST", "/permission-rules", {
      subjectKind: "user",
      subjectId: dara.userId,
      permission: "channel.create",
      effect: "deny",
    });
    expect(rule.status, JSON.stringify(rule.body)).toBe(200);
    const audited = (await audits("hr.setup", org)).length;
    try {
      await setupHr(dara.client, "A");
    } finally {
      await dara.client.request("DELETE", `/api/v1/permission-rules/${(rule.body as Json).id as string}`);
    }
    const settings = await expectTimeStructure(org);
    expect(settings.workers_conversation_id).toBeNull();
    expect(await audits("hr.setup", org)).toHaveLength(audited + 1);
    expect((await audits("hr.setup", org)).slice(-1)[0]!.metadata).toMatchObject({
      presetApplied: false,
      timeApplied: true,
    });

    const calendars = await rows("select id from app.hr_calendars where organization_id = $1 order by id", [
      org,
    ]);
    await setupHr(dara.client, "A");
    expect(
      await rows("select id from app.hr_calendars where organization_id = $1 order by id", [org]),
    ).toEqual(calendars);
    expect(await countIn("app.hr_absence_policies", org)).toBe(3);
    expect(await countIn("app.conversations", org, "and kind = 'channel' and name = 'workers'")).toBe(0);
    expect(await audits("hr.setup", org)).toHaveLength(audited + 1);
  });

  it("an organization without preset A gets none of it", async () => {
    const before = await countIn("app.hr_calendars", orgId);
    const channels = await countIn("app.conversations", orgId, "and kind = 'channel'");
    const res = await send(admin, "POST", "/hr/setup", { preset: "A" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ preset: null, breakTypes: ["Break", "Meal"] });
    expect(await countIn("app.hr_calendars", orgId)).toBe(before);
    expect(await countIn("app.hr_absence_policies", orgId)).toBe(0);
    expect(await countIn("app.conversations", orgId, "and kind = 'channel'")).toBe(channels);
  });
});
