import { addDays, isoWeekday } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { proposedClockOut } from "./time-notify";
import { dayLabel, UNCLOSED_REASON, unclosedDayText } from "./time-text";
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
    expect(adminId).toBeTruthy();
  });
});
