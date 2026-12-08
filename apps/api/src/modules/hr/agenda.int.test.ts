import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, addRoute, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { type ChaseRow, chaseText } from "./agenda-text";
import { tickHrTimeOrg } from "./time-tick";
import { localTimeToInstant } from "./time-zone";

/**
 * 07.21-10 (HRO-02, HRO-05; D-03, D-23, D-40, D-41, D-44, PD-09, PD-11, PD-16; ADR-0056): the month's agenda in the
 * quarter-hour time tick. On the chase day (the route's, else the organization's, clamped to the month's last day) at
 * the organization's chase time in its own zone, each responsible person gets ONE message in their 1:1 DM with the HR
 * agent listing only their own unmarked rows; nothing goes to a channel, a group or anyone else, and the same
 * (period, route, person) is chased once however many ticks run. The tick takes an explicit `now`; months, fundings and
 * payouts are seeded by the superuser as Confirm leaves them. Real PostgreSQL + pg-boss; every name and amount is
 * fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const MADRID = "Europe/Madrid";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let adaId: string;
let agentId: string;
let pauId: string;
let inesId: string;
let linaId: string;
let beaId: string;
let bea: TestClient;
let benId: string;
const ids: Record<string, string> = {};

const core = () => stack.built.core;
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const at = (date: string, time: string) => new Date(localTimeToInstant(date, time, MADRID));
const nobodyOnline = { onlineUserIds: async () => new Set<string>() };
const tick = (now: Date) => tickHrTimeOrg(core(), { online: nobodyOnline }, orgId, now);
const drainNotify = () => core().jobs.drain("hr.time_notify");

const runs = (kind: string) =>
  rows(
    `select kind, ref, period, user_id, person_id, route_id, payout_id, rule_id, effective_on::text as effective_on
       from app.hr_agenda_runs where organization_id = $1 and kind = $2 order by created_at, ref`,
    [orgId, kind],
  );
const agendaJobs = (step: string) =>
  rows("select data, state from pgboss.job where name = 'hr.time_notify' and data->>'step' = $1", [step]);
/** Every message the HR agent posted, newest last. */
const agentPosts = () =>
  rows(
    `select m.id, m.conversation_id, m.body from app.messages m
      where m.organization_id = $1 and m.author_kind = 'agent' and m.author_id = $2 order by m.created_at, m.seq`,
    [orgId, agentId],
  );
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

/** A confirmed month as Confirm leaves it (no snapshot needed by the agenda). */
async function confirmedMonth(period: string): Promise<string> {
  const [m] = await rows(
    `insert into app.hr_months (organization_id, period, status, confirmation_seq, confirmed_at)
     values ($1, $2, 'confirmed', 1, now()) returning id`,
    [orgId, period],
  );
  return m!.id as string;
}

async function funding(
  monthId: string,
  routeId: string,
  p: { totalMinor: number | null; status: string; sent?: boolean },
): Promise<string> {
  const [f] = await rows(
    `insert into app.hr_fundings (organization_id, month_id, route_id, confirmation_seq, payer_user_id,
       intermediary_user_id, currency, total_minor, status, sent_at, sent_by)
     values ($1, $2, $3, 1, $4, $5, 'EUR', $6, $7, $8, $9) returning id`,
    [
      orgId,
      monthId,
      routeId,
      pauId,
      inesId,
      p.totalMinor,
      p.status,
      p.sent ? new Date().toISOString() : null,
      p.sent ? pauId : null,
    ],
  );
  return f!.id as string;
}

async function payout(
  monthId: string,
  routeId: string,
  personId: string,
  p: { label: string; operator: string; amountMinor: number; currency: string; status?: string },
): Promise<string> {
  const paid = p.status === "paid";
  const [row] = await rows(
    `insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label,
       operator_user_id, amount_minor, currency, status, paid_at, paid_by)
     values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, $11) returning id`,
    [
      orgId,
      monthId,
      routeId,
      personId,
      p.label,
      p.operator,
      p.amountMinor,
      p.currency,
      p.status ?? "pending",
      paid ? new Date().toISOString() : null,
      paid ? p.operator : null,
    ],
  );
  return row!.id as string;
}

const closeMonth = (monthId: string) =>
  su.query("update app.hr_months set status = 'closed', closed_at = now() where id = $1", [monthId]);

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({
    client: admin,
    organizationId: orgId,
    userId: adaId,
  } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  ({ userId: pauId } = await addMember(stack, admin, "Pau Vidal"));
  ({ userId: inesId } = await addMember(stack, admin, "Ines Mar"));
  ({ userId: linaId } = await addMember(stack, admin, "Lina Sol"));
  ({ client: bea, userId: beaId } = await addMember(stack, admin, "Bea Lund"));
  ({ userId: benId } = await addMember(stack, admin, "Ben Ito"));
  agentId = (await setupHr(admin)).agentId as string;
  const manager = await admin.request("PUT", `/api/v1/hr/managers/${beaId}`, {});
  expect(manager.status, JSON.stringify(manager.body)).toBeLessThan(300);
  await su.query(
    "update app.hr_settings set time_zone = $2, chase_day = 29, chase_time = '09:00' where organization_id = $1",
    [orgId, MADRID],
  );

  ids.provider = (
    await addRoute(admin, {
      name: "Provider",
      kind: "via_intermediary",
      payCurrency: "USD",
      fundingCurrency: "EUR",
      fxSource: "manual",
      commissionPercent: "0.5",
      payerUserId: pauId,
      intermediaryUserId: inesId,
      payByDay: 28,
    })
  ).id as string;
  ids.direct = (await addRoute(admin, { name: "Spain direct", payerUserId: adaId, payByDay: 28 }))
    .id as string;
  const person = async (key: string, displayName: string, userId?: string) => {
    ids[key] = (
      await addPerson(admin, { displayName, startDate: "2027-01-01", ...(userId ? { userId } : {}) })
    ).id as string;
  };
  await person("lina", "Lina Sol", linaId);
  await person("kai", "Kai Dorn");
  await person("sara", "Sara Llull");
  await person("saul", "Saul Ibarra");
  await person("tom", "Tom Reyes");
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("the chase: one DM per responsible person listing only their unmarked rows (D-03, D-41, PD-11)", () => {
  let monthId: string;
  let before: Set<string>;

  beforeAll(async () => {
    monthId = await confirmedMonth("2032-01");
    // The provider: Pau has not sent the funding yet, so Ines has nothing to mark yet.
    await funding(monthId, ids.provider!, { totalMinor: 760_293, status: "pending" });
    await payout(monthId, ids.provider!, ids.lina!, {
      label: "Lina Sol",
      operator: inesId,
      amountMinor: 124_000,
      currency: "USD",
    });
    await payout(monthId, ids.provider!, ids.kai!, {
      label: "Kai Dorn",
      operator: inesId,
      amountMinor: 95_000,
      currency: "USD",
    });
    // Spain direct: Ada pays two people still pending and one already paid.
    await payout(monthId, ids.direct!, ids.saul!, {
      label: "Saul Ibarra",
      operator: adaId,
      amountMinor: 90_000,
      currency: "EUR",
    });
    await payout(monthId, ids.direct!, ids.sara!, {
      label: "Sara Llull",
      operator: adaId,
      amountMinor: 154_000,
      currency: "EUR",
    });
    await payout(monthId, ids.direct!, ids.tom!, {
      label: "Tom Reyes",
      operator: adaId,
      amountMinor: 80_000,
      currency: "EUR",
      status: "paid",
    });
    await drainNotify();
    before = new Set((await agentPosts()).map((m) => m.id as string));
  });

  afterAll(async () => {
    await closeMonth(monthId);
  });

  it("before the chase time nothing is chased", async () => {
    await tick(at("2032-01-29", "08:50"));
    expect(await runs("chase")).toEqual([]);
    expect(await agendaJobs("chase")).toEqual([]);
  });

  it("at the chase time one run per (period, route, responsible person): Pau for the funding, Ada for her payouts", async () => {
    await tick(at("2032-01-29", "09:05"));
    const chased = await runs("chase");
    expect(chased.map((r) => [r.period, r.route_id, r.user_id])).toEqual(
      expect.arrayContaining([
        ["2032-01", ids.provider, pauId],
        ["2032-01", ids.direct, adaId],
      ]),
    );
    expect(chased).toHaveLength(2);
    for (const r of chased) expect(r.ref).toMatch(/^chase:2032-01:/);
    expect((await agendaJobs("chase")).map((j) => j.data.step)).toEqual(["chase", "chase"]);
  });

  it("after the posts: Pau's DM lists the funding only, Ada's her two pending payouts only; Ines, the managers and every channel get nothing", async () => {
    await drainNotify();
    const posts = (await agentPosts()).filter((m) => !before.has(m.id));
    const pauDm = await agentDmOf(pauId);
    const adaDm = await agentDmOf(adaId);
    expect(pauDm).not.toBeNull();
    expect(adaDm).not.toBeNull();
    const pauRows: ChaseRow[] = [
      {
        kind: "funding_send",
        counterpart: "Ines Mar",
        amountMinor: 760_293,
        currency: "EUR",
        route: "Provider",
      },
    ];
    const adaRows: ChaseRow[] = [
      { kind: "payout", payee: "Sara Llull", amountMinor: 154_000, currency: "EUR", route: "Spain direct" },
      { kind: "payout", payee: "Saul Ibarra", amountMinor: 90_000, currency: "EUR", route: "Spain direct" },
    ];
    expect(posts.filter((m) => m.conversation_id === pauDm).map((m) => m.body)).toEqual([
      chaseText({ name: "Pau Vidal", period: "2032-01", rows: pauRows }),
    ]);
    expect(posts.filter((m) => m.conversation_id === adaDm).map((m) => m.body)).toEqual([
      chaseText({ name: "Ada Fernhill", period: "2032-01", rows: adaRows }),
    ]);
    // Nothing anywhere else: not Ines, not the managers' group, not a channel.
    expect(posts.filter((m) => m.conversation_id !== pauDm && m.conversation_id !== adaDm)).toEqual([]);
    expect(await agentDmOf(inesId)).toBeNull();
    for (const m of posts) expect(m.body).not.toMatch(/Lina Sol|Kai Dorn|Tom Reyes/);
  });

  it("a later tick the same day chases nobody again", async () => {
    const jobs = (await agendaJobs("chase")).length;
    const posts = (await agentPosts()).length;
    await tick(at("2032-01-29", "09:20"));
    expect(await runs("chase")).toHaveLength(2);
    expect(await agendaJobs("chase")).toHaveLength(jobs);
    await drainNotify();
    expect(await agentPosts()).toHaveLength(posts);
  });
});
