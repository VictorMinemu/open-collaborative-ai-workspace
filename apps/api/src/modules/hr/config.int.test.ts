import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, addRoute, addTerms, type HrStack, startHrStack } from "../../testing-hr";

/**
 * 07.19-07 Task 2 (D-06, D-08, D-22, D-27, PD-04, PD-07; ADR-0054): raise rules, monthly inputs, adjustments, a
 * person's history and log, on real PostgreSQL. Rules and ledger lines are only ever inserted (a disable or a
 * replacement is a new row), inputs are one row per person and month while the month is open, a closed month is never
 * touched (an adjustment goes to a later period with `correctsMonthId`), and another organization sees nothing. Every
 * name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const SECRET_AMOUNT = 98_761;
const SECRET_REASON = "Saturday stock count";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let otherOrgId: string;
let member: TestClient;
let memberId: string;
let other: TestClient;
let routeId: string;
let groupId: string;
let p: Json;
let q: Json;
let closedMonthId: string;

const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const send = (as: TestClient, method: "POST" | "PUT", path: string, body: Json) =>
  as.request(method, `/api/v1${path}`, body);

async function insertMonth(org: string, period: string, status: string, seq = 1): Promise<string> {
  const res = await su.query(
    `insert into app.hr_months (organization_id, period, status, confirmation_seq)
     values ($1, $2, $3, $4) returning id`,
    [org, period, status, seq],
  );
  return res.rows[0].id as string;
}

async function insertAttachment(org: string, uploader: string): Promise<string> {
  const conversationId = randomUUID();
  await su.query(
    "insert into app.conversations (id, organization_id, kind, name, created_by) values ($1, $2, 'ai_chat', 'Invoices', $3)",
    [conversationId, org, uploader],
  );
  // The uploader owns the chat (as `POST /ai-chats` leaves it), so the file is theirs to cite.
  await su.query("insert into app.ai_chats (conversation_id, organization_id, owner_user_id) values ($1, $2, $3)", [
    conversationId,
    org,
    uploader,
  ]);
  const res = await su.query(
    `insert into app.attachments (organization_id, conversation_id, uploader_id, filename, declared_type, size_bytes,
       status)
     values ($1, $2, $3, 'invoice.pdf', 'application/pdf', 10, 'ready') returning id`,
    [org, conversationId, uploader],
  );
  return res.rows[0].id as string;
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
  ({ client: member, userId: memberId } = await addMember(stack, admin, "Milo Brand"));
  const outsider = await addMember(stack, admin, "Bea Other");
  other = outsider.client;
  otherOrgId = await moveToNewOrganization(su, outsider.userId, "admin");

  routeId = (await addRoute(admin, { name: "Direct EUR" })).id as string;
  const group = await send(admin, "POST", "/hr/groups", {
    name: "Spain",
    timePolicy: "deduct",
    currency: "EUR",
  });
  groupId = (group.body as Json).id;
  p = await addPerson(admin, { displayName: "Milo Brand", userId: memberId, startDate: "2024-01-01" });
  q = await addPerson(admin, { displayName: "Quillon Vasquez", startDate: "2024-01-01" });
  closedMonthId = await insertMonth(orgId, "2026-11", "confirmed");
  // October was built and proposed but not confirmed: it still takes inputs and adjustments.
  await insertMonth(orgId, "2026-10", "proposed");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("raise rules are append-only", () => {
  let personRule: Json;
  let groupRule: Json;

  it("adds a person rule and a group rule and lists each target's effective rules", async () => {
    const r1 = await send(admin, "POST", "/hr/raise-rules", {
      personId: p.id,
      kind: "after_months",
      months: 6,
      amountMinor: 300_000,
      currency: "EUR",
    });
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    personRule = r1.body as Json;
    expect(personRule).toMatchObject({
      personId: p.id,
      groupId: null,
      kind: "after_months",
      months: 6,
      amountMinor: 300_000,
      supersedes: null,
      disabled: false,
    });
    const r2 = await send(admin, "POST", "/hr/raise-rules", {
      groupId,
      kind: "every_months",
      months: 12,
      deltaMinor: 10_000,
      currency: "EUR",
      levelName: "Worker",
      requiresApproval: true,
    });
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
    groupRule = r2.body as Json;
    expect(
      ((await get(admin, `/hr/raise-rules?personId=${p.id}`)).body as unknown as Json[]).map((r) => r.id),
    ).toEqual([personRule.id]);
    expect(
      ((await get(admin, `/hr/raise-rules?groupId=${groupId}`)).body as unknown as Json[]).map((r) => r.id),
    ).toEqual([groupRule.id]);
  });

  it("disabling inserts a row that supersedes the rule; the database keeps both", async () => {
    const off = await send(admin, "POST", `/hr/raise-rules/${personRule.id}/disable`, {});
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body).toMatchObject({ personId: p.id, supersedes: personRule.id, disabled: true });
    expect((await get(admin, `/hr/raise-rules?personId=${p.id}`)).body).toEqual([]);
    const rows = await su.query(
      "select id, supersedes, disabled from app.hr_raise_rules where person_id = $1",
      [p.id],
    );
    expect(rows.rows).toHaveLength(2);
    // A rule that is already superseded cannot be disabled or replaced again.
    const again = await send(admin, "POST", `/hr/raise-rules/${personRule.id}/disable`, {});
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: "rule_superseded" } });
  });

  it("a replacement names the rule it supersedes; only the newest is effective", async () => {
    const r3 = (
      await send(admin, "POST", "/hr/raise-rules", {
        personId: p.id,
        kind: "on_date",
        onDate: "2027-06-01",
        amountMinor: 320_000,
        currency: "EUR",
      })
    ).body as Json;
    const r4 = await send(admin, "POST", "/hr/raise-rules", {
      personId: p.id,
      kind: "on_date",
      onDate: "2027-07-01",
      amountMinor: 330_000,
      currency: "EUR",
      supersedes: r3.id,
    });
    expect(r4.status, JSON.stringify(r4.body)).toBe(200);
    const list = (await get(admin, `/hr/raise-rules?personId=${p.id}`)).body as unknown as Json[];
    expect(list.map((r) => r.id)).toEqual([(r4.body as Json).id]);
    // The member reads their own effective rules, never a group's.
    const mine = await get(member, `/hr/raise-rules?personId=${p.id}`);
    expect(mine.status).toBe(200);
    expect((mine.body as unknown as Json[]).map((r) => r.id)).toEqual([(r4.body as Json).id]);
    expect((await get(member, `/hr/raise-rules?groupId=${groupId}`)).status).toBe(403);
    expect((await get(member, `/hr/raise-rules?personId=${q.id}`)).status).toBe(404);
  });

  it("refuses rules on unknown targets, a superseded rule of another target and writes by members", async () => {
    const ghost = "00000000-0000-4000-8000-000000000001";
    const base = { kind: "after_months", months: 3, amountMinor: 1, currency: "EUR" };
    expect((await send(admin, "POST", "/hr/raise-rules", { ...base, personId: ghost })).body).toMatchObject({
      error: { code: "person_not_found" },
    });
    expect((await send(admin, "POST", "/hr/raise-rules", { ...base, groupId: ghost })).body).toMatchObject({
      error: { code: "group_not_found" },
    });
    expect(
      (await send(admin, "POST", "/hr/raise-rules", { ...base, personId: q.id, supersedes: groupRule.id }))
        .body,
    ).toMatchObject({ error: { code: "rule_not_found" } });
    expect((await send(admin, "POST", `/hr/raise-rules/${ghost}/disable`, {})).status).toBe(404);
    expect((await send(member, "POST", "/hr/raise-rules", { ...base, personId: p.id })).status).toBe(403);
    expect((await send(member, "POST", `/hr/raise-rules/${groupRule.id}/disable`, {})).status).toBe(403);
  });
});

describe("monthly inputs", () => {
  const inputs = {
    days: [{ from: "2026-12-01", to: "2026-12-05", quantity: "5" }],
    hours: [{ from: "2026-12-08", to: "2026-12-08", quantity: "3.5" }],
    absences: [{ date: "2026-12-09", kind: "vacation" }],
    missedDays: "1",
  };

  it("stores, returns and replaces one row per person and open month", async () => {
    const put = await send(admin, "PUT", `/hr/people/${p.id}/inputs/2026-12`, inputs);
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toMatchObject({
      personId: p.id,
      period: "2026-12",
      ...inputs,
      units: [],
      invoice: null,
    });
    expect((await get(admin, `/hr/people/${p.id}/inputs/2026-12`)).body).toMatchObject(inputs);
    const replaced = await send(admin, "PUT", `/hr/people/${p.id}/inputs/2026-12`, {
      days: [{ from: "2026-12-01", to: "2026-12-02", quantity: "2" }],
    });
    expect(replaced.status).toBe(200);
    const back = (await get(member, `/hr/people/${p.id}/inputs/2026-12`)).body as Json;
    expect(back).toMatchObject({
      days: [{ from: "2026-12-01", to: "2026-12-02", quantity: "2" }],
      hours: [],
      absences: [],
      missedDays: null,
    });
    const rows = await su.query("select count(*)::int as n from app.hr_monthly_inputs where person_id = $1", [
      p.id,
    ]);
    expect(rows.rows[0].n).toBe(1);
    // A month without inputs reads as empty.
    expect((await get(admin, `/hr/people/${p.id}/inputs/2027-02`)).body).toMatchObject({
      personId: p.id,
      period: "2027-02",
      days: [],
      invoice: null,
    });
  });

  it("refuses dates outside the period and a month past `proposed`", async () => {
    const outside = await send(admin, "PUT", `/hr/people/${p.id}/inputs/2026-12`, {
      absences: [{ date: "2027-01-02", kind: "sick" }],
    });
    expect(outside.status).toBe(400);
    expect(outside.body).toMatchObject({ error: { code: "date_outside_period" } });
    const closed = await send(admin, "PUT", `/hr/people/${p.id}/inputs/2026-11`, {});
    expect(closed.status).toBe(409);
    expect(closed.body).toMatchObject({ error: { code: "month_closed" } });
    // A proposed month still takes inputs (the next build picks them up).
    expect((await send(admin, "PUT", `/hr/people/${p.id}/inputs/2026-10`, { missedDays: "2" })).status).toBe(
      200,
    );
  });

  it("an invoice names an attachment of this organization only", async () => {
    const mine = await insertAttachment(orgId, adminId);
    const theirs = await insertAttachment(otherOrgId, adminId);
    const bad = await send(admin, "PUT", `/hr/people/${q.id}/inputs/2026-12`, {
      invoice: { amountMinor: SECRET_AMOUNT, currency: "EUR", attachmentId: theirs },
    });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: { code: "attachment_not_found" } });
    const ok = await send(admin, "PUT", `/hr/people/${q.id}/inputs/2026-12`, {
      invoice: { amountMinor: SECRET_AMOUNT, currency: "EUR", attachmentId: mine, note: "December" },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({
      invoice: { amountMinor: SECRET_AMOUNT, currency: "EUR", attachmentId: mine, note: "December" },
    });
  });

  it("code review IN-04: an invoice names only a file the manager can read", async () => {
    // Milo's own upload in his own AI chat: a file of this organization the manager cannot open.
    const hisOwn = await insertAttachment(orgId, memberId);
    const refused = await send(admin, "PUT", `/hr/people/${q.id}/inputs/2026-12`, {
      invoice: { amountMinor: SECRET_AMOUNT, currency: "EUR", attachmentId: hisOwn },
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: "attachment_not_found" } });
    const [row] = (
      await su.query(
        "select invoice_attachment_id from app.hr_monthly_inputs where person_id = $1 and period = '2026-12'",
        [q.id],
      )
    ).rows;
    expect(row?.invoice_attachment_id).not.toBe(hisOwn);
  });

  it("members read their own inputs and write none", async () => {
    expect((await send(member, "PUT", `/hr/people/${p.id}/inputs/2026-12`, {})).status).toBe(403);
    expect((await get(member, `/hr/people/${q.id}/inputs/2026-12`)).status).toBe(404);
  });
});

describe("adjustments are agreed ledger lines", () => {
  it("adds one for an open month; refuses a closed one; a later month may correct it", async () => {
    const adj = await send(admin, "POST", `/hr/people/${p.id}/adjustments`, {
      period: "2026-12",
      kind: "adjustment",
      amountMinor: SECRET_AMOUNT,
      currency: "USD",
      reason: SECRET_REASON,
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(200);
    expect(adj.body).toMatchObject({
      personId: p.id,
      period: "2026-12",
      kind: "adjustment",
      amountMinor: SECRET_AMOUNT,
      currency: "USD",
      reason: SECRET_REASON,
      correctsMonthId: null,
    });
    const row = (
      await su.query("select stage, month_id, source, breakdown from app.hr_ledger where id = $1", [
        (adj.body as Json).id,
      ])
    ).rows[0];
    expect(row).toMatchObject({ stage: "agreed", month_id: null, source: "adjustment" });
    expect(row.breakdown).toBe(`Adjustment for 2026-12: ${SECRET_REASON}`);

    const closed = await send(admin, "POST", `/hr/people/${p.id}/adjustments`, {
      period: "2026-11",
      kind: "bonus",
      amountMinor: 5_000,
      currency: "EUR",
      reason: "Late bonus",
    });
    expect(closed.status).toBe(409);
    expect(closed.body).toMatchObject({ error: { code: "month_closed" } });

    const forward = await send(admin, "POST", `/hr/people/${p.id}/adjustments`, {
      period: "2027-01",
      kind: "bonus",
      amountMinor: 5_000,
      currency: "EUR",
      reason: "Late bonus",
      correctsMonthId: closedMonthId,
    });
    expect(forward.status, JSON.stringify(forward.body)).toBe(200);
    expect(forward.body).toMatchObject({ period: "2027-01", correctsMonthId: closedMonthId });
  });

  it("a correction targets an earlier month that exists", async () => {
    const base = { kind: "deduction", amountMinor: -1_000, currency: "EUR", reason: "Advance" };
    // The corrected month must come before the period the line lands in.
    expect(
      (
        await send(admin, "POST", `/hr/people/${p.id}/adjustments`, {
          ...base,
          period: "2026-10",
          correctsMonthId: closedMonthId,
        })
      ).body,
    ).toMatchObject({ error: { code: "bad_correction" } });
    expect(
      (
        await send(admin, "POST", `/hr/people/${p.id}/adjustments`, {
          ...base,
          period: "2027-01",
          correctsMonthId: "00000000-0000-4000-8000-000000000001",
        })
      ).body,
    ).toMatchObject({ error: { code: "month_not_found" } });
    expect(
      (await send(admin, "POST", `/hr/people/${p.id}/adjustments`, { ...base, period: "2026-10" })).status,
    ).toBe(200);
    expect(
      (await send(member, "POST", `/hr/people/${p.id}/adjustments`, { ...base, period: "2027-01" })).status,
    ).toBe(403);
  });
});

describe("history and log", () => {
  let paidPayoutId: string;

  beforeAll(async () => {
    // November was confirmed once; September was confirmed twice (a reopen), so only its second lines count.
    const september = await insertMonth(orgId, "2026-09", "closed", 2);
    const line = (monthId: string, period: string, seq: number, amount: number) =>
      su.query(
        `insert into app.hr_ledger (organization_id, month_id, period, person_id, route_id, kind, stage, amount_minor,
           currency, breakdown, source, confirmation_seq)
         values ($1, $2, $3, $4, $5, 'base', 'confirmed', $6, 'EUR', 'Monthly', 'terms', $7)`,
        [orgId, monthId, period, p.id, routeId, amount, seq],
      );
    await line(closedMonthId, "2026-11", 1, 250_000);
    await line(september, "2026-09", 1, 111);
    await line(september, "2026-09", 2, 240_000);
    const payout = await su.query(
      `insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label,
         amount_minor, currency, status, paid_at)
       values ($1, $2, $3, $4, 2, 'Milo Brand', 240000, 'EUR', 'paid', '2026-09-28T10:00:00Z') returning id`,
      [orgId, september, routeId, p.id],
    );
    paidPayoutId = payout.rows[0].id;
    // History entry: terms that started two years ago are accepted.
    await addTerms(admin, p.id, { effectiveFrom: "2024-12-01", amountMinor: 200_000, reason: "Backfilled" });
  });

  it("the manager and the person read confirmed months with their payouts, newest first", async () => {
    for (const as of [admin, member]) {
      const res = await get(as, `/hr/people/${p.id}/history`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const history = res.body as Json;
      expect(history.personId).toBe(p.id);
      expect(history.periods.map((x: Json) => x.period)).toEqual(["2026-11", "2026-09"]);
      expect(history.periods[0]).toMatchObject({ monthId: closedMonthId, confirmationSeq: 1, payouts: [] });
      expect(history.periods[0].lines.map((l: Json) => l.amountMinor)).toEqual([250_000]);
      expect(history.periods[1].confirmationSeq).toBe(2);
      expect(history.periods[1].lines.map((l: Json) => l.amountMinor)).toEqual([240_000]);
      expect(history.periods[1].payouts).toMatchObject([{ payoutId: paidPayoutId, status: "paid" }]);
      // Agreed adjustments wait for a month: they are not history yet.
      expect(JSON.stringify(history)).not.toContain(String(SECRET_AMOUNT));
    }
    expect((await get(member, `/hr/people/${q.id}/history`)).status).toBe(404);
  });

  it("the manager reads the log newest first; the person cannot", async () => {
    const res = await get(admin, `/hr/people/${p.id}/log`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const log = res.body as unknown as Json[];
    const kinds = new Set(log.map((e) => e.kind));
    for (const k of ["terms", "raise_rule", "inputs", "adjustment", "payout"]) expect(kinds).toContain(k);
    const times = log.map((e) => Date.parse(e.at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect(log.find((e) => e.kind === "payout" && e.refId === paidPayoutId)).toBeDefined();
    expect(log.some((e) => e.kind === "terms" && e.summary.includes("2024-12-01"))).toBe(true);
    const own = await get(member, `/hr/people/${p.id}/log`);
    expect(own.status).toBe(403);
    expect(own.body).toMatchObject({ error: { code: "manager_only" } });
  });
});

describe("tenant isolation", () => {
  it("another organization reads and writes none of it", async () => {
    expect((await get(other, `/hr/raise-rules?personId=${p.id}`)).status).toBe(404);
    expect((await get(other, "/hr/raise-rules")).body).toEqual([]);
    expect(
      (
        await send(other, "POST", "/hr/raise-rules", {
          personId: p.id,
          kind: "after_months",
          months: 3,
          amountMinor: 1,
          currency: "EUR",
        })
      ).body,
    ).toMatchObject({ error: { code: "person_not_found" } });
    expect((await get(other, `/hr/people/${p.id}/inputs/2026-12`)).status).toBe(404);
    expect((await send(other, "PUT", `/hr/people/${p.id}/inputs/2026-12`, {})).status).toBe(404);
    expect(
      (
        await send(other, "POST", `/hr/people/${p.id}/adjustments`, {
          period: "2026-12",
          kind: "bonus",
          amountMinor: 1,
          currency: "EUR",
          reason: "x",
        })
      ).status,
    ).toBe(404);
    expect((await get(other, `/hr/people/${p.id}/history`)).status).toBe(404);
    expect((await get(other, `/hr/people/${p.id}/log`)).status).toBe(404);
  });
});

describe("audit", () => {
  it("rules, inputs and adjustments are audited with ids, period and kind only", async () => {
    const rows = (
      await su.query(
        `select action, metadata from app.audit_events
         where action in ('hr.raise_rule_added', 'hr.raise_rule_disabled', 'hr.inputs_set', 'hr.adjustment_added')
         order by occurred_at, id`,
      )
    ).rows as Json[];
    expect(new Set(rows.map((r) => r.action))).toEqual(
      new Set(["hr.raise_rule_added", "hr.raise_rule_disabled", "hr.inputs_set", "hr.adjustment_added"]),
    );
    const allowed = [
      "personId",
      "groupId",
      "ruleId",
      "supersedes",
      "kind",
      "period",
      "adjustmentId",
      "correctsMonthId",
    ];
    for (const r of rows) {
      for (const key of Object.keys(r.metadata ?? {})) expect(allowed).toContain(key);
    }
    const text = JSON.stringify(rows);
    expect(text).not.toContain(String(SECRET_AMOUNT));
    expect(text).not.toContain("stock count");
    expect(text).not.toContain("December");
  });
});
