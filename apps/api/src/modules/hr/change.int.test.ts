import { randomUUID } from "node:crypto";
import { HR_TOOL_SENTENCES } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HrAgentStack, type Json, startHrAgentStack } from "../../testing-hr-agent";
import { TAINTED_INVOICE_WARNING } from "./change-kind";

/**
 * 07.19-17 (HRC-01/02/03/05/06/08; D-04, D-06, D-07, D-26, PD-04, PD-26; ADR-0054): every change kind the HR agent can
 * propose lands, once a manager confirms it, exactly as the panel's route writes it (the same services). A gated raise
 * step's amount is the engine's at apply; an invoice may cite only a file the turn reads, and a turn that read one
 * marks the proposal; a month confirmed meanwhile fails the apply with `month_closed`. Real PostgreSQL + pg-boss; every
 * name and amount is fictional.
 */

let s: HrAgentStack;
let adaDmId: string;

const rows = async (q: string, params: unknown[] = []) => (await s.su.query(q, params)).rows as Json[];
const adaTurn = () => s.turnOf(s.admin, adaDmId, s.agentId);

async function propose(change: Json, event?: Json): Promise<{ approvalId: string; event: Json }> {
  const turn = event ?? (await adaTurn());
  const res = await s.cell("/hr/propose", { eventId: turn.eventId, agentId: turn.agent.id, change });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true });
  return { approvalId: res.body!.approvalId as string, event: turn };
}

async function decide(approvalId: string) {
  const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return s.admin.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
    outcome: "approved",
    actionHash: a!.action_hash,
  });
}

/** Proposes, confirms, and expects the request and the proposal applied. */
async function confirmed(change: Json): Promise<string> {
  const { approvalId } = await propose(change);
  // Decided on its card only: no HR page offers it, so the inbox never sends anyone to one.
  const detail = await s.admin.request("GET", `/api/v1/approvals/${approvalId}`);
  expect(detail.status, JSON.stringify(detail.body)).toBe(200);
  expect((detail.body as Json).headline).not.toHaveProperty("open");
  const res = await decide(approvalId);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const [a] = await rows("select status, result_code from app.approval_requests where id = $1", [approvalId]);
  expect(a, JSON.stringify(a)).toMatchObject({ status: "applied" });
  const [p] = await rows("select status from app.hr_proposals where approval_request_id = $1", [approvalId]);
  expect(p!.status).toBe("applied");
  return approvalId;
}

const panel = async (method: string, path: string, body?: Json) => {
  const res = await s.admin.request(method, `/api/v1${path}`, body);
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body as Json;
};

/** A ready file attached to `messageId` in `conversationId` (as an upload leaves it; the bytes are never read). */
async function fileOn(conversationId: string, messageId: string, uploaderId: string): Promise<string> {
  const id = randomUUID();
  await s.su.query(
    `insert into app.attachments (id, organization_id, conversation_id, message_id, uploader_id, filename, declared_type,
       content_type, size_bytes, status, completed_at)
     values ($1, $2, $3, $4, $5, 'invoice.pdf', 'application/pdf', 'application/pdf', 1024, 'ready', now())`,
    [id, s.orgId, conversationId, messageId, uploaderId],
  );
  return id;
}

beforeAll(async () => {
  s = await startHrAgentStack();
  adaDmId = await s.dmWith(s.admin, s.agentId);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("every change kind applies through the panel's services (D-26, PD-18)", () => {
  it("person.create: a new person, created by the manager who confirmed", async () => {
    await confirmed({
      kind: "person.create",
      person: { displayName: "Nia Ward", startDate: "2027-01-01", groupIds: [s.groups.latam] },
    });
    const [p] = await rows(
      "select id, status, start_date::text as start, created_by from app.hr_people where display_name = 'Nia Ward'",
    );
    expect(p).toMatchObject({ status: "active", start: "2027-01-01", created_by: s.adminId });
    expect(await rows("select group_id from app.hr_person_groups where person_id = $1", [p!.id])).toEqual([
      { group_id: s.groups.latam },
    ]);
    const [audit] = await rows(
      "select metadata from app.audit_events where action = 'hr.person_created' and resource_id = $1",
      [p!.id],
    );
    expect(audit).toBeDefined();
  });

  it("person.update: Kai leaves at the end of January", async () => {
    await confirmed({
      kind: "person.update",
      personId: s.people.kai,
      patch: { status: "left", endDate: "2027-01-31" },
    });
    const [p] = await rows("select status, end_date::text as end from app.hr_people where id = $1", [
      s.people.kai,
    ]);
    expect(p).toEqual({ status: "left", end: "2027-01-31" });
  });

  it("group.create: a new group", async () => {
    await confirmed({
      kind: "group.create",
      group: { name: "Nordics", timePolicy: "monitor", currency: "EUR" },
    });
    const [g] = await rows(
      "select time_policy, currency, archived_at from app.hr_groups where name = 'Nordics'",
    );
    expect(g).toEqual({ time_policy: "monitor", currency: "EUR", archived_at: null });
  });

  it("group.update: a group's time policy", async () => {
    await confirmed({ kind: "group.update", groupId: s.groups.spain, patch: { timePolicy: "deduct" } });
    const [g] = await rows("select time_policy from app.hr_groups where id = $1", [s.groups.spain]);
    expect(g!.time_policy).toBe("deduct");
  });

  it("route.create: a new direct route", async () => {
    await confirmed({
      kind: "route.create",
      route: {
        name: "Portugal direct",
        kind: "direct",
        payCurrency: "EUR",
        payerUserId: s.adminId,
        payByDay: 27,
      },
    });
    const [r] = await rows(
      "select kind, pay_currency, payer_user_id, pay_by_day from app.hr_pay_routes where name = 'Portugal direct'",
    );
    expect(r).toEqual({ kind: "direct", pay_currency: "EUR", payer_user_id: s.adminId, pay_by_day: 27 });
  });

  it("route.update: a route's pay-by day", async () => {
    await confirmed({ kind: "route.update", routeId: s.routes.spain, patch: { payByDay: 25 } });
    const [r] = await rows("select pay_by_day from app.hr_pay_routes where id = $1", [s.routes.spain]);
    expect(r!.pay_by_day).toBe(25);
  });

  it("terms.add: Xavi's new day rate, by the HR agent for the manager", async () => {
    await confirmed({
      kind: "terms.add",
      personId: s.people.xavi,
      terms: {
        effectiveFrom: "2027-02-01",
        basis: "daily",
        amountMinor: 7_500,
        currency: "EUR",
        routeId: s.routes.spain,
      },
    });
    const [t] = await rows(
      `select amount_minor::int as amount, created_by, created_by_agent_id from app.hr_terms
        where person_id = $1 and effective_from = '2027-02-01'`,
      [s.people.xavi],
    );
    expect(t).toEqual({ amount: 7_500, created_by: s.adminId, created_by_agent_id: s.agentId });
  });

  it("raise_rule.add: an absolute raise on a date", async () => {
    await confirmed({
      kind: "raise_rule.add",
      rule: {
        personId: s.people.mara,
        kind: "on_date",
        onDate: "2027-09-01",
        amountMinor: 150_000,
        currency: "USD",
      },
    });
    const [r] = await rows(
      "select kind, amount_minor::int as amount, requires_approval, created_by from app.hr_raise_rules where person_id = $1 and on_date = '2027-09-01'",
      [s.people.mara],
    );
    expect(r).toEqual({ kind: "on_date", amount: 150_000, requires_approval: false, created_by: s.adminId });
  });

  it("inputs.set: the month's worked days", async () => {
    await confirmed({
      kind: "inputs.set",
      personId: s.people.xavi,
      period: "2027-01",
      inputs: { days: [{ from: "2027-01-01", to: "2027-01-31", quantity: "21" }] },
    });
    const [i] = await rows(
      "select days, updated_by from app.hr_monthly_inputs where person_id = $1 and period = '2027-01'",
      [s.people.xavi],
    );
    expect(i).toEqual({
      days: [{ from: "2027-01-01", to: "2027-01-31", quantity: "21" }],
      updated_by: s.adminId,
    });
  });

  it("invoice.set: the invoice amount, keeping the month's other inputs", async () => {
    await panel("PUT", `/hr/people/${s.people.xavi}/inputs/2027-03`, {
      days: [{ from: "2027-03-01", to: "2027-03-31", quantity: "19" }],
    });
    await confirmed({
      kind: "invoice.set",
      personId: s.people.xavi,
      period: "2027-03",
      amountMinor: 145_000,
      currency: "EUR",
      attachmentId: null,
    });
    const [i] = await rows(
      "select days, invoice_minor::int as invoice, invoice_currency from app.hr_monthly_inputs where person_id = $1 and period = '2027-03'",
      [s.people.xavi],
    );
    expect(i).toEqual({
      days: [{ from: "2027-03-01", to: "2027-03-31", quantity: "19" }],
      invoice: 145_000,
      invoice_currency: "EUR",
    });
  });

  it("adjustment.add: an agreed bonus line for an open month", async () => {
    await confirmed({
      kind: "adjustment.add",
      personId: s.people.mara,
      adjustment: {
        period: "2027-01",
        kind: "bonus",
        amountMinor: 10_000,
        currency: "USD",
        reason: "Agreed extra",
      },
    });
    const [l] = await rows(
      "select stage, kind, amount_minor::int as amount, created_by, created_by_agent_id from app.hr_ledger where person_id = $1 and period = '2027-01'",
      [s.people.mara],
    );
    expect(l).toEqual({
      stage: "agreed",
      kind: "bonus",
      amount: 10_000,
      created_by: s.adminId,
      created_by_agent_id: s.agentId,
    });
  });

  it("fx_rate.manual: a manual rate with its evidence, entered by the manager", async () => {
    await confirmed({
      kind: "fx_rate.manual",
      rate: {
        base: "USD",
        quote: "EUR",
        rate: "0.92",
        rateAt: "2026-12-20T10:00:00Z",
        evidenceUrl: "https://example.test/rate",
      },
    });
    const [r] = await rows(
      "select source, rate::text as rate, entered_by from app.hr_fx_rates where evidence_url = 'https://example.test/rate'",
    );
    expect(r).toMatchObject({ source: "manual", entered_by: s.adminId });
    expect(Number(r!.rate)).toBe(0.92);
  });
});

describe("a gated raise step: the engine's amount at apply (PD-04, T-07.19-17-03)", () => {
  let ruleId: string;

  beforeAll(async () => {
    const rule = await panel("POST", "/hr/raise-rules", {
      personId: s.people.mara,
      kind: "on_date",
      onDate: "2027-04-15",
      amountMinor: 140_000,
      currency: "USD",
      levelName: "Expert",
      requiresApproval: true,
    });
    ruleId = rule.id as string;
  });

  it("a step that is not waiting is invalid (another date)", async () => {
    const turn = await adaTurn();
    const res = await s.cell("/hr/propose", {
      eventId: turn.eventId,
      agentId: turn.agent.id,
      change: { kind: "raise_step.approve", personId: s.people.mara, ruleId, effectiveOn: "2027-04-16" },
    });
    expect(res.body).toEqual({ ok: false, code: "invalid", sentence: HR_TOOL_SENTENCES.invalid });
  });

  it("approving it appends the approval terms row with the engine's amount; the rebuilt month no longer waits", async () => {
    const { approvalId } = await propose({
      kind: "raise_step.approve",
      personId: s.people.mara,
      ruleId,
      effectiveOn: "2027-04-15",
    });
    const [card] = await rows(
      "select c.fields from app.approval_requests a join app.message_cards c on c.message_id = a.card_message_id where a.id = $1",
      [approvalId],
    );
    expect(card!.fields).toContainEqual({ label: "Amount", value: "1,400.00 USD" });
    expect((await decide(approvalId)).status).toBe(200);
    const [t] = await rows(
      `select effective_from::text as from, basis, amount_minor::int as amount, currency, route_id,
              from_raise_rule_id, raise_step_on::text as step_on, created_by_agent_id
         from app.hr_terms where person_id = $1 and from_raise_rule_id is not null`,
      [s.people.mara],
    );
    expect(t).toEqual({
      from: "2027-04-15",
      basis: "monthly",
      amount: 140_000,
      currency: "USD",
      route_id: s.routes.provider,
      from_raise_rule_id: ruleId,
      step_on: "2027-04-15",
      created_by_agent_id: s.agentId,
    });

    await panel("POST", "/hr/months/build", { period: "2027-04" });
    expect(await s.stack.built.core.jobs.drain("hr.month_build")).toBe(1);
    const view = await panel("GET", "/hr/months/2027-04");
    const steps = (view.dueSteps as Json[]).filter((d) => d.ruleId === ruleId);
    expect(steps.map((d) => [d.effectiveOn, d.applied])).toEqual([["2027-04-15", true]]);
    expect(
      (view.anomalies as Json[]).filter((a) => a.code === "raise_due" && a.personId === s.people.mara),
    ).toEqual([]);
  });
});

describe("invoices from attachments (D-06, ADR-0037)", () => {
  it("citing a file from another conversation is invalid and stores nothing", async () => {
    const maraDm = await s.dmWith(s.mara, s.agentId);
    const theirs = await s.turnOf(s.mara, maraDm, s.agentId, "my invoice");
    const fileId = await fileOn(maraDm, theirs.message.id as string, s.maraId);
    const before = await rows("select id from app.hr_proposals");
    const turn = await adaTurn();
    const res = await s.cell("/hr/propose", {
      eventId: turn.eventId,
      agentId: turn.agent.id,
      change: {
        kind: "invoice.set",
        personId: s.people.xavi,
        period: "2027-05",
        amountMinor: 99_000,
        currency: "EUR",
        attachmentId: fileId,
      },
    });
    expect(res.body).toEqual({ ok: false, code: "invalid", sentence: HR_TOOL_SENTENCES.invalid });
    expect(await rows("select id from app.hr_proposals")).toHaveLength(before.length);
  });

  it("citing this conversation's file after reading it: accepted, tainted, the card warns; confirm stores it", async () => {
    const turn = await s.turnOf(s.admin, adaDmId, s.agentId, "here is Xavi's invoice");
    const fileId = await fileOn(adaDmId, turn.message.id as string, s.adminId);
    // The turn read the file (`ocw_attachment_read` taints its turn; the fake cell does not run the model).
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [turn.eventId]);
    const { approvalId } = await propose(
      {
        kind: "invoice.set",
        personId: s.people.xavi,
        period: "2027-05",
        amountMinor: 120_000,
        currency: "EUR",
        attachmentId: fileId,
      },
      turn,
    );
    const [p] = await rows("select tainted from app.hr_proposals where approval_request_id = $1", [
      approvalId,
    ]);
    expect(p!.tainted).toBe(true);
    const [a] = await rows("select card_warnings from app.approval_requests where id = $1", [approvalId]);
    expect(a!.card_warnings).toEqual([TAINTED_INVOICE_WARNING]);
    expect(TAINTED_INVOICE_WARNING).toBe(
      "Proposed after reading an attachment. Check the amount against the invoice.",
    );
    expect((await decide(approvalId)).status).toBe(200);
    const [i] = await rows(
      "select invoice_minor::int as invoice, invoice_attachment_id from app.hr_monthly_inputs where person_id = $1 and period = '2027-05'",
      [s.people.xavi],
    );
    expect(i).toEqual({ invoice: 120_000, invoice_attachment_id: fileId });
  });
});

describe("the apply is bound to the stored change and an open month (D-07, PD-26)", () => {
  it("a month confirmed meanwhile fails the apply with month_closed: proposal failed, card failed, nothing written", async () => {
    await s.su.query(
      "insert into app.hr_months (organization_id, period, status) values ($1, '2027-06', 'proposed')",
      [s.orgId],
    );
    const { approvalId } = await propose({
      kind: "inputs.set",
      personId: s.people.xavi,
      period: "2027-06",
      inputs: { days: [{ from: "2027-06-01", to: "2027-06-30", quantity: "20" }] },
    });
    await s.su.query(
      "update app.hr_months set status = 'confirmed' where organization_id = $1 and period = '2027-06'",
      [s.orgId],
    );
    const res = await decide(approvalId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [a] = await rows(
      "select status, result_code, card_message_id from app.approval_requests where id = $1",
      [approvalId],
    );
    expect(a).toMatchObject({ status: "failed", result_code: "month_closed" });
    const [card] = await rows("select status from app.message_cards where message_id = $1", [
      a!.card_message_id,
    ]);
    expect(card!.status).toBe("failed");
    const [p] = await rows("select status, decided_at from app.hr_proposals where approval_request_id = $1", [
      approvalId,
    ]);
    expect(p!.status).toBe("failed");
    expect(p!.decided_at).not.toBeNull();
    expect(
      await rows("select 1 from app.hr_monthly_inputs where person_id = $1 and period = '2027-06'", [
        s.people.xavi,
      ]),
    ).toEqual([]);
  });

  it("a payload changed after the request never applies (approval_action_changed)", async () => {
    const { approvalId } = await propose({
      kind: "adjustment.add",
      personId: s.people.mara,
      adjustment: {
        period: "2027-07",
        kind: "bonus",
        amountMinor: 5_000,
        currency: "USD",
        reason: "Small extra",
      },
    });
    await s.su.query(
      `update app.hr_proposals set payload = jsonb_set(payload, '{adjustment,amountMinor}', '500000')
        where approval_request_id = $1`,
      [approvalId],
    );
    const res = await decide(approvalId);
    expect(res.status).toBe(409);
    expect((res.body as Json).error.code).toBe("approval_action_changed");
    expect(
      await rows("select 1 from app.hr_ledger where person_id = $1 and period = '2027-07'", [s.people.mara]),
    ).toEqual([]);
  });
});

describe("code review CR-04: the card shows every value that redirects money or data", () => {
  /** The `Details` field of a proposal's card. */
  const detailsOf = async (approvalId: string): Promise<string> => {
    const [card] = await rows(
      "select c.fields from app.approval_requests a join app.message_cards c on c.message_id = a.card_message_id where a.id = $1",
      [approvalId],
    );
    const field = (card!.fields as Json[]).find((f) => f.label === "Details");
    expect(field, JSON.stringify(card!.fields)).toBeDefined();
    return field!.value as string;
  };
  const deny = async (approvalId: string) => {
    const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
    const res = await s.admin.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
      outcome: "denied",
      actionHash: a!.action_hash,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  it("route.update names the intermediary and the commission, before → after", async () => {
    const { approvalId } = await propose({
      kind: "route.update",
      routeId: s.routes.provider,
      patch: { intermediaryUserId: s.xaviId, commissionPercent: "3" },
    });
    const details = await detailsOf(approvalId);
    expect(details).toContain("Intermediary: Iris Relay (@iris.relay) → Xavi Stone (@xavi.stone)");
    expect(details).toContain("Commission: 0.5 % → 3 %");
    await deny(approvalId);
  });

  it("person.update and person.create name the linked account", async () => {
    const relink = await propose({
      kind: "person.update",
      personId: s.people.kai,
      patch: { userId: s.xaviId },
    });
    expect(await detailsOf(relink.approvalId)).toBe("Linked account: none → Xavi Stone (@xavi.stone)");
    await deny(relink.approvalId);
    const created = await propose({
      kind: "person.create",
      person: { displayName: "Lia Moss", userId: s.maraId, startDate: "2027-03-01" },
    });
    expect(await detailsOf(created.approvalId)).toBe("Linked account: Mara Quill (@mara.quill)");
    await deny(created.approvalId);
  });
});

describe("code review IN-02: a proposal whose approval expired is closed, not pending forever", () => {
  it("the next proposal closes the expired ones as gone", async () => {
    const stale = await propose({ kind: "route.update", routeId: s.routes.spain, patch: { payByDay: 26 } });
    await s.su.query(
      "update app.approval_requests set expires_at = now() - interval '1 second' where id = $1",
      [stale.approvalId],
    );
    const fresh = await propose({ kind: "route.update", routeId: s.routes.spain, patch: { payByDay: 24 } });
    const status = async (approvalId: string) =>
      (
        await rows("select status, decided_at from app.hr_proposals where approval_request_id = $1", [
          approvalId,
        ])
      )[0]!;
    expect(await status(stale.approvalId)).toMatchObject({ status: "gone" });
    expect((await status(stale.approvalId)).decided_at).not.toBeNull();
    expect(await status(fresh.approvalId)).toMatchObject({ status: "pending", decided_at: null });
  });
});
