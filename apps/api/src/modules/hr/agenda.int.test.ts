import { HrChange } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { createPermissionService } from "../organization";
import { type ChaseRow, chaseText, RAISE_WAITING_TEXT, receiptReminderText } from "./agenda-text";
import { decidesOwnPay } from "./change-kind";
import { createScheduledProposal } from "./proposals";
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
    `select id, kind, ref, period, user_id, person_id, route_id, payout_id, rule_id, effective_on::text as effective_on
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

/** A confirmed month as Confirm leaves it (no snapshot needed by the agenda); `closed` once everyone is paid. */
async function confirmedMonth(period: string, status: "confirmed" | "closed" = "confirmed"): Promise<string> {
  const [m] = await rows(
    `insert into app.hr_months (organization_id, period, status, confirmation_seq, confirmed_at, closed_at)
     values ($1, $2, $3, 1, now(), case when $3 = 'closed' then now() end) returning id`,
    [orgId, period, status],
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
  p: {
    label: string;
    operator: string;
    amountMinor: number;
    currency: string;
    status?: string;
    receipt?: "received" | "problem";
  },
): Promise<string> {
  const paid = p.status === "paid";
  const [row] = await rows(
    `insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label,
       operator_user_id, amount_minor, currency, status, paid_at, paid_by, receipt_status, received_at)
     values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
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
      p.receipt ?? null,
      p.receipt ? new Date().toISOString() : null,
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

// Task 2 runs in 2027, before Task 1's 2032 month (the chase reads months up to the current period only).
const chaseRunsOf = async (period: string) =>
  (await runs("chase")).filter((r) => r.period === period).map((r) => [r.route_id, r.user_id]);
const sara = (operator: string) => ({ label: "Sara Llull", operator, amountMinor: 154_000, currency: "EUR" });
const audits = (action: string) =>
  rows(
    "select resource_id, metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
    [orgId, action],
  );

describe("short months: a chase day of 31 fires on the month's last day (Pitfall 2, D-40)", () => {
  beforeAll(async () => {
    await su.query("update app.hr_settings set chase_day = 31 where organization_id = $1", [orgId]);
  });
  afterAll(async () => {
    await su.query("update app.hr_settings set chase_day = 29 where organization_id = $1", [orgId]);
  });

  it("28 Feb 2027 chases February; 1 March chases nothing for February again", async () => {
    const feb = await confirmedMonth("2027-02");
    await payout(feb, ids.direct!, ids.sara!, sara(adaId));
    await tick(at("2027-02-28", "08:59"));
    expect(await chaseRunsOf("2027-02")).toEqual([]);
    await tick(at("2027-02-28", "09:05"));
    expect(await chaseRunsOf("2027-02")).toEqual([[ids.direct, adaId]]);
    await tick(at("2027-03-01", "09:05"));
    expect(await chaseRunsOf("2027-02")).toEqual([[ids.direct, adaId]]);
    expect(await chaseRunsOf("2027-03")).toEqual([]);
    await drainNotify();
    await closeMonth(feb);
  });

  it("30 Apr 2027 chases April (a 30-day month)", async () => {
    const apr = await confirmedMonth("2027-04");
    await payout(apr, ids.direct!, ids.sara!, sara(adaId));
    await tick(at("2027-04-29", "09:05"));
    expect(await chaseRunsOf("2027-04")).toEqual([]);
    await tick(at("2027-04-30", "09:05"));
    expect(await chaseRunsOf("2027-04")).toEqual([[ids.direct, adaId]]);
    await drainNotify();
    await closeMonth(apr);
  });
});

describe("a route's own chase day overrides the organization's (D-41, HRO-02)", () => {
  it("Nordics (25th) is chased on the 25th, Spain direct (org's 29th) on the 29th: one message per route-chase day", async () => {
    ids.nordics = (await addRoute(admin, { name: "Nordics", payerUserId: adaId, payByDay: 28, chaseDay: 25 }))
      .id as string;
    const may = await confirmedMonth("2027-05");
    await payout(may, ids.nordics!, ids.saul!, {
      label: "Saul Ibarra",
      operator: adaId,
      amountMinor: 90_000,
      currency: "EUR",
    });
    await payout(may, ids.direct!, ids.sara!, sara(adaId));
    const adaDm = await agentDmOf(adaId);
    const count = async () => (await agentPosts()).filter((m) => m.conversation_id === adaDm).length;
    const before = await count();

    await tick(at("2027-05-25", "09:05"));
    expect(await chaseRunsOf("2027-05")).toEqual([[ids.nordics, adaId]]);
    await drainNotify();
    const first = (await agentPosts()).filter((m) => m.conversation_id === adaDm).slice(before);
    expect(first.map((m) => m.body)).toEqual([
      chaseText({
        name: "Ada Fernhill",
        period: "2027-05",
        rows: [
          { kind: "payout", payee: "Saul Ibarra", amountMinor: 90_000, currency: "EUR", route: "Nordics" },
        ],
      }),
    ]);

    await tick(at("2027-05-29", "09:05"));
    expect(await chaseRunsOf("2027-05")).toEqual(
      expect.arrayContaining([
        [ids.nordics, adaId],
        [ids.direct, adaId],
      ]),
    );
    expect(await chaseRunsOf("2027-05")).toHaveLength(2);
    await drainNotify();
    const second = (await agentPosts()).filter((m) => m.conversation_id === adaDm).slice(before + 1);
    expect(second.map((m) => m.body)).toEqual([
      chaseText({
        name: "Ada Fernhill",
        period: "2027-05",
        rows: [
          {
            kind: "payout",
            payee: "Sara Llull",
            amountMinor: 154_000,
            currency: "EUR",
            route: "Spain direct",
          },
        ],
      }),
    ]);
    expect(await count()).toBe(before + 2);
    await closeMonth(may);
  });
});

describe("an archived route is never chased (review IN-04)", () => {
  it("Nordics archived: its chase day passes with no chase run; unarchived, it is chased again", async () => {
    const oct = await confirmedMonth("2027-10");
    await payout(oct, ids.nordics!, ids.saul!, {
      label: "Saul Ibarra",
      operator: adaId,
      amountMinor: 90_000,
      currency: "EUR",
    });
    await su.query("update app.hr_pay_routes set archived_at = now() where id = $1", [ids.nordics]);
    try {
      await tick(at("2027-10-25", "09:05"));
      expect(await chaseRunsOf("2027-10")).toEqual([]);
    } finally {
      await su.query("update app.hr_pay_routes set archived_at = null where id = $1", [ids.nordics]);
    }
    await tick(at("2027-10-25", "09:10"));
    expect(await chaseRunsOf("2027-10")).toEqual([[ids.nordics, adaId]]);
    await drainNotify();
    await closeMonth(oct);
  });
});

describe("receipt reminders: each recipient with an account and an unanswered paid payout, in their own DM (D-44)", () => {
  let lina: string;

  beforeAll(async () => {
    ids.pauPerson = (
      await addPerson(admin, { displayName: "Pau Vidal", startDate: "2027-01-01", userId: pauId })
    ).id as string;
    const jun = await confirmedMonth("2027-06", "closed");
    await funding(jun, ids.provider!, { totalMinor: 230_000, status: "received", sent: true });
    const paid = { operator: inesId, currency: "USD", status: "paid" };
    lina = await payout(jun, ids.provider!, ids.lina!, { ...paid, label: "Lina Sol", amountMinor: 124_000 });
    // Kai has no account; Pau answered one payout "received" and the other "There is a problem".
    await payout(jun, ids.provider!, ids.kai!, { ...paid, label: "Kai Dorn", amountMinor: 95_000 });
    await payout(jun, ids.provider!, ids.pauPerson!, {
      ...paid,
      label: "Pau Vidal",
      amountMinor: 50_000,
      receipt: "received",
    });
    await payout(jun, ids.direct!, ids.pauPerson!, {
      label: "Pau Vidal",
      operator: adaId,
      amountMinor: 20_000,
      currency: "EUR",
      status: "paid",
      receipt: "problem",
    });
  });

  it("on the chase Lina is asked once; Kai (no account) and Pau (received, problem) are not; nobody else is told", async () => {
    const before = new Set((await agentPosts()).map((m) => m.id as string));
    await tick(at("2027-06-29", "09:05"));
    const reminded = await runs("receipt_reminder");
    expect(reminded.map((r) => [r.payout_id, r.user_id, r.person_id, r.period])).toEqual([
      [lina, linaId, ids.lina, "2027-06"],
    ]);
    expect(reminded[0]!.ref).toBe(`receipt_reminder:${lina}`);
    await drainNotify();
    const posts = (await agentPosts()).filter((m) => !before.has(m.id));
    const linaDm = await agentDmOf(linaId);
    expect(posts.map((m) => [m.conversation_id, m.body])).toEqual([
      [linaDm, receiptReminderText({ amountMinor: 124_000, currency: "USD", period: "2027-06" })],
    ]);

    await tick(at("2027-06-29", "09:20"));
    await tick(at("2027-06-30", "09:05"));
    await tick(at("2027-07-29", "09:05"));
    expect(await runs("receipt_reminder")).toHaveLength(1);
    await drainNotify();
    expect((await agentPosts()).filter((m) => !before.has(m.id))).toHaveLength(1);
  });
});

describe("no HR agent: nothing is posted and it is said once per period (PD-11)", () => {
  let agent: string;

  beforeAll(async () => {
    const [s] = await rows("select agent_id from app.hr_settings where organization_id = $1", [orgId]);
    agent = s!.agent_id as string;
    await su.query("update app.hr_settings set agent_id = null where organization_id = $1", [orgId]);
  });
  afterAll(async () => {
    await su.query("update app.hr_settings set agent_id = $2 where organization_id = $1", [orgId, agent]);
  });

  it("ticks on the chase day create no chase and audit hr.agenda_unposted { no_agent } once", async () => {
    const aug = await confirmedMonth("2027-08");
    await payout(aug, ids.direct!, ids.sara!, sara(adaId));
    const posts = (await agentPosts()).length;
    await tick(at("2027-08-29", "09:05"));
    await tick(at("2027-08-29", "09:20"));
    await tick(at("2027-08-30", "09:05"));
    expect(await chaseRunsOf("2027-08")).toEqual([]);
    expect((await runs("no_agent")).map((r) => [r.ref, r.period])).toEqual([["no_agent:2027-08", "2027-08"]]);
    const unposted = (await audits("hr.agenda_unposted")).filter((a) => a.metadata.code === "no_agent");
    expect(unposted.map((a) => a.metadata)).toEqual([{ step: "chase", period: "2027-08", code: "no_agent" }]);
    await drainNotify();
    expect(await agentPosts()).toHaveLength(posts);
    await closeMonth(aug);
  });
});

describe("a refused post is audited and the job succeeds (PD-11)", () => {
  it("with the Bots module off for Pau his chase is audited hr.agenda_unposted and nothing is posted", async () => {
    const sep = await confirmedMonth("2027-09");
    await funding(sep, ids.provider!, { totalMinor: 100_000, status: "pending" });
    const off = await admin.request("PUT", "/api/v1/module-access", {
      module: "bots",
      scopeUnitId: null,
      subject: { kind: "user", userId: pauId },
      enabled: false,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    try {
      const posts = (await agentPosts()).length;
      await tick(at("2027-09-29", "09:05"));
      const [run] = (await runs("chase")).filter((r) => r.period === "2027-09");
      expect(run).toMatchObject({ route_id: ids.provider, user_id: pauId });
      await drainNotify();
      const [job] = (await agendaJobs("chase")).filter((j) => j.data.runId === run!.id);
      expect(job?.state).toBe("completed");
      expect(await agentPosts()).toHaveLength(posts);
      const unposted = (await audits("hr.agenda_unposted")).filter((a) => a.metadata.runId === run!.id);
      expect(unposted).toHaveLength(1);
      expect(unposted[0]!.metadata).toMatchObject({ step: "chase", runId: run!.id });
      expect(unposted[0]!.metadata.code).toBe("bot_not_readable");
    } finally {
      const on = await admin.request("PUT", "/api/v1/module-access", {
        module: "bots",
        scopeUnitId: null,
        subject: { kind: "user", userId: pauId },
        enabled: true,
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
      await closeMonth(sep);
    }
  });
});

// Task 3 runs in February and March 2032, after Task 1's January month is closed.
const raiseRule = async (
  personId: string,
  onDate: string,
  requiresApproval: boolean,
  amountMinor: number,
  by: TestClient = admin,
) => {
  const res = await by.request("POST", "/api/v1/hr/raise-rules", {
    personId,
    kind: "on_date",
    onDate,
    amountMinor,
    currency: personId === ids.lina ? "USD" : "EUR",
    levelName: "Expert",
    requiresApproval,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body as Json).id as string;
};
const raiseProposals = () =>
  rows(
    `select p.id, p.person_id, p.payload, p.status, p.requested_for_user_id, p.requested_by_agent_id, p.event_id,
            p.approval_request_id, a.status as request_status, a.card_message_id, a.action_hash, m.conversation_id
       from app.hr_proposals p join app.approval_requests a on a.id = p.approval_request_id
       left join app.messages m on m.id = a.card_message_id
      where p.organization_id = $1 and p.kind = 'raise_step.approve' order by p.created_at, p.id`,
    [orgId],
  );
const cardFields = async (messageId: string) =>
  (await rows("select fields from app.message_cards where message_id = $1", [messageId]))[0]!
    .fields as Json[];
const decideAs = (as: TestClient, approvalId: string, actionHash: string, outcome: "approved" | "denied") =>
  as.request("POST", `/api/v1/approvals/${approvalId}/decision`, { outcome, actionHash });
const decideOnCard = (
  as: TestClient,
  messageId: string,
  actionHash: string,
  outcome: "approved" | "denied",
) => as.request("POST", `/api/v1/cards/${messageId}/decision`, { outcome, actionHash });
const groupOfManagers = async () =>
  (
    await rows(
      `select c.id from app.conversations c
         join app.conversation_members a on a.conversation_id = c.id and a.member_kind = 'agent' and a.member_id = $1
         join app.conversation_members u1 on u1.conversation_id = c.id and u1.member_kind = 'user' and u1.member_id = $2
         join app.conversation_members u2 on u2.conversation_id = c.id and u2.member_kind = 'user' and u2.member_id = $3
        where c.kind <> 'dm'`,
      [agentId, adaId, beaId],
    )
  )[0]?.id as string | undefined;

describe("due raise steps become proposals before the calc day, once each (HRO-05, PD-11)", () => {
  let linaRule: string;

  beforeAll(async () => {
    await addTerms(admin, ids.lina!, {
      effectiveFrom: "2031-01-01",
      amountMinor: 124_000,
      currency: "USD",
      routeId: ids.provider,
    });
    for (const key of ["sara", "saul", "tom"]) {
      await addTerms(admin, ids[key]!, {
        effectiveFrom: "2031-01-01",
        amountMinor: 100_000,
        routeId: ids.direct,
      });
    }
    linaRule = await raiseRule(ids.lina!, "2032-02-10", true, 140_000);
    // Not gated: applied by the engine, never proposed.
    await raiseRule(ids.sara!, "2032-02-05", false, 110_000);
  });

  it("calc day 24 − 3 lead days: nothing on the 20th; ONE proposal on the 21st with its card where only managers read", async () => {
    await tick(at("2032-02-20", "09:05"));
    expect(await runs("raise_due")).toEqual([]);
    await tick(at("2032-02-21", "09:05"));
    const due = await runs("raise_due");
    expect(due.map((r) => [r.ref, r.person_id, r.rule_id, r.effective_on, r.period])).toEqual([
      [`raise:${ids.lina}:${linaRule}:2032-02-10`, ids.lina, linaRule, "2032-02-10", "2032-02"],
    ]);
    await drainNotify();
    const [p, ...more] = await raiseProposals();
    expect(more).toEqual([]);
    expect(p).toMatchObject({
      person_id: ids.lina,
      status: "pending",
      requested_for_user_id: null,
      requested_by_agent_id: agentId,
      event_id: null,
      request_status: "pending",
    });
    expect(p!.payload).toEqual({
      kind: "raise_step.approve",
      personId: ids.lina,
      ruleId: linaRule,
      effectiveOn: "2032-02-10",
    });
    const group = await groupOfManagers();
    expect(group).toBeDefined();
    expect(p!.conversation_id).toBe(group);
    expect(await cardFields(p!.card_message_id)).toContainEqual({ label: "Amount", value: "1,400.00 USD" });
    const [audit] = (await audits("hr.raise_proposed")).map((a) => a.metadata);
    expect(audit).toEqual({
      proposalId: p!.id,
      personId: ids.lina,
      ruleId: linaRule,
      approvalId: p!.approval_request_id,
    });
  });

  it("ticks on the 22nd and 23rd add nothing", async () => {
    await tick(at("2032-02-22", "09:05"));
    await tick(at("2032-02-23", "09:05"));
    await drainNotify();
    expect(await runs("raise_due")).toHaveLength(1);
    expect(await raiseProposals()).toHaveLength(1);
  });

  it("a mixed managers' conversation gets the pointer only; the proposal still waits in the panel", async () => {
    const saulRule = await raiseRule(ids.saul!, "2032-02-12", true, 120_000);
    const ch = await admin.request("POST", "/api/v1/channels", { name: "hr-leads", visibility: "private" });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    const leads = (ch.body as Json).id as string;
    for (const m of [
      { kind: "agent", id: agentId },
      { kind: "user", id: benId },
    ]) {
      const add = await admin.request("POST", `/api/v1/channels/${leads}/members`, m);
      expect(add.status, JSON.stringify(add.body)).toBe(200);
    }
    expect(
      (await admin.request("PATCH", "/api/v1/hr/settings", { managersConversationId: leads })).status,
    ).toBe(200);
    try {
      await tick(at("2032-02-23", "10:00"));
      await drainNotify();
      const saul = (await raiseProposals()).filter((p) => p.person_id === ids.saul);
      expect(saul).toHaveLength(1);
      expect(saul[0]).toMatchObject({ status: "pending", request_status: "pending", card_message_id: null });
      expect((saul[0]!.payload as Json).ruleId).toBe(saulRule);
      const inLeads = (await agentPosts()).filter((m) => m.conversation_id === leads).map((m) => m.body);
      expect(inLeads).toEqual([RAISE_WAITING_TEXT]);
      expect(RAISE_WAITING_TEXT).toBe("A raise step is waiting for a decision. Open HR › Month.");
    } finally {
      await admin.request("PATCH", "/api/v1/hr/settings", { managersConversationId: null });
    }
  });

  it("a denied step is never asked again; once the month is confirmed no new step is proposed for it", async () => {
    const [p] = (await raiseProposals()).filter((x) => x.person_id === ids.lina);
    const denied = await decideAs(admin, p!.approval_request_id, p!.action_hash, "denied");
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect((await raiseProposals()).find((x) => x.id === p!.id)).toMatchObject({ status: "denied" });

    await raiseRule(ids.tom!, "2032-02-15", true, 105_000);
    const feb = await confirmedMonth("2032-02");
    await tick(at("2032-02-23", "11:00"));
    await drainNotify();
    expect((await runs("raise_due")).map((r) => r.person_id).sort()).toEqual([ids.lina, ids.saul].sort());
    expect((await raiseProposals()).filter((x) => x.person_id === ids.lina)).toHaveLength(1);
    expect((await raiseProposals()).filter((x) => x.person_id === ids.tom)).toEqual([]);
    await closeMonth(feb);
  });
});

describe("nobody decides a pay change about their own person (PD-16)", () => {
  let adaPerson: string;

  beforeAll(async () => {
    adaPerson = (
      await addPerson(admin, { displayName: "Ada Fernhill", startDate: "2031-01-01", userId: adaId })
    ).id as string;
    // Code review CR-02: Ada's own pay is set by another HR manager, on every path.
    await addTerms(bea, adaPerson, {
      effectiveFrom: "2031-01-01",
      amountMinor: 300_000,
      routeId: ids.direct,
    });
  });

  it("Ada's own scheduled raise: Ada is refused (403), Bea confirms it with the engine's amount", async () => {
    const rule = await raiseRule(adaPerson, "2032-03-05", true, 330_000, bea);
    await tick(at("2032-03-21", "09:05"));
    await drainNotify();
    const [p] = (await raiseProposals()).filter((x) => x.person_id === adaPerson);
    expect(p).toMatchObject({ status: "pending" });
    expect(p!.card_message_id).not.toBeNull();
    const own = await decideOnCard(admin, p!.card_message_id, p!.action_hash, "approved");
    expect(own.status, JSON.stringify(own.body)).toBe(403);
    expect((own.body as Json).error?.code ?? (own.body as Json).code).toBe("not_approver");
    const byBea = await decideAs(bea, p!.approval_request_id, p!.action_hash, "approved");
    expect(byBea.status, JSON.stringify(byBea.body)).toBe(200);
    const [t] = await rows(
      "select amount_minor::int as amount, created_by from app.hr_terms where person_id = $1 and from_raise_rule_id = $2",
      [adaPerson, rule],
    );
    expect(t).toEqual({ amount: 330_000, created_by: beaId });
  });

  it("the same holds for terms, inputs, invoices and adjustments about the decider's own person", async () => {
    const perms = createPermissionService(core());
    const changes: Json[] = [
      {
        kind: "terms.add",
        personId: adaPerson,
        terms: {
          effectiveFrom: "2032-04-01",
          basis: "monthly",
          amountMinor: 350_000,
          currency: "EUR",
          routeId: ids.direct,
        },
      },
      {
        kind: "inputs.set",
        personId: adaPerson,
        period: "2032-04",
        inputs: { days: [], hours: [], units: [], absences: [], missedDays: "2", invoice: null },
      },
      {
        kind: "invoice.set",
        personId: adaPerson,
        period: "2032-04",
        amountMinor: 10_000,
        currency: "EUR",
        attachmentId: null,
      },
      {
        kind: "adjustment.add",
        personId: adaPerson,
        adjustment: {
          kind: "bonus",
          period: "2032-04",
          amountMinor: 5_000,
          currency: "EUR",
          reason: "Fictional bonus",
        },
      },
    ];
    for (const change of changes) {
      const { proposalId, approvalId } = await core().db.withTenant(
        { organizationId: orgId, userId: null },
        (tx) =>
          createScheduledProposal(
            tx,
            { core: core(), perms, approvals: stack.built.approvals },
            {
              change: HrChange.parse(change),
              agentId,
            },
          ),
      );
      const [a] = await rows("select action_hash, card_message_id from app.approval_requests where id = $1", [
        approvalId,
      ]);
      expect(a!.card_message_id, change.kind).not.toBeNull();
      const own = await decideOnCard(admin, a!.card_message_id, a!.action_hash, "approved");
      expect(own.status, `${change.kind}: ${JSON.stringify(own.body)}`).toBe(403);
      // Ids compare case-insensitively.
      expect(
        await core().db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
          decidesOwnPay(tx, proposalId, adaId.toUpperCase()),
        ),
      ).toBe(true);
      const byBea = await decideAs(bea, approvalId, a!.action_hash, "denied");
      expect(byBea.status, `${change.kind}: ${JSON.stringify(byBea.body)}`).toBe(200);
    }
    // Someone else's change stays decidable by Ada.
    expect(
      await core().db.withTenant({ organizationId: orgId, userId: null }, async (tx) => {
        const { proposalId } = await createScheduledProposal(
          tx,
          { core: core(), perms, approvals: stack.built.approvals },
          {
            change: HrChange.parse({
              kind: "adjustment.add",
              personId: ids.sara!,
              adjustment: {
                kind: "bonus",
                period: "2032-04",
                amountMinor: 1_000,
                currency: "EUR",
                reason: "Other",
              },
            }),
            agentId,
          },
        );
        return decidesOwnPay(tx, proposalId, adaId);
      }),
    ).toBe(false);
  });
});
