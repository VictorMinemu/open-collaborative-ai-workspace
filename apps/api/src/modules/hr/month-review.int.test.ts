import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import {
  addMember,
  addPerson,
  addRoute,
  addTerms,
  controlFakeFx,
  type HrStack,
  setupHr,
  startHrStack,
} from "../../testing-hr";

/**
 * 07.19 code review fixes (CR-01 … CR-03, WR-03 … WR-07, WR-11, WR-12, IN-02; ADR-0054): the month's money, its
 * confirm, its reopen and its notices. Every scenario has its own period and its own people (each person starts and
 * ends inside that period), so the scenarios never see each other's facts. Real PostgreSQL + pg-boss; FX from the fake
 * source; every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let agentId: string;
let payer: TestClient;
let payerId: string;
let relay: TestClient;
let relayId: string;

const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0]!;
const monthOf = (period: string) =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [orgId, period]);
const request = (id: string) => one("select * from app.approval_requests where id = $1", [id]);
const fundingOf = (monthId: string) =>
  one("select * from app.hr_fundings where month_id = $1 and status <> 'void'", [monthId]);
const payoutsOf = (monthId: string) =>
  rows("select * from app.hr_payouts where month_id = $1 and status <> 'void' order by payee_label", [
    monthId,
  ]);
const drainBuild = () => stack.built.core.jobs.drain("hr.month_build");
const drainNotify = () => stack.built.core.jobs.drain("hr.notify");
const decide = (as: TestClient, approvalId: string, outcome: "approved" | "denied" = "approved") =>
  request(approvalId).then((r) =>
    post(as, `/approvals/${approvalId}/decision`, { outcome, actionHash: r.action_hash }),
  );

/** Build now → the job; returns the proposed month row. */
async function build(period: string): Promise<Json> {
  const res = await post(admin, "/hr/months/build", { period });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  expect(await drainBuild()).toBe(1);
  const m = await monthOf(period);
  expect(m.status).toBe("proposed");
  return m;
}

/** Decides the month's pending confirm as the admin; returns the decision's body. */
async function confirm(period: string): Promise<Json> {
  const m = await monthOf(period);
  const res = await decide(admin, m.approval_request_id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Json;
}

/** A person who works exactly `period` (starts on its first day, ends on its last) with monthly terms. */
async function personIn(
  period: string,
  displayName: string,
  terms: { amountMinor: number; currency?: string; routeId: string | null },
): Promise<string> {
  const [y, m] = period.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const id = (
    await addPerson(admin, { displayName, startDate: `${period}-01`, endDate: `${period}-${last}` })
  ).id as string;
  await addTerms(admin, id, {
    effectiveFrom: `${period}-01`,
    amountMinor: terms.amountMinor,
    currency: terms.currency ?? "EUR",
    routeId: terms.routeId,
  });
  return id;
}

/** The DM of a member with the HR agent. */
const agentDmOf = async (userId: string) =>
  (
    await one(
      `select c.id from app.conversations c
         join app.conversation_members a on a.conversation_id = c.id and a.member_kind = 'agent' and a.member_id = $1
         join app.conversation_members u on u.conversation_id = c.id and u.member_kind = 'user' and u.member_id = $2
        where c.kind = 'dm'`,
      [agentId, userId],
    )
  )?.id as string;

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
  ({ client: payer, userId: payerId } = await addMember(stack, admin, "Avery Payer"));
  ({ client: relay, userId: relayId } = await addMember(stack, admin, "Iris Relay"));
  agentId = (await setupHr(admin)).agentId as string;
  await controlFakeFx(stack, { reset: true, rateDate: Date.parse("2026-12-24T08:00:00Z") });
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("CR-02: a via-intermediary route funded in its own pay currency", () => {
  it("opens the funding (pay total + commission, no FX), its send request, and tells the payer", async () => {
    const route = (
      await addRoute(admin, {
        name: "Same-currency relay",
        kind: "via_intermediary",
        payCurrency: "EUR",
        fundingCurrency: "EUR",
        commissionPercent: "1",
        commissionFixedMinor: 500,
        payerUserId: payerId,
        intermediaryUserId: relayId,
      })
    ).id as string;
    await personIn("2027-01", "Elsa Brook", { amountMinor: 200_000, routeId: route });
    await build("2027-01");
    expect((await confirm("2027-01")).status).toBe("applied");
    const month = await monthOf("2027-01");
    const funding = await fundingOf(month.id);
    expect(funding).toMatchObject({
      route_id: route,
      currency: "EUR",
      counter_value_minor: "200000",
      commission_minor: "2500",
      total_minor: "202500",
      fx_rate_id: null,
      status: "pending",
      payer_user_id: payerId,
      intermediary_user_id: relayId,
    });
    expect(funding.send_request_id).toBeTruthy();
    // The commission is a confirmed ledger line of the month; no counter-value (FX) line.
    const routeLines = await rows(
      "select kind, amount_minor, currency from app.hr_ledger where month_id = $1 and person_id is null",
      [month.id],
    );
    expect(routeLines).toEqual([{ kind: "commission", amount_minor: "2500", currency: "EUR" }]);

    expect(await drainNotify()).toBeGreaterThanOrEqual(1);
    const msg = await one("select body, conversation_id from app.messages where id = $1", [
      (await fundingOf(month.id)).send_card_message_id,
    ]);
    expect(msg.conversation_id).toBe(await agentDmOf(payerId));
    expect(msg.body).toBe(
      "Please send 2,025.00 EUR to Iris Relay for the January 2027 pay run: 2,000.00 EUR pay total, " +
        "plus 25.00 EUR commission (1 % + 5.00 EUR). Mark it sent below.",
    );
  });
});

describe("CR-03: a line in another currency than its route pays", () => {
  it("refuses the Confirm (currency_mismatch): nothing is paid that the route was never funded for", async () => {
    const route = (
      await addRoute(admin, {
        name: "Dollar relay",
        kind: "via_intermediary",
        payCurrency: "USD",
        fundingCurrency: "EUR",
        fxSource: "airwallex",
        payerUserId: payerId,
        intermediaryUserId: relayId,
      })
    ).id as string;
    await personIn("2027-02", "Gus Hallam", { amountMinor: 150_000, currency: "EUR", routeId: route });
    const built = await build("2027-02");
    const decided = await confirm("2027-02");
    expect(decided.status).toBe("failed");
    expect(await request(built.approval_request_id)).toMatchObject({
      status: "failed",
      result_code: "currency_mismatch",
    });
    const month = await monthOf("2027-02");
    expect(month.status).toBe("proposed");
    expect(await payoutsOf(month.id)).toEqual([]);
  });
});

describe("CR-01: facts edited while a month is proposed", () => {
  let route: string;
  let person: string;
  let built: Json;

  /** The month's queued, not yet runnable rebuilds. */
  const delayedBuilds = (monthId: string) =>
    rows(
      `select id from pgboss.job
        where name = 'hr.month_build' and data->>'monthId' = $1 and state = 'created' and start_after > now()`,
      [monthId],
    );

  it("an edit queues ONE delayed rebuild of the proposed month, however many edits follow", async () => {
    route = (await addRoute(admin, { name: "Office direct", payerUserId: payerId })).id as string;
    person = await personIn("2027-03", "Hana Lowe", { amountMinor: 300_000, routeId: route });
    built = await build("2027-03");
    const bonus = await post(admin, `/hr/people/${person}/adjustments`, {
      period: "2027-03",
      kind: "bonus",
      amountMinor: 25_000,
      currency: "EUR",
      reason: "Launch bonus",
    });
    expect(bonus.status, JSON.stringify(bonus.body)).toBe(200);
    expect(await delayedBuilds(built.id)).toHaveLength(1);
    const deduction = await post(admin, `/hr/people/${person}/adjustments`, {
      period: "2027-03",
      kind: "deduction",
      amountMinor: -5_000,
      currency: "EUR",
      reason: "Advance",
    });
    expect(deduction.status, JSON.stringify(deduction.body)).toBe(200);
    expect(await delayedBuilds(built.id)).toHaveLength(1);
    const started = await rows(
      `select metadata from app.audit_events
        where organization_id = $1 and action = 'hr.month_build_started' and resource_id = $2
          and metadata->>'trigger' = 'facts_changed'`,
      [orgId, built.id],
    );
    expect(started).toHaveLength(1);
  });

  it("a Confirm of the stale build is refused (month_stale) and rebuilds the month at once", async () => {
    const decided = await confirm("2027-03");
    expect(decided.status).toBe("failed");
    expect(await request(built.approval_request_id)).toMatchObject({
      status: "failed",
      result_code: "month_stale",
    });
    expect(await payoutsOf(built.id)).toEqual([]);
    expect(await drainBuild()).toBe(1);
    const rebuilt = await monthOf("2027-03");
    expect(rebuilt).toMatchObject({ status: "proposed", build_seq: built.build_seq + 1 });
    expect(rebuilt.approval_request_id).not.toBe(built.approval_request_id);
  });

  it("the rebuilt month's Confirm pays the agreed adjustments", async () => {
    expect((await confirm("2027-03")).status).toBe("applied");
    const lines = await rows(
      `select kind, amount_minor from app.hr_ledger
        where month_id = $1 and person_id = $2 and stage = 'confirmed' order by kind`,
      [built.id, person],
    );
    expect(lines).toEqual([
      { kind: "base", amount_minor: "300000" },
      { kind: "bonus", amount_minor: "25000" },
      { kind: "deduction", amount_minor: "-5000" },
    ]);
    expect((await payoutsOf(built.id)).map((p) => [p.amount_minor, p.operator_user_id])).toEqual([
      ["320000", payerId],
    ]);
  });
});

describe("WR-04: a reported problem is not money moved", () => {
  it("a payout's problem keeps the month confirmed, and the month can still be reopened", async () => {
    const route = (await addRoute(admin, { name: "Problem direct", payerUserId: payerId })).id as string;
    await personIn("2027-04", "Omar Vale", { amountMinor: 120_000, routeId: route });
    await build("2027-04");
    expect((await confirm("2027-04")).status).toBe("applied");
    const month = await monthOf("2027-04");
    const [payout] = await payoutsOf(month.id);
    const problem = await post(payer, `/hr/payouts/${payout!.id}/problem`, {
      note: "The amount looks wrong",
    });
    expect(problem.status, JSON.stringify(problem.body)).toBe(200);
    expect((await monthOf("2027-04")).status).toBe("confirmed");
    const reopened = await post(admin, `/hr/months/${month.id}/reopen`, {});
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    expect((await monthOf("2027-04")).status).toBe("draft");
    expect(await payoutsOf(month.id)).toEqual([]);
    // The reopen queued the month's rebuild: it proposes it again.
    expect(await drainBuild()).toBe(1);
    expect((await monthOf("2027-04")).status).toBe("proposed");
  });

  it("a month left paying by an earlier problem report reopens while nothing was paid or sent", async () => {
    const route = (await addRoute(admin, { name: "Old problem direct", payerUserId: payerId })).id as string;
    await personIn("2027-05", "Pia Lund", { amountMinor: 110_000, routeId: route });
    await build("2027-05");
    expect((await confirm("2027-05")).status).toBe("applied");
    const month = await monthOf("2027-05");
    const [payout] = await payoutsOf(month.id);
    expect((await post(payer, `/hr/payouts/${payout!.id}/problem`, { note: "Wrong account" })).status).toBe(
      200,
    );
    // As the progress function left such months before the fix.
    await su.query("update app.hr_months set status = 'paying' where id = $1", [month.id]);
    const reopened = await post(admin, `/hr/months/${month.id}/reopen`, {});
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    expect((await monthOf("2027-05")).status).toBe("draft");
    expect(await drainBuild()).toBe(1);
  });
});

describe("WR-03: reopen takes its locks in the order a mark does (request, streams, rows, month)", () => {
  it("waits for a mark holding the payout's request before it locks the month", async () => {
    const route = (await addRoute(admin, { name: "Lock-order direct", payerUserId: payerId })).id as string;
    await personIn("2027-06", "Rhea Stone", { amountMinor: 130_000, routeId: route });
    await build("2027-06");
    expect((await confirm("2027-06")).status).toBe("applied");
    const month = await monthOf("2027-06");
    const [payout] = await payoutsOf(month.id);
    const holder = new pg.Client({ connectionString: stack.db.superuserUrl });
    const probe = new pg.Client({ connectionString: stack.db.superuserUrl });
    await holder.connect();
    await probe.connect();
    try {
      // A mark in flight: it holds the payout's request row (the approval service locks it first).
      await holder.query("begin");
      await holder.query("select id from app.approval_requests where id = $1 for update", [
        payout!.request_id,
      ]);
      const reopening = post(admin, `/hr/months/${month.id}/reopen`, {});
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = await su.query(
          "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and pid <> $1",
          [(await holder.query("select pg_backend_pid() as pid")).rows[0].pid],
        );
        if (waiting.rows[0].n > 0) break;
        if (Date.now() > deadline) throw new Error("the reopen never waited for the mark");
        await new Promise((r) => setTimeout(r, 50));
      }
      // While it waits, the month is free: the mark can still take it (no lock cycle, no 40P01).
      await probe.query("begin");
      const monthLocked = await probe
        .query("select id from app.hr_months where id = $1 for update nowait", [month.id])
        .then(
          () => false,
          () => true,
        );
      await probe.query("rollback");
      await holder.query("rollback");
      const res = await reopening;
      expect(monthLocked).toBe(false);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await monthOf("2027-06")).status).toBe("draft");
      expect(await drainBuild()).toBe(1);
    } finally {
      await holder.end();
      await probe.end();
    }
  });
});

describe("WR-07: nobody is confirmed unpaid, and a month with nothing to pay is not left open", () => {
  it("refuses the Confirm while a person's lines have no route (unrouted_lines)", async () => {
    await personIn("2027-07", "Sol Varga", { amountMinor: 90_000, routeId: null });
    const built = await build("2027-07");
    expect((await confirm("2027-07")).status).toBe("failed");
    expect(await request(built.approval_request_id)).toMatchObject({
      status: "failed",
      result_code: "unrouted_lines",
    });
    const month = await monthOf("2027-07");
    expect(month.status).toBe("proposed");
    expect(
      await rows("select 1 from app.hr_ledger where month_id = $1 and stage = 'confirmed'", [month.id]),
    ).toEqual([]);
  });

  it("a confirmed month with no payout to make is closed at once", async () => {
    await build("2027-08");
    expect((await confirm("2027-08")).status).toBe("applied");
    const month = await monthOf("2027-08");
    expect(month.status).toBe("closed");
    expect(month.closed_at).not.toBeNull();
  });
});

describe("WR-06: the notices follow the confirmed rows, not the route as it is now", () => {
  it("a payer changed after Confirm: the confirmed payouts' operator is still told", async () => {
    const route = (await addRoute(admin, { name: "Moved payer direct", payerUserId: payerId })).id as string;
    await personIn("2027-09", "Tess Arno", { amountMinor: 140_000, routeId: route });
    await build("2027-09");
    expect((await confirm("2027-09")).status).toBe("applied");
    const month = await monthOf("2027-09");
    const patched = await admin.request("PATCH", `/api/v1/hr/pay-routes/${route}`, { payerUserId: relayId });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    await drainNotify();
    const [payout] = await payoutsOf(month.id);
    expect(payout!.operator_user_id).toBe(payerId);
    expect(payout!.card_message_id).toBeTruthy();
    const msg = await one("select body, conversation_id from app.messages where id = $1", [
      payout!.card_message_id,
    ]);
    expect(msg.conversation_id).toBe(await agentDmOf(payerId));
    expect(msg.body).toBe(
      "Please pay the September 2027 pay run by the 28th: Tess Arno 1,400.00 EUR. Mark each one paid below.",
    );
  });
});

describe("WR-11: a reopened month's voided confirmation is no longer anyone's confirmed pay", () => {
  it("history drops the month while it is reopened and shows the next confirmation once confirmed again", async () => {
    const route = (await addRoute(admin, { name: "History direct", payerUserId: payerId })).id as string;
    // Iris's own record, so she reads her history as a member (no HR lens).
    const person = (
      await addPerson(admin, {
        displayName: "Iris Relay",
        userId: relayId,
        startDate: "2027-10-01",
        endDate: "2027-10-31",
      })
    ).id as string;
    await addTerms(admin, person, { effectiveFrom: "2027-10-01", amountMinor: 160_000, routeId: route });
    await build("2027-10");
    expect((await confirm("2027-10")).status).toBe("applied");
    const month = await monthOf("2027-10");
    const historyAs = async (as: TestClient) => {
      const res = await as.request("GET", `/api/v1/hr/people/${person}/history`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return ((res.body as Json).periods as Json[]).filter((p) => p.monthId === month.id);
    };
    expect((await historyAs(relay)).map((p) => p.confirmationSeq)).toEqual([1]);

    expect((await post(admin, `/hr/months/${month.id}/reopen`, {})).status).toBe(200);
    expect(await historyAs(relay)).toEqual([]);
    expect(await historyAs(admin)).toEqual([]);

    expect(await drainBuild()).toBe(1);
    expect((await confirm("2027-10")).status).toBe("applied");
    expect((await historyAs(relay)).map((p) => p.confirmationSeq)).toEqual([2]);
  });

  it("app.hr_confirmed_months is SECURITY DEFINER as the migrator, fixed search_path, for the app role only", async () => {
    expect(
      await rows(
        `select p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig,
                has_function_privilege('ocw_app', p.oid, 'EXECUTE') as app,
                has_function_privilege('ocw_auth', p.oid, 'EXECUTE') as auth
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'app' and p.proname = 'hr_confirmed_months'`,
      ),
    ).toEqual([
      {
        prosecdef: true,
        owner: "ocw_migrator",
        proconfig: ["search_path=pg_catalog, pg_temp"],
        app: true,
        auth: false,
      },
    ]);
  });
});

describe("WR-12: the build never holds the month while it waits for an FX source", () => {
  it("a slow source: the month stays free during the fetch, and the build still freezes the rate it fetched", async () => {
    const route = (
      await addRoute(admin, {
        name: "Slow source relay",
        kind: "via_intermediary",
        payCurrency: "USD",
        fundingCurrency: "EUR",
        fxSource: "airwallex",
        payerUserId: payerId,
        intermediaryUserId: relayId,
      })
    ).id as string;
    await personIn("2027-11", "Uma Pell", { amountMinor: 100_000, currency: "USD", routeId: route });
    const asked = async () =>
      (await controlFakeFx(stack, {})).requests.filter((r) => r.source === "airwallex").length;
    const before = await asked();
    await controlFakeFx(stack, { delayMs: 2_000 });
    try {
      const res = await post(admin, "/hr/months/build", { period: "2027-11" });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const monthId = (res.body as Json).monthId as string;
      const building = drainBuild();
      const deadline = Date.now() + 10_000;
      while ((await asked()) === before) {
        if (Date.now() > deadline) throw new Error("the build never asked the source");
        await new Promise((r) => setTimeout(r, 50));
      }
      // The source is answering slowly right now: a Confirm, an input or the tick can still take the month.
      await su.query("begin");
      const monthLocked = await su
        .query("select id from app.hr_months where id = $1 for update nowait", [monthId])
        .then(
          () => false,
          () => true,
        );
      await su.query("rollback");
      expect(monthLocked).toBe(false);
      expect(await building).toBe(1);
      const month = await monthOf("2027-11");
      expect(month.status).toBe("proposed");
      const [quote] = (month.snapshot as Json).quotes as Json[];
      expect(quote).toMatchObject({ source: "airwallex", base: "EUR", quote: "USD" });
      const [funding] = (month.output as Json).routes as Json[];
      expect(funding).toMatchObject({ routeId: route, fundingStatus: "ok" });
    } finally {
      await controlFakeFx(stack, { delayMs: 0 });
    }
  });
});
