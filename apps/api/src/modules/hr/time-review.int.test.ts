import { addDays, isoWeekday, periodBounds } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import {
  addMember,
  addPerson,
  addRoute,
  addTerms,
  type HrStack,
  setupHr,
  startHrStack,
} from "../../testing-hr";
import { localTimeToInstant } from "./time-zone";

/**
 * 07.20 code review fixes on the month with time (HI-01; ADR-0055): a person's clock counts from the day they could
 * clock. Real PostgreSQL + pg-boss; past clock events are seeded by the superuser at fixed instants; the build's "now"
 * is a fixed instant (only `Date` is faked, only around the job). Every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const MADRID = "Europe/Madrid";
const MARCH = "2031-03";
/** Monday 24 March 2031, 09:00 in Madrid (UTC+1 before the 30 March switch): the cutoff is Sunday the 23rd. */
const MARCH_NOW = "2031-03-24T08:00:00.000Z";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let groupId: string;

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0] as Json;
const req = (as: TestClient, method: string, path: string, body?: Json) =>
  as.request(method, `/api/v1${path}`, body);
const monthOf = (period: string) =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [orgId, period]);

/** Runs `fn` with only `Date` faked to `iso` (the build job's "now"); timers and the network stay real. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/** Build now → the job (at `now`); returns the proposed month. */
async function build(period: string, now: string): Promise<Json> {
  const res = await req(admin, "POST", "/hr/months/build", { period });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  await at(now, () => stack.built.core.jobs.drain("hr.month_build"));
  const m = await monthOf(period);
  expect(m.status).toBe("proposed");
  return m;
}

/** One closed day 09:00 → 17:00 local (8 h, no break), seeded by the superuser. */
async function seedDay(personId: string, date: string): Promise<void> {
  for (const [kind, time] of [
    ["clock_in", "09:00"],
    ["clock_out", "17:00"],
  ] as const) {
    await su.query(
      "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, $3, $4, $5, 'sidebar')",
      [orgId, personId, kind, localTimeToInstant(date, time, MADRID), date],
    );
  }
}

/** The weekdays of `period` between two days of it, as dates. */
function weekdays(period: string, from: number, to: number): string[] {
  const { first } = periodBounds(period);
  const out: string[] = [];
  for (let d = first; d.startsWith(period); d = addDays(d, 1)) {
    const day = Number(d.slice(8, 10));
    if (day >= from && day <= to && isoWeekday(d) <= 5) out.push(d);
  }
  return out;
}

const personOf = (snapshot: Json, personId: string) =>
  (snapshot.people as Json[]).find((p) => p.personId === personId) as Json;
const linesOf = (output: Json, personId: string) =>
  (output.lines as Json[])
    .filter((l) => l.personId === personId)
    .map((l) => ({ kind: l.kind, amountMinor: l.amountMinor, breakdown: l.breakdown, source: l.source }));

/** A person on the deduct group with an account and daily terms of 70.00 EUR. */
async function deductPerson(name: string): Promise<string> {
  const member = await addMember(stack, admin, name);
  const person = await addPerson(admin, {
    displayName: name,
    userId: member.userId,
    startDate: "2026-01-01",
    groupIds: [groupId],
  });
  await addTerms(admin, person.id as string, {
    effectiveFrom: "2026-01-01",
    basis: "daily",
    amountMinor: 7_000,
    currency: "EUR",
  });
  return person.id as string;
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
  await setupHr(admin);
  await req(admin, "PATCH", "/hr/settings", { timeZone: MADRID, clockFrom: "2031-03-01" });
  const route = await addRoute(admin, { name: "Spain direct", payerUserId: adminId });
  const group = await req(admin, "POST", "/hr/groups", {
    name: "Spain",
    timePolicy: "deduct",
    currency: "EUR",
    defaultRouteId: route.id,
  });
  expect(group.status, JSON.stringify(group.body)).toBe(200);
  groupId = (group.body as Json).id;
}, 180_000);

afterAll(async () => {
  vi.useRealTimers();
  await su?.end();
  await stack?.stop();
});

describe("a person's clock counts from the day they could clock (review HI-01)", () => {
  it("records the link day once and keeps it on a re-link", async () => {
    const id = await deductPerson("Lia Moreno");
    const linked = await one("select user_id, clock_start::text as clock_start from app.hr_people where id = $1", [id]);
    expect(linked.clock_start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await su.query("update app.hr_people set clock_start = '2031-03-10' where id = $1", [id]);
    await req(admin, "PATCH", `/hr/people/${id}`, { userId: null });
    await req(admin, "PATCH", `/hr/people/${id}`, { userId: linked.user_id });
    const after = await one("select clock_start::text as clock_start from app.hr_people where id = $1", [id]);
    expect(after.clock_start).toBe("2031-03-10");
  });

  it("never deducts the days before the account was linked; days after it without entry still are", async () => {
    // Linked on the 17th (no tap before): the 3rd … 14th are not missed work; the 19th has no entry and is.
    const late = await deductPerson("Bo Varga");
    await su.query("update app.hr_people set clock_start = '2031-03-17' where id = $1", [late]);
    for (const date of weekdays(MARCH, 17, 21)) if (date !== "2031-03-19") await seedDay(late, date);
    // Linked on the 17th but already tapping (recorded by a manager) since the 11th: counts from the 11th.
    const early = await deductPerson("Cy Okafor");
    await su.query("update app.hr_people set clock_start = '2031-03-17' where id = $1", [early]);
    for (const date of weekdays(MARCH, 11, 21)) await seedDay(early, date);

    const march = await build(MARCH, MARCH_NOW);
    expect(personOf(march.snapshot, late).time.from).toBe("2031-03-17");
    expect(personOf(march.snapshot, early).time.from).toBe("2031-03-11");
    expect(linesOf(march.output, late)).toEqual([
      { kind: "base", amountMinor: 147_000, breakdown: "21 days × 70.00 EUR", source: "time" },
      {
        kind: "deduction",
        amountMinor: -7_000,
        breakdown: "1 day × 70.00 EUR not worked (19 Mar)",
        source: "time",
      },
    ]);
    expect(linesOf(march.output, early)).toEqual([
      { kind: "base", amountMinor: 147_000, breakdown: "21 days × 70.00 EUR", source: "time" },
    ]);
  });
});
