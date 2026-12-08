import { addDays } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { correctionLines, requestedByText } from "./time-text";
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
