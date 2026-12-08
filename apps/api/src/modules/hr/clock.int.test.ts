import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { clockView, ownClockPerson } from "./clock";
import { localDateOf } from "./time-zone";

/**
 * 07.20-04 (HRT-01; D-01, D-20, D-22, D-34, PD-03 … PD-07; ADR-0055): the clock. One tap is one server-timed event,
 * serialized per person, idempotent by its client key, derived into a state on the server and announced on the person's
 * own `user:` stream (ids only). Real PostgreSQL; past events are seeded by the superuser at fixed instants, so nothing
 * depends on the machine's zone. Every name is fictional.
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
let ben: { client: TestClient; userId: string };

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const getClock = (as: TestClient) => as.request("GET", "/api/v1/hr/clock");
const tap = (as: TestClient, body: Json) => as.request("POST", "/api/v1/hr/clock", body);
let keySeq = 0;
const key = (label: string) => `${label}-${String(++keySeq).padStart(4, "0")}-test`;

/** A member linked to an active HR person in LatAm, in `tz`. */
async function clockPerson(
  name: string,
  tz: string | null = BOGOTA,
): Promise<{ client: TestClient; userId: string; personId: string }> {
  const { client, userId } = await addMember(stack, admin, name);
  const person = await addPerson(admin, {
    displayName: name,
    userId,
    startDate: "2025-01-01",
    groupIds: [latamId],
  });
  await su.query("update app.hr_people set time_zone = $2 where id = $1", [person.id, tz]);
  return { client, userId, personId: person.id as string };
}

const eventsOf = (personId: string) =>
  rows(
    "select kind, at, local_date::text as local_date, break_type, source, client_at, client_key, created_by from app.hr_time_events where person_id = $1 order by at, id",
    [personId],
  );

/** Seeds one past event as the superuser (no user: the guard's own-tap rules do not apply). */
async function seed(
  personId: string,
  kind: string,
  at: string,
  localDate: string,
  breakType: string | null = null,
) {
  await su.query(
    "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, break_type, source) values ($1, $2, $3, $4, $5, $6, 'sidebar')",
    [orgId, personId, kind, at, localDate, breakType],
  );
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
  ana = await clockPerson("Ana Quill");
  ben = await addMember(stack, admin, "Ben Hollow");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a tap is one server-timed event (D-20, D-34, PD-03)", () => {
  it("clock_in writes one row at the server's time on the person-local day and answers the derived view", async () => {
    const clientAt = new Date(Date.now() - 3_600_000).toISOString();
    const res = await tap(ana.client, { action: "clock_in", clientKey: "k-0001-abcd", clientAt });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const today = localDateOf(new Date(), BOGOTA);
    expect(res.body).toMatchObject({
      available: true,
      reason: null,
      status: "working",
      day: { date: today },
    });
    expect(Date.parse(res.body!.since as string)).toBeGreaterThan(Date.now() - 60_000);

    const events = await eventsOf(ana.personId);
    expect(events).toHaveLength(1);
    const [row] = events;
    expect(Math.abs(new Date(row!.at).getTime() - Date.now())).toBeLessThan(60_000);
    expect(new Date(row!.client_at).toISOString()).toBe(clientAt);
    expect(row).toMatchObject({
      kind: "clock_in",
      local_date: today,
      source: "sidebar",
      client_key: "k-0001-abcd",
      created_by: ana.userId,
    });
  });

  it("announces hr.clock_updated { personId } on the person's user: stream and audits ids and the kind only", async () => {
    const frames = await rows(
      "select payload from app.stream_events where stream_id = $1 and type = 'hr.clock_updated' order by seq",
      [`user:${ana.userId}`],
    );
    expect(frames.map((f) => f.payload)).toEqual([{ personId: ana.personId }]);
    const audits = await rows(
      "select metadata, resource_id from app.audit_events where organization_id = $1 and action = 'hr.clock_recorded'",
      [orgId],
    );
    expect(audits.map((a) => a.metadata)).toEqual([{ personId: ana.personId, kind: "clock_in" }]);
  });

  it("the same clientKey again answers the current state without a second row", async () => {
    const res = await tap(ana.client, { action: "clock_in", clientKey: "k-0001-abcd" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ available: true, status: "working" });
    expect(await eventsOf(ana.personId)).toHaveLength(1);
  });

  it("an unknown break type is 400, a tap the state does not allow is 409, Meal then Clock out ends the day", async () => {
    const nap = await tap(ana.client, { action: "break_start", breakType: "Nap", clientKey: key("nap") });
    expect(nap.status).toBe(400);
    expect(nap.body).toMatchObject({ error: { code: "unknown_break_type" } });
    const resume = await tap(ana.client, { action: "break_end", clientKey: key("resume") });
    expect(resume.status).toBe(409);
    expect(resume.body).toMatchObject({ error: { code: "clock_state_changed" } });

    const pause = await tap(ana.client, { action: "break_start", breakType: "Meal", clientKey: key("meal") });
    expect(pause.status, JSON.stringify(pause.body)).toBe(200);
    expect(pause.body).toMatchObject({ status: "on_break" });
    const out = await tap(ana.client, { action: "clock_out", clientKey: key("out") });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body).toMatchObject({ status: "off" });
    const day = (out.body as Json).day;
    expect(day.lastOut).not.toBeNull();
    expect(day.breakSeconds).toBeGreaterThanOrEqual(0);
    expect((await eventsOf(ana.personId)).map((e) => [e.kind, e.break_type])).toEqual([
      ["clock_in", null],
      ["break_start", "Meal"],
      ["clock_out", null],
    ]);
  });

  it("two different keys fired in parallel for clock_in: exactly one row, the other 409 (PD-05)", async () => {
    const [a, b] = await Promise.all([
      tap(ana.client, { action: "clock_in", clientKey: key("par-a") }),
      tap(ana.client, { action: "clock_in", clientKey: key("par-b") }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await eventsOf(ana.personId)).filter((e) => e.kind === "clock_in")).toHaveLength(2);
    const out = await tap(ana.client, { action: "clock_out", clientKey: key("par-out") });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
  });
});

describe("GET /hr/clock (D-01, PD-04, PD-26)", () => {
  it("a member without an HR record reads { available: false, reason: no_record }", async () => {
    const res = await getClock(ben.client);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ available: false, reason: "no_record" });
  });

  it("a person who left reads inactive", async () => {
    const gone = await clockPerson("Gus Ashby");
    await su.query("update app.hr_people set status = 'left' where id = $1", [gone.personId]);
    expect((await getClock(gone.client)).body).toEqual({ available: false, reason: "inactive" });
  });

  it("yesterday's session still open reads off with unclosed, and a new clock_in is allowed", async () => {
    const eli = await clockPerson("Eli Rook");
    const at = new Date(Date.now() - 30 * 3_600_000);
    const day = localDateOf(at, BOGOTA);
    await seed(eli.personId, "clock_in", at.toISOString(), day);
    const res = await getClock(eli.client);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ available: true, status: "off", unclosed: { date: day } });
    const tapIn = await tap(eli.client, { action: "clock_in", clientKey: key("eli-in") });
    expect(tapIn.status, JSON.stringify(tapIn.body)).toBe(200);
    expect(tapIn.body).toMatchObject({
      status: "working",
      unclosed: { date: day },
      day: { date: localDateOf(new Date(), BOGOTA) },
    });
  });

  it("a 22:00 clock_in read at 05:00 the next day stays working on its own day (PD-04)", async () => {
    const fay = await clockPerson("Fay Lintel");
    // 22:00 in Bogota on 2 March 2027 is 03:00Z on the 3rd; read at 05:00 local (10:00Z).
    await seed(fay.personId, "clock_in", "2027-03-03T03:00:00Z", "2027-03-02");
    const view = await stack.built.core.db.withTenant(
      { organizationId: orgId, userId: fay.userId },
      async (tx) => {
        const own = await ownClockPerson(tx, fay.userId, new Date("2027-03-03T10:00:00Z"));
        if (!own.ok) throw new Error(own.reason);
        return clockView(tx, own, new Date("2027-03-03T10:00:00Z"));
      },
    );
    expect(view).toMatchObject({
      available: true,
      status: "working",
      since: "2027-03-03T03:00:00.000Z",
      unclosed: null,
      day: { date: "2027-03-02", workedSeconds: 7 * 3600 },
    });
  });

  it("an organization with HR not set up reads not_set_up", async () => {
    const { client, userId } = await addMember(stack, admin, "Ivo Marsh");
    await moveToNewOrganization(su, userId, "admin");
    const res = await getClock(client);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ available: false, reason: "not_set_up" });
  });

  it("a member the hr module is turned off for gets 403", async () => {
    const hrFor = (enabled: boolean) =>
      admin.request("PUT", "/api/v1/module-access", {
        module: "hr",
        scopeUnitId: null,
        subject: { kind: "user", userId: ben.userId },
        enabled,
      });
    expect((await hrFor(false)).status).toBe(200);
    try {
      expect((await getClock(ben.client)).status).toBe(403);
      expect((await tap(ben.client, { action: "clock_in", clientKey: key("ben") })).status).toBe(403);
    } finally {
      expect((await hrFor(true)).status).toBe(200);
    }
  });
});

describe("tap flooding (PD-07)", () => {
  it("the 31st tap within a minute answers 429", async () => {
    const cleo = await clockPerson("Cleo Vance");
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      const action = i % 2 === 0 ? "clock_in" : "clock_out";
      statuses.push((await tap(cleo.client, { action, clientKey: key(`flood${i}`) })).status);
    }
    expect(statuses.slice(0, 30).every((s) => s !== 429)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});
