import { addDays, needsManagerApproval } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { TAINTED_WARNING } from "./change-kind";
import { hrNeedsManager, openCorrectionRequest } from "./corrections";
import { CORRECTION_WAITING_TEXT, correctionLines, requestedByText, timeCorrectedText } from "./time-text";
import { localDateOf, localTimeToInstant } from "./time-zone";

/**
 * 07.20-06 (HRT-02; D-04, D-21, D-42, PD-08 … PD-10, PD-20, PD-24; ADR-0055): every change to a clock day is an
 * append-only correction with its before, its change, the reason, who asked and how. The person's own panel correction
 * applies at once on a monitor day; the original events stay and a void marker names a replaced one. Real PostgreSQL;
 * past events are seeded by the superuser at fixed local times. Every name is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const BOGOTA = "America/Bogota";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let latamId: string;
let ana: { client: TestClient; userId: string; personId: string };
let ben: { client: TestClient; userId: string; personId: string };
let today: string;
let yesterday: string;
let twoDaysAgo: string;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const correct = (as: TestClient, body: Json) => as.request("POST", "/api/v1/hr/time/corrections", body);
const dayOf = (as: TestClient, date: string, personId?: string) =>
  as.request("GET", `/api/v1/hr/time/day?date=${date}${personId ? `&personId=${personId}` : ""}`);

/** A member linked to an active HR person in `groupId`, in `tz`. */
async function timePerson(name: string, groupId: string, tz: string = BOGOTA) {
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

/** Seeds one past tap at a local wall time as the superuser; returns its id. */
async function seed(
  personId: string,
  kind: string,
  date: string,
  time: string,
  tz = BOGOTA,
): Promise<string> {
  const [row] = await rows(
    "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, $3, $4, $5, 'sidebar') returning id",
    [orgId, personId, kind, localTimeToInstant(date, time, tz), date],
  );
  return row!.id as string;
}

const eventsOf = (personId: string, date: string) =>
  rows(
    "select id, kind, at, source, voids, correction_id from app.hr_time_events where person_id = $1 and local_date = $2 order by at, id",
    [personId, date],
  );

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
  ana = await timePerson("Ana Ruiz", latamId);
  ben = await timePerson("Ben Hollow", latamId);
  today = localDateOf(new Date(), BOGOTA);
  yesterday = addDays(today, -1);
  twoDaysAgo = addDays(today, -2);
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a person fixes a missing clock-out from the panel (D-04, D-21, PD-08, PD-09)", () => {
  let inId: string;
  let correctionId: string;

  it("applies at once on a monitor day: one correction row, one correction event, the clock_in unchanged", async () => {
    inId = await seed(ana.personId, "clock_in", yesterday, "09:02");
    const [before] = await eventsOf(ana.personId, yesterday);
    const res = await correct(ana.client, {
      date: yesterday,
      add: [{ kind: "clock_out", time: "18:00" }],
      voidIds: [],
      reason: "Forgot to clock out",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    correctionId = body.id;
    expect(body).toMatchObject({
      personId: ana.personId,
      date: yesterday,
      status: "applied",
      step: null,
      via: "panel",
      tainted: false,
      reason: "Forgot to clock out",
      requestedBy: { userId: ana.userId, agentId: null, label: "Ana Ruiz" },
      decidedBy: { userId: ana.userId, label: "Ana Ruiz" },
      before: { state: "open", firstIn: "09:02", lastOut: null },
      after: { state: "closed", firstIn: "09:02", lastOut: "18:00", workedMinutes: 538 },
    });

    const events = await eventsOf(ana.personId, yesterday);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual(before);
    expect(events[1]).toMatchObject({ kind: "clock_out", source: "correction", correction_id: correctionId });
    expect(new Date(events[1]!.at).toISOString()).toBe(localTimeToInstant(yesterday, "18:00", BOGOTA));

    const [stored] = await rows("select * from app.hr_time_corrections where id = $1", [correctionId]);
    expect(stored).toMatchObject({
      person_id: ana.personId,
      reason: "Forgot to clock out",
      requested_by_user_id: ana.userId,
      decided_by_user_id: ana.userId,
      via: "panel",
      status: "applied",
      step: null,
    });
    expect(stored!.decided_at).not.toBeNull();
  });

  it("GET /hr/time/day shows the punches, the closed day and one History row (D-21)", async () => {
    const res = await dayOf(ana.client, yesterday);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const view = res.body as Json;
    expect(view).toMatchObject({
      personId: ana.personId,
      displayName: "Ana Ruiz",
      date: yesterday,
      timeZone: BOGOTA,
      canCorrect: true,
      needsManager: false,
      summary: { state: "closed", firstIn: "09:02", lastOut: "18:00", workedMinutes: 538 },
    });
    expect(view.punches.map((p: Json) => [p.id === inId, p.kind, p.source, p.voided])).toEqual([
      [true, "clock_in", "sidebar", false],
      [false, "clock_out", "correction", false],
    ]);
    expect(view.corrections).toHaveLength(1);
    const history = (view.corrections as Json[])[0] as Json;
    expect(history.reason).toBe("Forgot to clock out");
    expect(correctionLines(history as never)).toEqual(["Out: none → 18:00"]);
    expect(requestedByText(history.requestedBy.label, history.via)).toBe("Ana Ruiz, from the panel");
  });

  it("queues hr.time_changed for that day, tells Ana's devices and audits ids only (PD-20, PD-24)", async () => {
    const jobs = await rows(
      "select data from pgboss.job where name = 'hr.time_changed' and data->>'personId' = $1",
      [ana.personId],
    );
    expect(jobs.map((j) => j.data)).toEqual([
      { organizationId: orgId, personId: ana.personId, from: yesterday, to: yesterday },
    ]);
    const frames = await rows(
      "select payload from app.stream_events where stream_id = $1 and type = 'hr.clock_updated' order by seq",
      [`user:${ana.userId}`],
    );
    expect(frames.map((f) => f.payload)).toEqual([{ personId: ana.personId }]);
    const audits = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.time_corrected'",
      [orgId],
    );
    expect(audits.map((a) => a.metadata)).toEqual([{ correctionId, personId: ana.personId, via: "panel" }]);
  });

  it("replacing a wrong clock_in keeps the old row, appends a void marker and the punch list strikes it", async () => {
    const wrongIn = await seed(ana.personId, "clock_in", twoDaysAgo, "09:20");
    await seed(ana.personId, "clock_out", twoDaysAgo, "17:00");
    const res = await correct(ana.client, {
      date: twoDaysAgo,
      add: [{ kind: "clock_in", time: "08:55" }],
      voidIds: [wrongIn],
      reason: "Started earlier",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: "applied", after: { firstIn: "08:55", lastOut: "17:00" } });
    expect(correctionLines(res.body as never)).toEqual(["In: 09:20 → 08:55"]);

    const events = await eventsOf(ana.personId, twoDaysAgo);
    expect(events.find((e) => e.id === wrongIn)).toMatchObject({ kind: "clock_in", source: "sidebar" });
    expect(events.filter((e) => e.kind === "void")).toEqual([
      expect.objectContaining({ voids: wrongIn, source: "correction", correction_id: (res.body as Json).id }),
    ]);

    const view = (await dayOf(ana.client, twoDaysAgo)).body as Json;
    expect(view.punches.find((p: Json) => p.id === wrongIn)).toMatchObject({ voided: true });
    expect(view.punches.some((p: Json) => p.kind === "void")).toBe(false);
    expect(view.summary).toMatchObject({ state: "closed", firstIn: "08:55", workedMinutes: 485 });
  });
});

describe("refusals (PD-10, D-35)", () => {
  it("a future time is 400 future_time", async () => {
    const res = await correct(ana.client, {
      date: today,
      add: [{ kind: "clock_out", time: "23:59", nextDay: true }],
      reason: "Leaving late",
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "future_time" } });
  });

  it("a second clock_in that leaves the day out of order is 400 correction_invalid", async () => {
    const res = await correct(ana.client, {
      date: yesterday,
      add: [{ kind: "clock_in", time: "10:00" }],
      reason: "Second start",
    });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "correction_invalid" } });
  });

  it("voiding an event of another day is 400 not_on_day", async () => {
    const [yIn] = await eventsOf(ana.personId, yesterday);
    const res = await correct(ana.client, { date: twoDaysAgo, voidIds: [yIn!.id], reason: "Wrong day" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "not_on_day" } });
  });

  it("naming another person's day without hr.manage is 403 manager_only, and their day reads 404", async () => {
    const res = await correct(ana.client, {
      personId: ben.personId,
      date: yesterday,
      add: [{ kind: "clock_in", time: "09:00" }],
      reason: "Helping Ben",
    });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "manager_only" } });
    expect((await dayOf(ana.client, yesterday, ben.personId)).status).toBe(404);
  });

  it("a session that would overlap the next day's own session is 400 correction_overlap; a night shift before it is fine (07.20 ME-03)", async () => {
    const day = addDays(today, -10);
    const eve = addDays(day, -1);
    await seed(ben.personId, "clock_in", day, "09:00");
    await seed(ben.personId, "clock_out", day, "17:00");
    const overlap = await correct(ben.client, {
      date: eve,
      add: [
        { kind: "clock_in", time: "20:00" },
        { kind: "clock_out", time: "10:00", nextDay: true },
      ],
      reason: "Night shift",
    });
    expect(overlap.status, JSON.stringify(overlap.body)).toBe(400);
    expect(overlap.body).toMatchObject({ error: { code: "correction_overlap" } });
    expect(await eventsOf(ben.personId, eve)).toEqual([]);
    // The same overlap seen from the other side: the next day may not start inside the eve's night shift.
    const night = await correct(ben.client, {
      date: eve,
      add: [
        { kind: "clock_in", time: "20:00" },
        { kind: "clock_out", time: "08:30", nextDay: true },
      ],
      reason: "Night shift",
    });
    expect(night.status, JSON.stringify(night.body)).toBe(200);
    const [dayIn] = await eventsOf(ben.personId, day);
    const early = await correct(ben.client, {
      date: day,
      add: [{ kind: "clock_in", time: "08:00" }],
      voidIds: [dayIn!.id],
      reason: "Started earlier",
    });
    expect(early.status, JSON.stringify(early.body)).toBe(400);
    expect(early.body).toMatchObject({ error: { code: "correction_overlap" } });
  });

  it("a day's summary names each break start's type, and a correction's before keeps it (07.20 LO-04)", async () => {
    const day = addDays(today, -12);
    await seed(ben.personId, "clock_in", day, "09:00");
    const [meal] = await rows(
      "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, break_type) values ($1, $2, 'break_start', $3, $4, 'sidebar', 'Meal') returning id",
      [orgId, ben.personId, localTimeToInstant(day, "13:00", BOGOTA), day],
    );
    await seed(ben.personId, "break_end", day, "14:00");
    const view = (await dayOf(ben.client, day)).body as Json;
    expect(view.summary.events.find((e: Json) => e.id === meal!.id)).toMatchObject({
      kind: "break_start",
      breakType: "Meal",
    });
    const res = await correct(ben.client, {
      date: day,
      add: [{ kind: "clock_out", time: "18:00" }],
      reason: "Forgot to clock out",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as Json).before.events.find((e: Json) => e.id === meal!.id)).toMatchObject({
      breakType: "Meal",
    });
  });

  it("someone who has left corrects no day of their own, nor a day past their end date (07.20 LO-08)", async () => {
    const gil = await timePerson("Gil Avery", latamId);
    const day = addDays(today, -13);
    await seed(gil.personId, "clock_in", day, "09:00");
    await su.query("update app.hr_people set end_date = $2 where id = $1", [gil.personId, addDays(day, -1)]);
    const fix = { date: day, add: [{ kind: "clock_out", time: "17:00" }], reason: "Forgot to clock out" };
    const past = await correct(gil.client, fix);
    expect(past.status, JSON.stringify(past.body)).toBe(409);
    expect(past.body).toMatchObject({ error: { code: "inactive" } });
    await su.query("update app.hr_people set end_date = null, status = 'left' where id = $1", [gil.personId]);
    const left = await correct(gil.client, fix);
    expect(left.status, JSON.stringify(left.body)).toBe(409);
    expect(left.body).toMatchObject({ error: { code: "inactive" } });
    expect(await rows("select id from app.hr_time_corrections where person_id = $1", [gil.personId])).toEqual(
      [],
    );
    // Their day still reads, and a manager still corrects it.
    expect((await dayOf(gil.client, day)).status).toBe(200);
    const byManager = await correct(admin, { ...fix, personId: gil.personId });
    expect(byManager.status, JSON.stringify(byManager.body)).toBe(200);
  });

  it("a day recorded in Bogotá is corrected and shown in Bogotá after the person moves to Madrid (07.20 ME-07)", async () => {
    const gus = await timePerson("Gus Mora", latamId);
    const day = addDays(today, -14);
    await rows(
      "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, time_zone) values ($1, $2, 'clock_in', $3, $4, 'sidebar', $5)",
      [orgId, gus.personId, localTimeToInstant(day, "09:00", BOGOTA), day, BOGOTA],
    );
    const moved = await admin.request("PATCH", `/api/v1/hr/people/${gus.personId}`, { timeZone: MADRID });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    const res = await correct(gus.client, {
      date: day,
      add: [{ kind: "clock_out", time: "18:00" }],
      reason: "Forgot to clock out",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      before: { firstIn: "09:00" },
      after: { firstIn: "09:00", lastOut: "18:00", workedMinutes: 540 },
    });
    const out = (await eventsOf(gus.personId, day)).find((e) => e.kind === "clock_out");
    expect(new Date(out!.at).toISOString()).toBe(localTimeToInstant(day, "18:00", BOGOTA));
    const [stored] = await rows("select time_zone from app.hr_time_events where id = $1", [out!.id]);
    expect(stored!.time_zone).toBe(BOGOTA);

    const view = (await dayOf(gus.client, day)).body as Json;
    expect(view).toMatchObject({
      timeZone: BOGOTA,
      summary: { firstIn: "09:00", lastOut: "18:00", workedMinutes: 540 },
    });

    // A new tap records the zone it was taken in.
    const tap = await gus.client.request("POST", "/api/v1/hr/clock", {
      action: "clock_in",
      clientKey: "me07-tap-0001",
    });
    expect(tap.status, JSON.stringify(tap.body)).toBe(200);
    const [tapped] = await rows(
      "select time_zone from app.hr_time_events where person_id = $1 and client_key = 'me07-tap-0001'",
      [gus.personId],
    );
    expect(tapped!.time_zone).toBe(MADRID);
  });

  it("a day longer than 48 h (across a DST fall-back) is 400 correction_too_long, never a month that fails to build (07.20 LO-01)", async () => {
    const ivy = await timePerson("Ivy Lund", latamId);
    const moved = await admin.request("PATCH", `/api/v1/hr/people/${ivy.personId}`, { timeZone: MADRID });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    // Madrid falls back on Sunday 25 October 2026: 00:00 on the 24th to 23:59 on the 25th is 48 h 59 min.
    const res = await correct(ivy.client, {
      date: "2026-10-24",
      add: [
        { kind: "clock_in", time: "00:00" },
        { kind: "clock_out", time: "23:59", nextDay: true },
      ],
      reason: "Long shift",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "correction_too_long" } });
    expect(await eventsOf(ivy.personId, "2026-10-24")).toEqual([]);
  });

  it("an empty reason is 400 and nothing is written", async () => {
    const before = await rows("select count(*)::int as n from app.hr_time_corrections");
    const res = await correct(ana.client, {
      date: yesterday,
      add: [{ kind: "clock_out", time: "19:00" }],
      reason: "",
    });
    expect(res.status).toBe(400);
    expect(await rows("select count(*)::int as n from app.hr_time_corrections")).toEqual(before);
  });
});

// ---------------------------------------------------------------- Task 2: managers (D-21, D-42, PD-09, PD-21, PD-27)

const MADRID = "Europe/Madrid";

const notifyJobs = (correctionId: string) =>
  rows("select data from pgboss.job where name = 'hr.time_notify' and data->>'correctionId' = $1", [
    correctionId,
  ]);
const requestsFor = (correctionId: string) =>
  rows(
    "select id, status, result_code, card_message_id, requested_for_user_id, card_warnings from app.approval_requests where kind = 'hr.time_correct' and resource_id = $1 order by created_at, id",
    [correctionId],
  );
const drainNotify = () => stack.built.core.jobs.drain("hr.time_notify");
const resend = (data: Json) =>
  stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
    stack.built.core.jobs.sendInTx(tx, "hr.time_notify", data as never),
  );
async function decide(as: TestClient, approvalId: string, outcome: "approved" | "denied") {
  const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return as.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
    outcome,
    actionHash: a!.action_hash,
  });
}
const cardOf = async (messageId: string) =>
  (
    await rows(
      `select m.id, m.conversation_id, m.author_kind, m.author_id, m.body, c.kind as card_kind, c.title, c.fields, c.actions
         from app.messages m left join app.message_cards c on c.message_id = m.id where m.id = $1`,
      [messageId],
    )
  )[0]!;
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
const messagesIn = (conversationId: string) =>
  rows("select id, author_kind, author_id, body from app.messages where conversation_id = $1 order by seq", [
    conversationId,
  ]);

let adminId: string;
let agentId: string;
let spainId: string;
let dani: { client: TestClient; userId: string; personId: string };
let hana: { client: TestClient; userId: string; personId: string };

describe("a pay-relevant self-correction waits for a manager (D-42, PD-09)", () => {
  let first: string;
  let approvalId: string;
  let day3: string;

  beforeAll(async () => {
    const [owner] = await rows(
      "select user_id from app.org_members where organization_id = $1 and role = 'admin' limit 1",
      [orgId],
    );
    adminId = owner!.user_id;
    const settings = (await admin.request("GET", "/api/v1/hr/settings")).body as Json;
    agentId = settings.agentId;
    const groups = (await admin.request("GET", "/api/v1/hr/groups")).body as unknown as Json[];
    spainId = groups.find((g) => g.name === "Spain")!.id;
    dani = await timePerson("Dani Vega", spainId, MADRID);
    hana = await timePerson("Hana Lowe", latamId);
    const terms = await admin.request("POST", `/api/v1/hr/people/${hana.personId}/terms`, {
      effectiveFrom: "2025-01-01",
      basis: "hourly",
      amountMinor: 1500,
      currency: "EUR",
    });
    expect(terms.status, JSON.stringify(terms.body)).toBe(200);
    day3 = addDays(today, -3);
  });

  it("Dani (deduct) confirms by submitting: pending at the manager's step, audited, one correction_review queued", async () => {
    await seed(dani.personId, "clock_in", day3, "09:00", MADRID);
    const res = await correct(dani.client, {
      date: day3,
      add: [{ kind: "clock_out", time: "17:00" }],
      reason: "Forgot to clock out",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    first = (res.body as Json).id;
    expect(res.body).toMatchObject({ status: "pending", step: "manager", decidedBy: null, via: "panel" });
    const [row] = await rows("select person_confirmed_at from app.hr_time_corrections where id = $1", [
      first,
    ]);
    expect(row!.person_confirmed_at).not.toBeNull();
    expect((await eventsOf(dani.personId, day3)).filter((e) => e.source === "correction")).toEqual([]);
    const audits = await rows(
      "select metadata from app.audit_events where action = 'hr.correction_confirmed' and resource_id = $1",
      [first],
    );
    expect(audits.map((a) => a.metadata)).toEqual([
      { correctionId: first, personId: dani.personId, via: "panel" },
    ]);
    expect((await notifyJobs(first)).map((j) => j.data)).toEqual([
      {
        organizationId: orgId,
        step: "correction_review",
        questionId: null,
        correctionId: first,
        absenceId: null,
      },
    ]);
  });

  it("draining it opens one hr.time_correct request with its card where the managers read; a rerun opens nothing", async () => {
    expect(await drainNotify()).toBeGreaterThanOrEqual(1);
    const reqs = await requestsFor(first);
    expect(reqs).toHaveLength(1);
    approvalId = reqs[0]!.id;
    expect(reqs[0]).toMatchObject({ status: "pending", requested_for_user_id: null });
    const [c] = await rows("select approval_request_id from app.hr_time_corrections where id = $1", [first]);
    expect(c!.approval_request_id).toBe(approvalId);

    const card = await cardOf(reqs[0]!.card_message_id);
    expect(card.conversation_id).toBe(await agentDmOf(adminId));
    expect(card).toMatchObject({ author_kind: "agent", author_id: agentId, card_kind: "hr" });
    expect(card.fields).toEqual([
      { label: "Person", value: "Dani Vega" },
      { label: "Day", value: expect.stringMatching(/^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}$/) },
      { label: "Change", value: "Out: none → 17:00" },
      { label: "Reason", value: "Forgot to clock out" },
      { label: "Requested by", value: "Dani Vega, from the panel" },
    ]);

    await resend({
      organizationId: orgId,
      step: "correction_review",
      questionId: null,
      correctionId: first,
      absenceId: null,
    });
    await drainNotify();
    expect(await requestsFor(first)).toHaveLength(1);
  });

  it("the person cannot decide the manager's step; a manager approves once and it applies", async () => {
    expect((await decide(dani.client, approvalId, "approved")).status).toBe(404);
    const res = await decide(admin, approvalId, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [a] = await rows("select status from app.approval_requests where id = $1", [approvalId]);
    expect(a!.status).toBe("applied");
    const [c] = await rows(
      "select status, step, decided_by_user_id from app.hr_time_corrections where id = $1",
      [first],
    );
    expect(c).toMatchObject({ status: "applied", step: null, decided_by_user_id: adminId });
    expect((await eventsOf(dani.personId, day3)).map((e) => [e.kind, e.source])).toEqual([
      ["clock_in", "sidebar"],
      ["clock_out", "correction"],
    ]);
    expect((await decide(admin, approvalId, "approved")).status).toBe(409);
  });

  it("a manager rejects instead: rejected, no event", async () => {
    const day = addDays(today, -4);
    await seed(dani.personId, "clock_in", day, "08:00", MADRID);
    const res = await correct(dani.client, {
      date: day,
      add: [{ kind: "clock_out", time: "16:00" }],
      reason: "Left at four",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const id = (res.body as Json).id;
    await drainNotify();
    const [req] = await requestsFor(id);
    expect((await decide(admin, req!.id, "denied")).status).toBe(200);
    const [c] = await rows(
      "select status, step, decided_by_user_id from app.hr_time_corrections where id = $1",
      [id],
    );
    expect(c).toMatchObject({ status: "rejected", step: null, decided_by_user_id: adminId });
    expect(await rows("select id from app.hr_time_events where correction_id = $1", [id])).toEqual([]);
  });

  it("Dani cancels a pending correction: cancelled, the pending request closes as gone; nobody else may cancel it", async () => {
    const day = addDays(today, -5);
    await seed(dani.personId, "clock_in", day, "08:30", MADRID);
    const res = await correct(dani.client, {
      date: day,
      add: [{ kind: "clock_out", time: "16:30" }],
      reason: "Left early",
    });
    const id = (res.body as Json).id;
    await drainNotify();
    expect((await admin.request("POST", `/api/v1/hr/time/corrections/${id}/cancel`)).status).toBe(404);
    expect((await ana.client.request("POST", `/api/v1/hr/time/corrections/${id}/cancel`)).status).toBe(404);
    const cancel = await dani.client.request("POST", `/api/v1/hr/time/corrections/${id}/cancel`);
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(cancel.body).toMatchObject({ id, status: "cancelled", step: null });
    const [req] = await requestsFor(id);
    expect(req).toMatchObject({ status: "failed", result_code: "correction_closed" });
    expect((await dani.client.request("POST", `/api/v1/hr/time/corrections/${id}/cancel`)).status).toBe(409);
  });

  it("hourly terms on a monitor group need the manager too", async () => {
    const day = addDays(today, -3);
    await seed(hana.personId, "clock_in", day, "09:00");
    const res = await correct(hana.client, {
      date: day,
      add: [{ kind: "clock_out", time: "13:00" }],
      reason: "Half day",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: "pending", step: "manager" });
  });

  it("for the four policy × basis combinations the database's decision equals needsManagerApproval (PD-09)", async () => {
    const combos = [
      { timePolicy: "monitor", basis: "monthly", group: latamId },
      { timePolicy: "monitor", basis: "hourly", group: latamId },
      { timePolicy: "deduct", basis: "monthly", group: spainId },
      { timePolicy: "deduct", basis: "hourly", group: spainId },
    ] as const;
    for (const [i, c] of combos.entries()) {
      const p = await addPerson(admin, {
        displayName: `Combo Person ${i}`,
        startDate: "2025-01-01",
        groupIds: [c.group],
      });
      const t = await admin.request("POST", `/api/v1/hr/people/${p.id}/terms`, {
        effectiveFrom: "2025-01-01",
        basis: c.basis,
        amountMinor: 100_000,
        currency: "EUR",
      });
      expect(t.status, JSON.stringify(t.body)).toBe(200);
      const needs = await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
        hrNeedsManager(tx, p.id as string, yesterday),
      );
      expect(needs, `${c.timePolicy} × ${c.basis}`).toBe(
        needsManagerApproval({ timePolicy: c.timePolicy, basis: c.basis }),
      );
    }
  });
});

describe("a manager corrects anyone's day at once and the person is told (D-21, PD-09)", () => {
  let id: string;
  let day: string;

  it("applies at once, via the panel, requested and decided by the manager; time_corrected queued", async () => {
    day = addDays(today, -3);
    await seed(ana.personId, "clock_in", day, "09:00");
    const res = await correct(admin, {
      personId: ana.personId,
      date: day,
      add: [{ kind: "clock_out", time: "17:30" }],
      reason: "Confirmed with Ana",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    id = (res.body as Json).id;
    expect(res.body).toMatchObject({
      personId: ana.personId,
      status: "applied",
      via: "panel",
      requestedBy: { userId: adminId, label: "Ada Fernhill" },
      decidedBy: { userId: adminId, label: "Ada Fernhill" },
    });
    expect((await notifyJobs(id)).map((j) => j.data)).toEqual([
      { organizationId: orgId, step: "time_corrected", questionId: null, correctionId: id, absenceId: null },
    ]);
    const read = await dayOf(admin, day, ana.personId);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ summary: { state: "closed", lastOut: "17:30" } });
  });

  it("draining posts the fixed sentence in Ana's DM with the HR agent, once", async () => {
    await drainNotify();
    await resend({
      organizationId: orgId,
      step: "time_corrected",
      questionId: null,
      correctionId: id,
      absenceId: null,
    });
    await drainNotify();
    const dm = await agentDmOf(ana.userId);
    expect(dm).not.toBeNull();
    const posts = (await messagesIn(dm!)).filter((m) => m.body === timeCorrectedText(day));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ author_kind: "agent", author_id: agentId });
  });
});

describe("a manager never corrects their own day on the manager path (security review, D-42)", () => {
  it("the manager's own id in another case is their own day (person step), never applied as a manager", async () => {
    const own = await addPerson(admin, {
      displayName: "Ada Fernhill",
      userId: adminId,
      startDate: "2025-01-01",
      groupIds: [latamId],
    });
    const day = addDays(today, -4);
    await seed(own.id as string, "clock_in", day, "09:00");
    const res = await correct(admin, {
      personId: (own.id as string).toUpperCase(),
      date: day,
      add: [{ kind: "clock_out", time: "17:00" }],
      reason: "My own day",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // The own path: requested by the manager as the person, never decided by them on the manager step.
    expect(
      await rows("select step from app.hr_time_corrections where person_id = $1", [own.id]),
    ).not.toContainEqual({
      step: "manager",
    });
  });
});

describe("the agent's and the daily check's entry point: openCorrectionRequest (D-21, D-26, CR-04)", () => {
  it("posts a card in the person's DM with before → after, the reason, who asked and the taint warning; Confirm applies", async () => {
    const day = addDays(today, -4);
    await seed(ana.personId, "clock_in", day, "09:10");
    const opened = await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      openCorrectionRequest(stack.built.core, stack.built.approvals, tx, {
        personId: ana.personId,
        date: day,
        change: { add: [{ kind: "clock_out", time: "18:10", nextDay: false }], voidIds: [] },
        reason: "Said they left at ten past six",
        via: "agent",
        step: "person",
        requestedByAgentId: agentId,
        requestedByUserId: ana.userId,
        tainted: true,
        card: {},
      }),
    );
    expect(opened.cardMessageId).not.toBeNull();
    const card = await cardOf(opened.cardMessageId!);
    expect(card.conversation_id).toBe(await agentDmOf(ana.userId));
    expect(card.fields).toEqual([
      { label: "Person", value: "Ana Ruiz" },
      { label: "Day", value: expect.any(String) },
      { label: "Change", value: "Out: none → 18:10" },
      { label: "Reason", value: "Said they left at ten past six" },
      { label: "Requested by", value: "Ana Ruiz, via the HR agent" },
    ]);
    const [req] = await requestsFor(opened.correctionId);
    expect(req).toMatchObject({ requested_for_user_id: ana.userId, card_warnings: [TAINTED_WARNING] });
    expect((await decide(admin, req!.id, "approved")).status).toBe(404);
    // Her time page can only cancel it, so her inbox never sends her there to confirm.
    const review = await ana.client.request("GET", `/api/v1/approvals/${req!.id}`);
    expect(review.status, JSON.stringify(review.body)).toBe(200);
    expect((review.body as Json).headline).not.toHaveProperty("open");
    const res = await decide(ana.client, req!.id, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [c] = await rows("select status, decided_by_user_id from app.hr_time_corrections where id = $1", [
      opened.correctionId,
    ]);
    expect(c).toMatchObject({ status: "applied", decided_by_user_id: ana.userId });
  });

  it("on a deduct day the person's Confirm moves it to a manager and queues correction_review", async () => {
    const day = addDays(today, -6);
    await seed(dani.personId, "clock_in", day, "09:00", MADRID);
    const opened = await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      openCorrectionRequest(stack.built.core, stack.built.approvals, tx, {
        personId: dani.personId,
        date: day,
        change: { add: [{ kind: "clock_out", time: "17:00", nextDay: false }], voidIds: [] },
        reason: "No clock-out",
        via: "job",
        step: "person",
        requestedByAgentId: agentId,
        requestedByUserId: null,
        tainted: false,
        card: {},
      }),
    );
    const [req] = await requestsFor(opened.correctionId);
    expect((await cardOf(req!.card_message_id)).fields).toContainEqual({
      label: "Requested by",
      value: "The daily check",
    });
    const res = await decide(dani.client, req!.id, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [c] = await rows(
      "select status, step, person_confirmed_at from app.hr_time_corrections where id = $1",
      [opened.correctionId],
    );
    expect(c).toMatchObject({ status: "pending", step: "manager" });
    expect(c!.person_confirmed_at).not.toBeNull();
    expect((await notifyJobs(opened.correctionId)).map((j) => j.data.step)).toEqual(["correction_review"]);
    await drainNotify();
    expect(await requestsFor(opened.correctionId)).toHaveLength(2);
  });

  it("the person cannot withdraw a manager's pending correction of their day; their own confirmed one they can (07.20 ME-01)", async () => {
    const day = addDays(today, -8);
    await seed(ana.personId, "clock_in", day, "09:00");
    const opened = await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      openCorrectionRequest(stack.built.core, stack.built.approvals, tx, {
        personId: ana.personId,
        date: day,
        change: { add: [{ kind: "clock_out", time: "13:00", nextDay: false }], voidIds: [] },
        reason: "Left at one, per the rota",
        via: "agent",
        step: "manager",
        requestedByAgentId: agentId,
        requestedByUserId: adminId,
        tainted: false,
        card: {},
      }),
    );
    const mine = (await ana.client.request("GET", "/api/v1/hr/time/mine")).body as Json;
    expect((mine.pending as Json[]).map((c) => c.id)).toContain(opened.correctionId);
    const res = await ana.client.request("POST", `/api/v1/hr/time/corrections/${opened.correctionId}/cancel`);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "not_your_request" } });
    const [c] = await rows("select status, step from app.hr_time_corrections where id = $1", [
      opened.correctionId,
    ]);
    expect(c).toMatchObject({ status: "pending", step: "manager" });
    const [req] = await requestsFor(opened.correctionId);
    expect(req).toMatchObject({ status: "pending" });

    // The daily check's proposal (no requesting user) the person confirmed stays theirs to withdraw.
    const day2 = addDays(today, -9);
    await seed(dani.personId, "clock_in", day2, "09:00", MADRID);
    const job = await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      openCorrectionRequest(stack.built.core, stack.built.approvals, tx, {
        personId: dani.personId,
        date: day2,
        change: { add: [{ kind: "clock_out", time: "17:00", nextDay: false }], voidIds: [] },
        reason: "No clock-out",
        via: "job",
        step: "person",
        requestedByAgentId: agentId,
        requestedByUserId: null,
        tainted: false,
        card: {},
      }),
    );
    const [jobReq] = await requestsFor(job.correctionId);
    expect((await decide(dani.client, jobReq!.id, "approved")).status).toBe(200);
    const withdraw = await dani.client.request(
      "POST",
      `/api/v1/hr/time/corrections/${job.correctionId}/cancel`,
    );
    expect(withdraw.status, JSON.stringify(withdraw.body)).toBe(200);
    expect(withdraw.body).toMatchObject({ status: "cancelled" });
  });
});

describe("a managers' conversation someone else reads gets a pointer only (PD-27)", () => {
  it("opens the request without a card and posts the fixed sentence", async () => {
    const ch = await admin.request("POST", "/api/v1/channels", { name: "hr-leads", visibility: "private" });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    const channelId = (ch.body as Json).id as string;
    for (const m of [
      { kind: "agent", id: agentId },
      { kind: "user", id: ben.userId },
    ]) {
      const add = await admin.request("POST", `/api/v1/channels/${channelId}/members`, m);
      expect(add.status, JSON.stringify(add.body)).toBe(200);
    }
    const set = await admin.request("PATCH", "/api/v1/hr/settings", { managersConversationId: channelId });
    expect(set.status, JSON.stringify(set.body)).toBe(200);

    const day = addDays(today, -7);
    await seed(dani.personId, "clock_in", day, "09:00", MADRID);
    const res = await correct(dani.client, {
      date: day,
      add: [{ kind: "clock_out", time: "15:00" }],
      reason: "Doctor",
    });
    const id = (res.body as Json).id;
    await drainNotify();
    const [req] = await requestsFor(id);
    expect(req).toMatchObject({ status: "pending", card_message_id: null });
    const posts = await messagesIn(channelId);
    expect(posts.map((m) => [m.author_kind, m.body])).toEqual([["agent", CORRECTION_WAITING_TEXT]]);
  });
});
