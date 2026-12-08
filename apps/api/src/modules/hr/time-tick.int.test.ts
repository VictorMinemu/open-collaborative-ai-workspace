import { randomUUID } from "node:crypto";
import { addDays, isoWeekday } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { proposedClockOut } from "./time-notify";
import {
  dayLabel,
  managersUnclosedText,
  presenceText,
  UNCLOSED_POINTER_TEXT,
  UNCLOSED_REASON,
  unclosedDayText,
} from "./time-text";
import { tickHrTime } from "./time-tick";
import { localDateOf, localTimeToInstant } from "./time-zone";

/**
 * 07.20-12 (HRT-03; D-04, D-05, D-26, D-27, PD-21 … PD-23, PD-27; ADR-0055): unclosed days get resolved by the HR
 * agent. At the organization's check time in each person's own zone, every active person with an account whose session
 * is still open from a past day is asked once in their DM with the HR agent, with a one-press `hr.time_correct` card
 * proposing the clock-out; a day later, if they are nowhere to be seen, the team is asked about their presence only and
 * the managers are told. The tick takes an explicit `now`, so every instant is fixed; past taps are seeded by the
 * superuser at local wall times. Real PostgreSQL + pg-boss; the online set is a stand-in (Redis is not under test).
 * Every name is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const BOGOTA = "America/Bogota";
const MADRID = "Europe/Madrid";

type Person = { client: TestClient; userId: string; personId: string; name: string };

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let adminId: string;
let agentId: string;
let latamId: string;
let spainId: string;
/** The unclosed day: a past day whose day after next is a weekday (Mon–Thu), so the escalation days are workdays. */
let d: string;

let ana: Person;
let cy: Person;
let dani: Person;
let oda: Person;
let noxId: string;
/** 24 h later: Eli is nowhere to be seen; Fay clocked in today; Gus is online; Hal is on leave; Ivy fixed the day. */
let eli: Person;
let fay: Person;
let gus: Person;
let hal: Person;
let ivy: Person;
/** Open the day after: escalated a day later than the others (no workers channel, a mixed managers channel). */
let kim: Person;
let lee: Person;
/** A member who is not an HR manager (and has no HR record). */
let ben: { client: TestClient; userId: string };

const core = () => stack.built.core;
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const at = (date: string, time: string, tz = BOGOTA) => new Date(localTimeToInstant(date, time, tz));
const nobodyOnline = { onlineUserIds: async () => new Set<string>() };
const online = (...ids: string[]) => ({ onlineUserIds: async () => new Set(ids) });
const tick = (now: Date, deps: { onlineUserIds: () => Promise<Set<string>> } = nobodyOnline) =>
  tickHrTime(core(), { online: deps }, now);
const drainNotify = () => core().jobs.drain("hr.time_notify");
const drainChanged = () => core().jobs.drain("hr.time_changed");

const questionsOf = (personId: string) =>
  rows(
    "select q.*, q.day::text as day from app.hr_questions q where kind = 'unclosed_day' and person_id = $1 order by q.day, q.created_at, q.id",
    [personId],
  );
const notifyJobs = (step: string, questionId: string) =>
  rows(
    "select data from pgboss.job where name = 'hr.time_notify' and data->>'step' = $1 and data->>'questionId' = $2",
    [step, questionId],
  );
const messagesIn = (conversationId: string) =>
  rows(
    `select m.id, m.author_kind, m.author_id, m.body, m.mentions, c.kind as card_kind, c.fields
       from app.messages m left join app.message_cards c on c.message_id = m.id
      where m.conversation_id = $1 order by m.seq`,
    [conversationId],
  );
const correctionsOf = (personId: string, date: string) =>
  rows(
    "select * from app.hr_time_corrections where person_id = $1 and local_date = $2 order by created_at, id",
    [personId, date],
  );
const requestsFor = (correctionId: string) =>
  rows(
    "select id, status, card_message_id, requested_for_user_id from app.approval_requests where kind = 'hr.time_correct' and resource_id = $1 order by created_at, id",
    [correctionId],
  );
async function decide(as: TestClient, approvalId: string, outcome: "approved" | "denied") {
  const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return as.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
    outcome,
    actionHash: a!.action_hash,
  });
}
/** The person's 1:1 DM with the HR agent (null when there is none yet). */
async function agentDmOf(userId: string): Promise<string | null> {
  const [row] = await rows(
    `select c.id from app.conversations c
       join app.conversation_members u on u.conversation_id = c.id and u.member_kind = 'user' and u.member_id = $1
       join app.conversation_members a on a.conversation_id = c.id and a.member_kind = 'agent' and a.member_id = $2
      where c.kind = 'dm'`,
    [userId, agentId],
  );
  return (row?.id as string | undefined) ?? null;
}

/** A member linked to an active HR person in `groupId`, in `tz`. */
async function timePerson(name: string, groupId: string, tz = BOGOTA): Promise<Person> {
  const { client, userId } = await addMember(stack, admin, name);
  const person = await addPerson(admin, {
    displayName: name,
    userId,
    startDate: "2025-01-01",
    groupIds: [groupId],
  });
  await su.query("update app.hr_people set time_zone = $2 where id = $1", [person.id, tz]);
  return { client, userId, personId: person.id as string, name };
}

/** Seeds one past tap at a local wall time as the superuser; returns its id. */
async function seed(
  personId: string,
  kind: string,
  date: string,
  time: string,
  tz = BOGOTA,
): Promise<string> {
  const [row] = await rows(
    "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, break_type) values ((select organization_id from app.hr_people where id = $1), $1, $2, $3, $4, 'sidebar', $5) returning id",
    [personId, kind, localTimeToInstant(date, time, tz), date, kind === "break_start" ? "Break" : null],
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
  const [owner] = await rows(
    "select user_id from app.org_members where organization_id = $1 and role = 'admin' limit 1",
    [orgId],
  );
  adminId = owner!.user_id;
  agentId = ((await admin.request("GET", "/api/v1/hr/settings")).body as Json).agentId;
  const groups = (await admin.request("GET", "/api/v1/hr/groups")).body as unknown as Json[];
  latamId = groups.find((g) => g.name === "LatAm")!.id;
  spainId = groups.find((g) => g.name === "Spain")!.id;

  d = addDays(localDateOf(new Date(), BOGOTA), -3);
  while (isoWeekday(addDays(d, 2)) > 4) d = addDays(d, -1);

  ana = await timePerson("Ana Ruiz", latamId);
  cy = await timePerson("Cy Marlow", latamId);
  dani = await timePerson("Dani Vega", spainId, MADRID);
  oda = await timePerson("Oda Crane", latamId);
  await su.query("update app.hr_people set status = 'left' where id = $1", [oda.personId]);
  noxId = (await addPerson(admin, { displayName: "Nox Arden", startDate: "2025-01-01", groupIds: [latamId] }))
    .id as string;

  // Ana: in at 09:02 with a 30 min break, never out. Cy: in at 20:00 two days before. Dani (deduct): in at 09:00.
  await seed(ana.personId, "clock_in", d, "09:02");
  await seed(ana.personId, "break_start", d, "12:00");
  await seed(ana.personId, "break_end", d, "12:30");
  await seed(cy.personId, "clock_in", addDays(d, -1), "20:00");
  await seed(dani.personId, "clock_in", d, "09:00", MADRID);
  await seed(oda.personId, "clock_in", d, "09:00");
  await seed(noxId, "clock_in", d, "09:00");

  eli = await timePerson("Eli Stone", latamId);
  fay = await timePerson("Fay Quill", latamId);
  gus = await timePerson("Gus Harrow", latamId);
  hal = await timePerson("Hal Brook", latamId);
  ivy = await timePerson("Ivy Lund", latamId);
  kim = await timePerson("Kim Sallow", latamId);
  lee = await timePerson("Lee Moss", latamId);
  ben = await addMember(stack, admin, "Ben Hollow");
  for (const p of [eli, fay, gus, hal, ivy]) await seed(p.personId, "clock_in", d, "09:00");
  for (const p of [kim, lee]) await seed(p.personId, "clock_in", addDays(d, 1), "09:00");
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("the morning after, the person is asked in their DM (D-04, D-26, PD-23)", () => {
  let questionId: string;
  let dm: string;

  it("before the check time in Ana's zone nothing is asked about her", async () => {
    await tick(at(addDays(d, 1), "08:59"));
    expect(await questionsOf(ana.personId)).toEqual([]);
  });

  it("at 09:00 her zone: one unclosed_day question asked by the HR agent and one unclosed_day post queued", async () => {
    const out = await tick(at(addDays(d, 1), "09:00"));
    expect(out.failed).toBe(0);
    const qs = await questionsOf(ana.personId);
    expect(qs).toHaveLength(1);
    const q = qs[0]!;
    questionId = q.id;
    expect(q).toMatchObject({
      kind: "unclosed_day",
      person_id: ana.personId,
      day: d,
      target_user_id: ana.userId,
      asked_by_agent_id: agentId,
      asked_by_user_id: null,
      status: "open",
      escalated_at: null,
      conversation_id: null,
      message_id: null,
    });
    expect(q.text).toBe(unclosedDayText({ displayName: "Ana Ruiz", date: d, clockIn: "09:02" }));
    expect((await notifyJobs("unclosed_day", questionId)).map((j) => j.data)).toEqual([
      { organizationId: orgId, step: "unclosed_day", questionId, correctionId: null, absenceId: null },
    ]);
  });

  it("draining posts the sentence in Ana's DM and one hr.time_correct card proposing 17:32 (09:02 + 8 h + 30 min)", async () => {
    await drainNotify();
    dm = (await agentDmOf(ana.userId))!;
    expect(dm).toBeTruthy();
    const msgs = await messagesIn(dm);
    expect(msgs.map((m) => [m.author_kind, m.author_id, m.card_kind ?? null])).toEqual([
      ["agent", agentId, null],
      ["agent", agentId, "hr"],
    ]);
    expect(msgs[0]!.body).toBe(
      `Good morning, Ana. Your clock is still running since ${dayLabel(d)}, 09:02. When did you finish?`,
    );
    expect(msgs[1]!.fields).toEqual(
      expect.arrayContaining([
        { label: "Change", value: "Out: none → 17:32" },
        { label: "Reason", value: UNCLOSED_REASON },
        { label: "Requested by", value: "The daily check" },
      ]),
    );
    const [c] = await correctionsOf(ana.personId, d);
    expect(c).toMatchObject({
      via: "job",
      step: "person",
      status: "pending",
      requested_by_agent_id: agentId,
      requested_by_user_id: null,
      add: [{ kind: "clock_out", time: "17:32", nextDay: false }],
    });
    const [req] = await requestsFor(c!.id);
    expect(req).toMatchObject({ requested_for_user_id: ana.userId, card_message_id: msgs[1]!.id });
    const [q] = await questionsOf(ana.personId);
    expect(q).toMatchObject({ conversation_id: dm, message_id: msgs[0]!.id, status: "open" });
  });

  it("another tick the same morning, and a re-sent post, add nothing", async () => {
    await tick(at(addDays(d, 1), "09:15"));
    await tick(at(addDays(d, 1), "11:45"));
    expect(await questionsOf(ana.personId)).toHaveLength(1);
    await core().db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      core().jobs.sendInTx(tx, "hr.time_notify", {
        organizationId: orgId,
        step: "unclosed_day",
        questionId,
        correctionId: null,
        absenceId: null,
      }),
    );
    await drainNotify();
    expect(await messagesIn(dm)).toHaveLength(2);
    expect(await correctionsOf(ana.personId, d)).toHaveLength(1);
  });

  it("a session opened at 20:00 two days before is proposed capped at 23:59 local", async () => {
    const day = addDays(d, -1);
    const [q] = await questionsOf(cy.personId);
    expect(q).toMatchObject({ day, status: "open" });
    const [c] = await correctionsOf(cy.personId, day);
    expect(c!.add).toEqual([{ kind: "clock_out", time: "23:59", nextDay: false }]);
  });

  it("a proposal that would be in the future is not proposed", () => {
    // 15:00 in Bogota on Wed 4 Mar.
    const now = new Date("2026-03-04T20:00:00.000Z");
    const base = { zone: BOGOTA, now, breakMinutes: 0 };
    // In at 09:00 today: 8 h later is still to come.
    expect(
      proposedClockOut({
        ...base,
        date: "2026-03-04",
        openSince: "2026-03-04T14:00:00.000Z",
        expectedMinutes: 480,
      }),
    ).toBeNull();
    // Capped at 23:59 of a day that has not ended yet.
    expect(
      proposedClockOut({
        ...base,
        date: "2026-03-04",
        openSince: "2026-03-04T15:00:00.000Z",
        expectedMinutes: 900,
      }),
    ).toBeNull();
    // Yesterday: 09:02 + 8 h + 30 min, and 20:00 + 8 h 30 min capped at 23:59.
    expect(
      proposedClockOut({
        ...base,
        date: "2026-03-03",
        openSince: "2026-03-03T14:02:00.000Z",
        expectedMinutes: 480,
        breakMinutes: 30,
      }),
    ).toEqual({ time: "17:32" });
    expect(
      proposedClockOut({
        ...base,
        date: "2026-03-03",
        openSince: "2026-03-04T01:00:00.000Z",
        expectedMinutes: 480,
        breakMinutes: 30,
      }),
    ).toEqual({ time: "23:59" });
  });

  it("Ana confirms the card: the correction applies and, after the hr.time_changed drain, the question is answered", async () => {
    const [c] = await correctionsOf(ana.personId, d);
    const [req] = await requestsFor(c!.id);
    const res = await decide(ana.client, req!.id, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [after] = await correctionsOf(ana.personId, d);
    expect(after).toMatchObject({ status: "applied", decided_by_user_id: ana.userId });
    await drainChanged();
    const [q] = await questionsOf(ana.personId);
    expect(q!.status).toBe("answered");
    expect(q!.closed_at).not.toBeNull();
  });

  it("on a deduct day Confirm moves it to a manager; the question stays open until a manager applies it", async () => {
    const [q0] = await questionsOf(dani.personId);
    expect(q0).toMatchObject({ day: d, status: "open" });
    const [c] = await correctionsOf(dani.personId, d);
    expect(c!.add).toEqual([{ kind: "clock_out", time: "17:00", nextDay: false }]);
    const [req] = await requestsFor(c!.id);
    expect((await decide(dani.client, req!.id, "approved")).status).toBe(200);
    expect((await correctionsOf(dani.personId, d))[0]).toMatchObject({ status: "pending", step: "manager" });
    await drainChanged();
    expect((await questionsOf(dani.personId))[0]!.status).toBe("open");

    await drainNotify();
    const managerReq = (await requestsFor(c!.id)).find((r) => r.requested_for_user_id !== dani.userId);
    expect(managerReq).toBeDefined();
    expect((await decide(admin, managerReq!.id, "approved")).status).toBe(200);
    expect((await correctionsOf(dani.personId, d))[0]).toMatchObject({ status: "applied" });
    await drainChanged();
    expect((await questionsOf(dani.personId))[0]!.status).toBe("answered");
  });

  it("people without an account and people who left are never asked", async () => {
    expect(await questionsOf(noxId)).toEqual([]);
    expect(await questionsOf(oda.personId)).toEqual([]);
    expect(await agentDmOf(oda.userId)).toBeNull();
  });
});

/** The organization's workers channel (set by preset A's setup). */
const workersOf = async (org: string): Promise<string | null> =>
  ((await rows("select workers_conversation_id from app.hr_settings where organization_id = $1", [org]))[0]
    ?.workers_conversation_id as string | null) ?? null;
const agentPostsIn = async (conversationId: string) =>
  (await messagesIn(conversationId)).filter((m) => m.author_kind === "agent");
/** 07.20-15: the managers' daily posts (the morning digest, the allowance questions) are not this follow-up's. */
const DAILY_POST = /^Time notices for |^\d+ time notices? yesterday\. See HR → Time\.$|vacation allowance/;
const followUp = (bodies: string[]) => bodies.filter((b) => !DAILY_POST.test(b));
const escalationJobs = (questionId: string) =>
  rows(
    "select data->>'step' as step from pgboss.job where name = 'hr.time_notify' and data->>'questionId' = $1 and data->>'step' in ('presence', 'managers_unclosed') order by created_on",
    [questionId],
  );
const handleOf = async (userId: string) =>
  ((await rows("select email from app.org_members where user_id = $1", [userId]))[0]!.email as string).split(
    "@",
  )[0]!;

describe("after 24 h: a presence-only question to the team and a notice to the managers (D-05, D-27, PD-22)", () => {
  const q = async (p: Person) => (await questionsOf(p.personId))[0]!;
  let workers: string;
  let managersDm: string;

  beforeAll(async () => {
    workers = (await workersOf(orgId))!;
    expect(workers).toBeTruthy();
    // Fay clocked in this morning; Hal is on approved leave today; Ivy's day was fixed without the correction flow.
    const today = addDays(d, 2);
    await seed(fay.personId, "clock_in", today, "08:30");
    await su.query(
      `insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via, requested_by_user_id, decided_by_user_id, decided_at)
       values ($1, $2, 'vacation', $3, $3, 'approved', 'manager', $4, $4, now())`,
      [orgId, hal.personId, today, adminId],
    );
    await seed(ivy.personId, "clock_out", d, "17:00");
  });

  it("the tick escalates each open question once: presence for Eli only, the managers for the others", async () => {
    const out = await tick(at(addDays(d, 2), "09:15"), online(gus.userId, cy.userId));
    expect(out.failed).toBe(0);
    for (const p of [eli, fay, gus, hal, cy]) {
      expect((await q(p)).escalated_at, p.name).not.toBeNull();
    }
    expect((await escalationJobs((await q(eli)).id)).map((j) => j.step)).toEqual(["presence"]);
    for (const p of [fay, gus, hal, cy]) {
      expect(
        (await escalationJobs((await q(p)).id)).map((j) => j.step),
        p.name,
      ).toEqual(["managers_unclosed"]);
    }
  });

  it("a day fixed meanwhile is answered by the tick and escalates nothing", async () => {
    const ivyQ = await q(ivy);
    expect(ivyQ).toMatchObject({ status: "answered", escalated_at: null });
    expect(await escalationJobs(ivyQ.id)).toEqual([]);
  });

  it("draining posts exactly the presence sentence in the workers channel, mentioning Eli, and tells the managers", async () => {
    await drainNotify();
    const posts = await agentPostsIn(workers);
    const handle = await handleOf(eli.userId);
    expect(posts.map((m) => m.body)).toEqual([
      `Is @${handle} around? I have no clock-in for Eli Stone today. If you see them, please let them know HR is looking for them.`,
    ]);
    expect(posts[0]!.body).toBe(presenceText(handle, "Eli Stone"));
    expect(posts[0]!.card_kind).toBeNull();
    expect(JSON.stringify(posts[0]!.mentions)).toContain(eli.userId);
    const notified = await rows("select kind from app.notifications where user_id = $1 and message_id = $2", [
      eli.userId,
      posts[0]!.id,
    ]);
    expect(notified.map((n) => n.kind)).toEqual(["mention"]);

    managersDm = (await agentDmOf(adminId))!;
    const bodies = (await agentPostsIn(managersDm)).map((m) => m.body);
    expect(bodies).toEqual(
      expect.arrayContaining([
        managersUnclosedText("Eli Stone", d, true),
        managersUnclosedText("Fay Quill", d, false),
        managersUnclosedText("Gus Harrow", d, false),
        managersUnclosedText("Hal Brook", d, false),
        managersUnclosedText("Cy Marlow", addDays(d, -1), false),
      ]),
    );
    expect(managersUnclosedText("Eli Stone", d, true)).toBe(
      `Eli Stone hasn't fixed the clock-out of ${dayLabel(d)} yet. I asked in the workers channel if anyone has seen them.`,
    );
    expect(followUp(bodies).filter((b) => b.includes("Ivy Lund"))).toEqual([]);
  });

  it("later ticks never escalate again", async () => {
    const before = (await agentPostsIn(managersDm)).length;
    await tick(at(addDays(d, 2), "09:30"));
    await tick(at(addDays(d, 2), "13:00"));
    await drainNotify();
    for (const p of [eli, fay, gus, hal, cy]) expect(await escalationJobs((await q(p)).id)).toHaveLength(1);
    expect(await agentPostsIn(workers)).toHaveLength(1);
    expect(await agentPostsIn(managersDm)).toHaveLength(before);
  });

  it("no workers channel: audited hr.time_unposted and the managers still told; a mixed managers channel gets the pointer only", async () => {
    const ch = await admin.request("POST", "/api/v1/channels", { name: "hr-leads", visibility: "private" });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    const leads = (ch.body as Json).id as string;
    for (const m of [
      { kind: "agent", id: agentId },
      { kind: "user", id: ben.userId },
    ]) {
      const add = await admin.request("POST", `/api/v1/channels/${leads}/members`, m);
      expect(add.status, JSON.stringify(add.body)).toBe(200);
    }
    expect(
      (await admin.request("PATCH", "/api/v1/hr/settings", { managersConversationId: leads })).status,
    ).toBe(200);
    await su.query("update app.hr_settings set workers_conversation_id = null where organization_id = $1", [
      orgId,
    ]);
    try {
      const kimQ = await q(kim);
      const leeQ = await q(lee);
      expect(kimQ).toMatchObject({ day: addDays(d, 1), status: "open", escalated_at: null });
      await tick(at(addDays(d, 3), "09:30"), online(kim.userId));
      expect((await escalationJobs(kimQ.id)).map((j) => j.step)).toEqual(["managers_unclosed"]);
      expect((await escalationJobs(leeQ.id)).map((j) => j.step)).toEqual(["presence"]);
      await drainNotify();

      const unposted = await rows(
        "select metadata from app.audit_events where organization_id = $1 and action = 'hr.time_unposted' and metadata->>'questionId' = $2",
        [orgId, leeQ.id],
      );
      expect(unposted.map((a) => a.metadata)).toEqual([
        { step: "presence", questionId: leeQ.id, code: "no_workers_channel" },
      ]);
      const leadPosts = followUp((await agentPostsIn(leads)).map((m) => m.body));
      expect(leadPosts).toEqual([UNCLOSED_POINTER_TEXT, UNCLOSED_POINTER_TEXT]);
      expect(await agentPostsIn(workers)).toHaveLength(1);
    } finally {
      await su.query(
        "update app.hr_settings set workers_conversation_id = $2, managers_conversation_id = null where organization_id = $1",
        [orgId, workers],
      );
    }
  });
});

/** Another organization with HR set up by its own admin (preset A: groups, calendars and a workers channel). */
async function hrOrg(label: string): Promise<{ org: string; agentId: string }> {
  const { client, userId } = await addMember(stack, admin, `${label} Admin`);
  const org = await moveToNewOrganization(su, userId, "admin");
  await setupHr(client, "A");
  const [s] = await rows("select agent_id from app.hr_settings where organization_id = $1", [org]);
  return { org, agentId: s!.agent_id as string };
}

/** `n` members of `org` linked to active HR people in `tz`, written as the superuser (fictional names and emails). */
async function seededPeople(
  org: string,
  prefix: string,
  n: number,
  tz = BOGOTA,
): Promise<{ userId: string; personId: string }[]> {
  const out: { userId: string; personId: string }[] = [];
  for (let i = 0; i < n; i++) {
    const userId = randomUUID();
    const name = `${prefix} ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;
    const email = `${prefix.toLowerCase()}.${i}.${org.slice(0, 8)}@example.test`;
    await su.query("insert into auth.user (id, name, email, email_verified) values ($1, $2, $3, true)", [
      userId,
      name,
      email,
    ]);
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'member')", [
      org,
      userId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role, email) values ($1, $2, $3, 'standard', $4)",
      [org, userId, name, email],
    );
    const [p] = await rows(
      "insert into app.hr_people (organization_id, user_id, display_name, start_date, time_zone) values ($1, $2, $3, '2025-01-01', $4) returning id",
      [org, userId, name, tz],
    );
    out.push({ userId, personId: p!.id as string });
  }
  return out;
}

describe("two organizations in one run, 50 people, a removed agent (T-07.20-12-03, T-07.20-12-05)", () => {
  let b: { org: string; agentId: string };
  let c: { org: string; agentId: string };
  let crew: { userId: string; personId: string }[];
  let lone: { userId: string; personId: string };
  const dmOf = async (agent: string, userId: string) =>
    (
      await rows(
        `select c.id from app.conversations c
           join app.conversation_members u on u.conversation_id = c.id and u.member_kind = 'user' and u.member_id = $1
           join app.conversation_members a on a.conversation_id = c.id and a.member_kind = 'agent' and a.member_id = $2
          where c.kind = 'dm'`,
        [userId, agent],
      )
    )[0]?.id as string | undefined;

  beforeAll(async () => {
    b = await hrOrg("Bram");
    c = await hrOrg("Cato");
    crew = await seededPeople(b.org, "Crew", 50);
    lone = (await seededPeople(c.org, "Lone", 1))[0]!;
    for (const p of [...crew, lone]) await seed(p.personId, "clock_in", addDays(d, 2), "09:00");
    // Organization C's HR agent was removed after setup: its posts are refused, B's are not.
    await su.query("update app.agents set deleted_at = now() where id = $1", [c.agentId]);
  }, 300_000);

  it("one tick asks all 50 in B and the one in C; B's posts go out, C's refusal is audited and blocks nothing", async () => {
    const out = await tick(at(addDays(d, 3), "09:45"));
    expect(out.failed).toBe(0);
    for (const p of crew) expect(await questionsOf(p.personId)).toHaveLength(1);
    const [cq] = await questionsOf(lone.personId);
    expect(cq).toMatchObject({ status: "open", asked_by_agent_id: null });

    await drainNotify();
    for (const p of crew) {
      const dm = await dmOf(b.agentId, p.userId);
      expect(dm).toBeTruthy();
      const msgs = await messagesIn(dm!);
      expect(msgs.map((m) => m.card_kind ?? null)).toEqual([null, "hr"]);
      expect(msgs[0]!.body).toMatch(
        /^Good morning, Crew\. Your clock is still running since .+, 09:00\. When did you finish\?$/,
      );
      expect(await correctionsOf(p.personId, addDays(d, 2))).toHaveLength(1);
    }
    expect(
      (
        await rows(
          "select metadata from app.audit_events where organization_id = $1 and action = 'hr.time_unposted'",
          [c.org],
        )
      ).map((a) => a.metadata),
    ).toEqual([{ step: "unclosed_day", questionId: cq!.id, code: "no_agent" }]);
    expect(await dmOf(c.agentId, lone.userId)).toBeUndefined();
  });

  it("a second tick and a second drain add no question and no post", async () => {
    await tick(at(addDays(d, 3), "10:00"));
    await tick(at(addDays(d, 3), "10:15"));
    await drainNotify();
    for (const p of crew) {
      expect(await questionsOf(p.personId)).toHaveLength(1);
      expect(await messagesIn((await dmOf(b.agentId, p.userId))!)).toHaveLength(2);
    }
    expect(await questionsOf(lone.personId)).toHaveLength(1);
  });

  it("DST: a person in Madrid is checked once, at 09:00 local on the spring-forward morning", async () => {
    // Sunday 29 Mar 2026: 02:00 CET → 03:00 CEST, so 09:00 local is 07:00Z (it was 08:00Z the day before).
    const [mia] = await seededPeople(b.org, "Mia", 1, MADRID);
    await seed(mia!.personId, "clock_in", "2026-03-28", "09:00", MADRID);
    await tick(new Date("2026-03-29T06:45:00.000Z"));
    expect(await questionsOf(mia!.personId)).toEqual([]);
    await tick(new Date("2026-03-29T07:00:00.000Z"));
    await tick(new Date("2026-03-29T07:15:00.000Z"));
    await tick(new Date("2026-03-29T08:00:00.000Z"));
    const qs = await questionsOf(mia!.personId);
    expect(qs).toHaveLength(1);
    expect(qs[0]).toMatchObject({ day: "2026-03-28", status: "open" });
    expect(new Date(qs[0]!.created_at).toISOString()).toBe("2026-03-29T07:00:00.000Z");
    expect(await notifyJobs("unclosed_day", qs[0]!.id)).toHaveLength(1);
  });
});

/** PD-22: the one sentence the workers channel ever gets. */
const PRESENCE =
  /^Is @[a-z0-9._-]+ around\? I have no clock-in for .+ today\. If you see them, please let them know HR is looking for them\.$/;

describe("privacy of the follow-up (D-27, PD-22, PD-27, T-07.20-12-01)", () => {
  it("every message the HR agent posted in any workers channel matches the presence template", async () => {
    const posts = await rows(
      `select m.body, m.author_kind, c.message_id as card from app.hr_settings s
         join app.messages m on m.conversation_id = s.workers_conversation_id
         left join app.message_cards c on c.message_id = m.id
        where m.author_kind = 'agent'`,
    );
    expect(posts.length).toBeGreaterThan(0);
    for (const p of posts) {
      expect(p.body).toMatch(PRESENCE);
      expect(p.card).toBeNull();
    }
  });

  it("a member reading the workers channel sees no question text, no card, no time and no reason", async () => {
    const workers = (await workersOf(orgId))!;
    const res = await ben.client.request("GET", `/api/v1/conversations/${workers}/messages`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const messages = (res.body as Json).messages as Json[];
    const fromAgent = messages.filter((m) => m.author?.kind === "agent" || m.authorKind === "agent");
    expect(fromAgent.length).toBeGreaterThan(0);
    for (const m of messages) {
      expect(m.card ?? null).toBeNull();
      const body = m.body as string;
      expect(body).not.toMatch(
        /Good morning|clock is still running|clock-out|finished|reason|\d{1,2}:\d{2}/i,
      );
      if (fromAgent.includes(m)) expect(body).toMatch(PRESENCE);
    }
  });

  it("the unclosed_day card is only in Ana's DM and only Ana reads it", async () => {
    const [c] = await correctionsOf(ana.personId, d);
    const [req] = await requestsFor(c!.id);
    const [card] = await rows("select conversation_id from app.messages where id = $1", [
      req!.card_message_id,
    ]);
    const dm = (await agentDmOf(ana.userId))!;
    expect(card!.conversation_id).toBe(dm);
    const members = await rows(
      "select member_kind, member_id from app.conversation_members where conversation_id = $1 order by member_kind",
      [dm],
    );
    expect(members).toEqual([
      { member_kind: "agent", member_id: agentId },
      { member_kind: "user", member_id: ana.userId },
    ]);
    expect((await ben.client.request("GET", `/api/v1/conversations/${dm}/messages`)).status).toBe(404);
    const mine = await ana.client.request("GET", `/api/v1/conversations/${dm}/messages`);
    expect(mine.status).toBe(200);
    expect(((mine.body as Json).messages as Json[]).some((m) => m.id === req!.card_message_id)).toBe(true);
  });
});

describe("the presence question is re-decided when it posts; requested leave counts (07.20 LO-09)", () => {
  let nia: Person;
  let oto: Person;
  let workers: string;
  const q = async (p: Person) => (await questionsOf(p.personId))[0]!;

  beforeAll(async () => {
    workers = (await workersOf(orgId))!;
    nia = await timePerson("Nia Pell", latamId);
    oto = await timePerson("Oto Brand", latamId);
    for (const p of [nia, oto]) await seed(p.personId, "clock_in", addDays(d, 1), "09:00");
    await tick(at(addDays(d, 2), "10:00"));
    // Oto asked for the escalation day off; nobody decided it yet.
    await su.query(
      `insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via, requested_by_user_id)
       values ($1, $2, 'sick', $3, $3, 'requested', 'panel', $4)`,
      [orgId, oto.personId, addDays(d, 3), oto.userId],
    );
  });

  it("a pending time-off request covering the day means the team is never asked about them", async () => {
    expect((await q(oto)).day).toBe(addDays(d, 1));
    await tick(at(addDays(d, 3), "10:00"));
    expect((await escalationJobs((await q(oto)).id)).map((j) => j.step)).toEqual(["managers_unclosed"]);
  });

  it("someone who clocks in after the tick decided is not asked about in the workers channel", async () => {
    const niaQ = await q(nia);
    expect((await escalationJobs(niaQ.id)).map((j) => j.step)).toEqual(["presence"]);
    const before = (await agentPostsIn(workers)).length;
    await seed(nia.personId, "clock_in", addDays(d, 3), "10:05");
    await drainNotify();
    expect(await agentPostsIn(workers)).toHaveLength(before);
    const bodies = (await agentPostsIn((await agentDmOf(adminId))!)).map((m) => m.body);
    expect(bodies).toContain(managersUnclosedText("Nia Pell", addDays(d, 1), false));
    expect(bodies).not.toContain(managersUnclosedText("Nia Pell", addDays(d, 1), true));
  });
});

describe("a day closed and opened again is asked about again (07.20 LO-02)", () => {
  it("the answered question does not block a new one once a correction voids the clock-out", async () => {
    const pia = await timePerson("Pia Lorne", latamId);
    const day = addDays(d, 1);
    await seed(pia.personId, "clock_in", day, "09:00");
    await tick(at(addDays(d, 2), "10:30"));
    expect((await questionsOf(pia.personId)).map((x) => x.status)).toEqual(["open"]);
    const outId = await seed(pia.personId, "clock_out", day, "17:00");
    await tick(at(addDays(d, 3), "10:30"));
    expect((await questionsOf(pia.personId)).map((x) => x.status)).toEqual(["answered"]);

    const reopen = await admin.request("POST", "/api/v1/hr/time/corrections", {
      personId: pia.personId,
      date: day,
      voidIds: [outId],
      reason: "That clock-out was someone else's",
    });
    expect(reopen.status, JSON.stringify(reopen.body)).toBe(200);
    await tick(at(addDays(d, 4), "10:30"));
    const qs = await questionsOf(pia.personId);
    expect(qs.map((x) => [x.day, x.status])).toEqual([
      [day, "answered"],
      [day, "open"],
    ]);
    expect(await notifyJobs("unclosed_day", qs[1]!.id)).toHaveLength(1);
    // A later tick still asks only once while it is open.
    await tick(at(addDays(d, 4), "11:30"));
    expect(await questionsOf(pia.personId)).toHaveLength(2);
  });
});
