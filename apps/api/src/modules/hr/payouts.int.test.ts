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
import { quoteLabel } from "./fx-store";
import { createHrCards } from "./hr-cards";

/**
 * 07.19-14 (HRC-07, HRC-06; D-05, D-26, D-35, D-39, PD-09, PD-10, PD-14 … PD-16; ADR-0054): after Confirm, the money
 * moves. Every payout and every funding step has its own mark request (no card of its own); the platform, as the HR
 * agent and with no model turn, posts ONE `hr` card per route step in the operator's DM; each row is marked through the
 * approval decision route by its operator only; the month goes `paying` at the first mark and `closed` when everyone
 * is paid. The funding (payer → intermediary, aggregate EUR) and the payouts (intermediary → each person, USD) are
 * separate rows, separate sentences and separate cards. Real PostgreSQL + pg-boss; FX from the fake source; every name
 * and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const RATE_DATE = Date.parse("2026-12-24T08:00:00Z");

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let agentId: string;
let payer: TestClient;
let payerId: string;
let relay: TestClient;
let relayId: string;
let member: TestClient;
let memberId: string;
const ids: Record<string, string> = {};

const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0]!;
const drainNotify = () => stack.built.core.jobs.drain("hr.notify");
const audits = async (action: string) =>
  (
    await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
      [orgId, action],
    )
  ).map((r) => r.metadata as Json);
const monthOf = (period: string) =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [orgId, period]);
const payoutsOf = (monthId: string) =>
  rows("select * from app.hr_payouts where month_id = $1 and status <> 'void' order by payee_label", [
    monthId,
  ]);
const fundingOf = (monthId: string) =>
  one("select * from app.hr_fundings where month_id = $1 and status <> 'void'", [monthId]);
const request = (id: string) => one("select * from app.approval_requests where id = $1", [id]);
const message = (id: string) =>
  one(
    `select m.id, m.body, m.conversation_id, m.author_kind, m.author_id, c.kind as card_kind, c.platform_owned,
            c.version, c.status as card_status, c.fields
       from app.messages m join app.message_cards c on c.message_id = m.id where m.id = $1`,
    [id],
  );
const cardAs = async (as: TestClient, messageId: string): Promise<Json> => {
  const res = await get(as, `/cards/${messageId}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Json;
};
const decide = (as: TestClient, approvalId: string, outcome: "approved" | "denied" = "approved") =>
  request(approvalId).then((r) =>
    post(as, `/approvals/${approvalId}/decision`, { outcome, actionHash: r.action_hash }),
  );
const mark = async (as: TestClient, approvalId: string) => {
  const res = await decide(as, approvalId);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect((res.body as Json).status).toBe("applied");
};

/** Build now → the job → Confirm through the approvals route; returns the month row. */
async function buildAndConfirm(period: string): Promise<Json> {
  const built = await post(admin, "/hr/months/build", { period });
  expect(built.status, JSON.stringify(built.body)).toBe(202);
  expect(await stack.built.core.jobs.drain("hr.month_build")).toBe(1);
  const m = await monthOf(period);
  expect(m.status).toBe("proposed");
  const res = await decide(admin, m.approval_request_id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect((res.body as Json).status).toBe("applied");
  return monthOf(period);
}

/** The DM of a member with the HR agent, or undefined. */
const agentDmOf = async (userId: string) =>
  (
    await rows(
      `select c.id from app.conversations c
         join app.conversation_members a on a.conversation_id = c.id and a.member_kind = 'agent' and a.member_id = $1
         join app.conversation_members u on u.conversation_id = c.id and u.member_kind = 'user' and u.member_id = $2
        where c.kind = 'dm'`,
      [agentId, userId],
    )
  )[0]?.id as string | undefined;

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin, organizationId: orgId } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  ({ client: payer, userId: payerId } = await addMember(stack, admin, "Avery Payer"));
  ({ client: relay, userId: relayId } = await addMember(stack, admin, "Iris Relay"));
  ({ client: member, userId: memberId } = await addMember(stack, admin, "Milo Brand"));
  agentId = (await setupHr(admin)).agentId as string;
  await controlFakeFx(stack, { reset: true, rateDate: RATE_DATE, airwallexRate: 1.087015 });

  ids.direct = (await addRoute(admin, { name: "Spain direct", payerUserId: payerId, payByDay: 28 }))
    .id as string;
  ids.provider = (
    await addRoute(admin, {
      name: "Provider",
      kind: "via_intermediary",
      payCurrency: "USD",
      fundingCurrency: "EUR",
      fxSource: "airwallex",
      commissionPercent: "0.5",
      payerUserId: payerId,
      intermediaryUserId: relayId,
      payByDay: 28,
    })
  ).id as string;
  const person = async (
    key: string,
    displayName: string,
    from: string,
    amountMinor: number,
    route: string,
  ) => {
    ids[key] = (await addPerson(admin, { displayName, startDate: from })).id as string;
    await addTerms(admin, ids[key]!, {
      effectiveFrom: from,
      amountMinor,
      currency: route === ids.provider ? "USD" : "EUR",
      routeId: route,
    });
  };
  // Spain direct from December 2026; the provider's people from January 2027.
  await person("s1", "Sara Llull", "2026-01-01", 154_000, ids.direct);
  await person("s2", "Saul Ibarra", "2026-01-01", 90_000, ids.direct);
  await person("l1", "Lena Ortiz", "2027-01-01", 124_000, ids.provider);
  await person("l2", "Luca Moreno", "2027-01-01", 702_450, ids.provider);
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a direct route: the payer gets one card with a Paid button per person, and paying everyone closes the month", () => {
  let month: Json;
  let cardId: string;

  it("Confirm opens one payout per person, each with its own pending hr.payout_mark request and no card of its own", async () => {
    month = await buildAndConfirm("2026-12");
    expect(month.status).toBe("confirmed");
    const payouts = await payoutsOf(month.id);
    expect(
      payouts.map((p) => [p.payee_label, p.amount_minor, p.currency, p.status, p.operator_user_id]),
    ).toEqual([
      ["Sara Llull", "154000", "EUR", "pending", payerId],
      ["Saul Ibarra", "90000", "EUR", "pending", payerId],
    ]);
    for (const p of payouts) {
      const r = await request(p.request_id);
      expect(r).toMatchObject({
        kind: "hr.payout_mark",
        status: "pending",
        resource_id: p.id,
        card_message_id: null,
      });
      // 60 days to mark it.
      expect(Date.parse(r.expires_at) - Date.parse(r.created_at)).toBeGreaterThan(59 * 86_400_000);
    }
    expect(await rows("select id from app.hr_fundings where month_id = $1", [month.id])).toHaveLength(0);
  });

  it("the platform posts ONE message as the HR agent in the payer's DM: whom to pay, by when, and a step card", async () => {
    expect(await drainNotify()).toBe(1);
    const payouts = await payoutsOf(month.id);
    cardId = payouts[0]!.card_message_id;
    expect(cardId).toBeTruthy();
    expect(payouts[1]!.card_message_id).toBe(cardId);
    const msg = await message(cardId);
    expect(msg.conversation_id).toBe(await agentDmOf(payerId));
    expect(msg).toMatchObject({
      author_kind: "agent",
      author_id: agentId,
      card_kind: "hr",
      platform_owned: true,
    });
    expect(msg.body).toBe(
      "Please pay the December 2026 pay run by the 28th: Sara Llull 1,540.00 EUR, Saul Ibarra 900.00 EUR. " +
        "Mark each one paid below.",
    );
    expect(msg.fields).toEqual([{ label: "Payouts", value: "2 people: 2,440.00 EUR" }]);

    const card = await cardAs(payer, cardId);
    expect(card.kind).toBe("hr");
    expect(card.hr).toMatchObject({
      monthId: month.id,
      period: "2026-12",
      routeName: "Spain direct",
      done: 0,
      total: 2,
      canMark: true,
      panelRoute: "/hr/payouts?period=2026-12",
    });
    expect(card.hr.rows).toEqual(
      payouts.map((p) => ({
        kind: "payout",
        id: p.id,
        label: p.payee_label,
        amountText: p.payee_label === "Sara Llull" ? "1,540.00 EUR" : "900.00 EUR",
        status: "pending",
        approvalId: p.request_id,
        actionHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      })),
    );
    // A retried job posts nothing new.
    const core = stack.built.core;
    await core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      core.jobs.sendInTx(tx, "hr.notify", {
        organizationId: orgId,
        monthId: month.id,
        routeId: ids.direct!,
        step: "payouts_direct",
        questionId: null,
      }),
    );
    await drainNotify();
    expect(
      await rows("select id from app.messages where conversation_id = $1", [msg.conversation_id]),
    ).toHaveLength(1);
  });

  it("nobody but the payout's operator may mark it or is offered the button", async () => {
    const [p] = await payoutsOf(month.id);
    expect((await decide(member, p!.request_id)).status).toBe(404);
    // A manager follows the money; marking it is the operator's.
    expect((await decide(admin, p!.request_id)).status).toBe(404);
    expect((await get(member, `/cards/${cardId}`)).status).toBe(404);
    const core = stack.built.core;
    const cards = createHrCards();
    const asMember = await core.db.withTenant({ organizationId: orgId, userId: memberId }, async (tx) => ({
      links: await cards.linkOf(tx, [cardId]),
      mark: await cards.canMark(tx, [cardId], memberId),
    }));
    expect(asMember.links.size).toBe(0);
    expect(asMember.mark.size).toBe(0);
    const asRelay = await core.db.withTenant({ organizationId: orgId, userId: relayId }, (tx) =>
      cards.canMark(tx, [cardId], relayId),
    );
    expect(asRelay.size).toBe(0);
    expect((await payoutsOf(month.id)).every((x) => x.status === "pending")).toBe(true);
  });

  it("each Paid is the approval decision: paying the first moves the month to paying, the last closes it", async () => {
    const [p1, p2] = await payoutsOf(month.id);
    const before = (await message(cardId)).version;
    await mark(payer, p1!.request_id);
    const after1 = await one("select * from app.hr_payouts where id = $1", [p1!.id]);
    expect(after1).toMatchObject({ status: "paid", paid_by: payerId });
    expect(after1.paid_at).not.toBeNull();
    expect((await monthOf("2026-12")).status).toBe("paying");
    expect((await message(cardId)).version).toBeGreaterThan(before);
    let card = await cardAs(payer, cardId);
    expect(card.hr.rows.map((r: Json) => [r.id, r.status, r.approvalId])).toEqual([
      [p1!.id, "done", null],
      [p2!.id, "pending", p2!.request_id],
    ]);
    expect(card.hr).toMatchObject({ done: 1, total: 2, canMark: true });
    // A decided mark cannot be decided again.
    expect((await decide(payer, p1!.request_id)).status).toBe(409);

    await mark(payer, p2!.request_id);
    const closed = await monthOf("2026-12");
    expect(closed.status).toBe("closed");
    expect(closed.closed_at).not.toBeNull();
    card = await cardAs(payer, cardId);
    expect(card.status).toBe("succeeded");
    expect(card.hr).toMatchObject({ done: 2, total: 2, canMark: false });

    const marked = await audits("hr.payout_marked");
    expect(marked.map((a) => a.payoutId)).toEqual([p1!.id, p2!.id]);
    expect(marked[1]).toMatchObject({ monthId: month.id, routeId: ids.direct, monthStatus: "closed" });
    const text = JSON.stringify(marked);
    for (const leak of ["Sara", "Saul", "154000", "1,540.00", "90000"]) expect(text).not.toContain(leak);
  });
});

describe("a provider route: the payer funds the intermediary, who confirms receipt and pays each person", () => {
  let month: Json;
  let sendCardId: string;
  let relayCardId: string;

  it("Confirm opens ONE aggregate EUR funding (payer → intermediary) apart from the USD payouts (intermediary → people)", async () => {
    month = await buildAndConfirm("2027-01");
    const funding = await fundingOf(month.id);
    expect(funding).toMatchObject({
      route_id: ids.provider,
      payer_user_id: payerId,
      intermediary_user_id: relayId,
      currency: "EUR",
      counter_value_minor: "760293",
      commission_minor: "3801",
      total_minor: "764094",
      status: "pending",
      confirmation_seq: 1,
    });
    expect(funding.fx_rate_id).toBe(month.snapshot.quotes[0].id);
    expect(await request(funding.send_request_id)).toMatchObject({
      kind: "hr.funding_mark",
      status: "pending",
    });
    expect(funding.receive_request_id).toBeNull();
    const provider = (await payoutsOf(month.id)).filter((p) => p.route_id === ids.provider);
    expect(provider.map((p) => [p.payee_label, p.amount_minor, p.currency, p.operator_user_id])).toEqual([
      ["Lena Ortiz", "124000", "USD", relayId],
      ["Luca Moreno", "702450", "USD", relayId],
    ]);
  });

  it("the payer is told what to send, the counter-value, rate and commission; the intermediary nothing yet", async () => {
    expect(await drainNotify()).toBe(2);
    const funding = await fundingOf(month.id);
    sendCardId = funding.send_card_message_id;
    const msg = await message(sendCardId);
    expect(msg.conversation_id).toBe(await agentDmOf(payerId));
    const label = month.snapshot.quotes[0].label as string;
    const when = label.slice(label.indexOf(", ") + 2);
    expect(msg.body).toBe(
      "Please send 7,640.94 EUR to Iris Relay for the January 2027 pay run: 7,602.93 EUR counter-value of " +
        `8,264.50 USD at the Airwallex rate 1.087015 (${when}), plus 38.01 EUR commission (0.5 %). Mark it sent below.`,
    );
    expect(msg.fields).toEqual([
      { label: "Funding", value: "7,640.94 EUR to Iris Relay" },
      { label: "Payouts", value: "Iris Relay pays 2 people: 8,264.50 USD" },
    ]);
    const card = await cardAs(payer, sendCardId);
    expect(card.hr.rows).toEqual([
      {
        kind: "funding_send",
        id: funding.id,
        label: "Funding to Iris Relay",
        amountText: "7,640.94 EUR",
        status: "pending",
        approvalId: funding.send_request_id,
        actionHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
    expect(card.hr.canMark).toBe(true);
    expect(await agentDmOf(relayId)).toBeUndefined();
  });

  it("only the payer marks it sent; then the intermediary reads what arrived and whom to pay, in separate rows", async () => {
    const funding = await fundingOf(month.id);
    expect((await decide(relay, funding.send_request_id)).status).toBe(404);
    await mark(payer, funding.send_request_id);
    const sent = await fundingOf(month.id);
    expect(sent).toMatchObject({ status: "sent", sent_by: payerId });
    expect(sent.receive_request_id).not.toBeNull();
    expect((await monthOf("2027-01")).status).toBe("paying");
    expect((await cardAs(payer, sendCardId)).hr.rows[0].status).toBe("done");

    expect(await drainNotify()).toBe(1);
    relayCardId = (await fundingOf(month.id)).receive_card_message_id;
    const msg = await message(relayCardId);
    expect(msg.conversation_id).toBe(await agentDmOf(relayId));
    expect(msg.body).toBe(
      "Avery Payer sent you 7,640.94 EUR for January 2027. Please confirm you received it, then send: " +
        "Lena Ortiz 1,240.00 USD, Luca Moreno 7,024.50 USD. Mark each one paid below.",
    );
    expect(msg.fields).toEqual([
      { label: "Funding", value: "7,640.94 EUR from Avery Payer" },
      { label: "Payouts", value: "2 people: 8,264.50 USD" },
    ]);
    const card = await cardAs(relay, relayCardId);
    expect(card.hr.rows.map((r: Json) => [r.kind, r.label, r.amountText, r.status])).toEqual([
      ["funding_receive", "Funding from Avery Payer", "7,640.94 EUR", "pending"],
      ["payout", "Lena Ortiz", "1,240.00 USD", "pending"],
      ["payout", "Luca Moreno", "7,024.50 USD", "pending"],
    ]);
    expect(card.hr.rows[0].approvalId).toBe(sent.receive_request_id);
    expect(card.hr.canMark).toBe(true);
    // The payer may not confirm receipt nor pay the intermediary's people.
    expect((await decide(payer, sent.receive_request_id)).status).toBe(404);
  });

  it("There is a problem: the row is problem with the note, the mark re-opens, and it can still be paid", async () => {
    const [l1] = (await payoutsOf(month.id)).filter((p) => p.route_id === ids.provider);
    const note = "The bank asked for the payee's new account number";
    // The payer of a via route does not read the intermediary's payouts (RLS): 404, like a missing one.
    expect((await post(payer, `/hr/payouts/${l1!.id}/problem`, { note })).status).toBe(404);
    expect((await post(member, `/hr/payouts/${l1!.id}/problem`, { note })).status).toBe(404);
    const res = await post(relay, `/hr/payouts/${l1!.id}/problem`, { note });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    expect(body).toMatchObject({ id: l1!.id, status: "problem" });
    expect(body.approvalId).not.toBe(l1!.request_id);
    expect(await request(l1!.request_id)).toMatchObject({ status: "denied", decision_note: note });
    const after = await one("select * from app.hr_payouts where id = $1", [l1!.id]);
    expect(after).toMatchObject({ status: "problem", problem_note: note, request_id: body.approvalId });
    expect(await request(body.approvalId)).toMatchObject({ kind: "hr.payout_mark", status: "pending" });
    const row = (await cardAs(relay, relayCardId)).hr.rows.find((r: Json) => r.id === l1!.id);
    expect(row).toMatchObject({ status: "problem", approvalId: body.approvalId });
    const [problem] = await audits("hr.payout_problem");
    expect(problem).toMatchObject({ payoutId: l1!.id, approvalId: body.approvalId });
    expect(JSON.stringify(problem)).not.toContain("account");

    // Receipt, then each payout, then the payer's direct payouts: the month closes.
    const funding = await fundingOf(month.id);
    await mark(relay, funding.receive_request_id);
    expect(await fundingOf(month.id)).toMatchObject({
      status: "received",
      received_by: relayId,
      received_minor: "764094",
    });
    for (const p of await payoutsOf(month.id)) {
      if (p.route_id === ids.provider) await mark(relay, p.request_id);
    }
    expect((await monthOf("2027-01")).status).toBe("paying");
    for (const p of await payoutsOf(month.id)) {
      if (p.route_id === ids.direct) await mark(payer, p.request_id);
    }
    expect((await monthOf("2027-01")).status).toBe("closed");
    const funded = await audits("hr.funding_marked");
    expect(funded.map((a) => a.stage)).toEqual(["send", "receive"]);
    expect(JSON.stringify(funded)).not.toContain("764094");
  });
});

describe("a month confirmed without a rate funds the route once a manager enters it", () => {
  let month: Json;

  it("Confirm keeps the funding awaiting_rate with no amounts, no send request and no payer instruction", async () => {
    await controlFakeFx(stack, { fail: "airwallex" });
    month = await buildAndConfirm("2027-02");
    const funding = await fundingOf(month.id);
    expect(funding).toMatchObject({
      status: "awaiting_rate",
      currency: "EUR",
      counter_value_minor: null,
      total_minor: null,
      send_request_id: null,
      fx_rate_id: null,
    });
    expect(await drainNotify()).toBe(1);
    const dm = await agentDmOf(payerId);
    const sends = await rows("select body from app.messages where conversation_id = $1 and body like $2", [
      dm,
      "Please send%February 2027%",
    ]);
    expect(sends).toHaveLength(0);
  });

  it("a manager's manual rate computes the funding from the snapshot, opens the send mark and tells the payer", async () => {
    const res = await post(admin, "/hr/fx/manual", {
      base: "EUR",
      quote: "USD",
      rate: "1.09",
      rateAt: "2027-02-24T08:00:00Z",
      evidenceUrl: "https://example.test/rates/eurusd",
      routeId: ids.provider,
      period: "2027-02",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rateId = (res.body as Json).rate.id;
    const funding = await fundingOf(month.id);
    expect(funding).toMatchObject({
      status: "pending",
      counter_value_minor: "758211",
      commission_minor: "3791",
      total_minor: "762002",
      fx_rate_id: rateId,
    });
    expect(await request(funding.send_request_id)).toMatchObject({
      kind: "hr.funding_mark",
      status: "pending",
    });
    expect(await drainNotify()).toBe(1);
    const msg = await message((await fundingOf(month.id)).send_card_message_id);
    const [settings] = await rows("select time_zone from app.hr_settings where organization_id = $1", [
      orgId,
    ]);
    const label = quoteLabel("manual", new Date("2027-02-24T08:00:00Z"), settings!.time_zone);
    expect(msg.body).toBe(
      "Please send 7,620.02 EUR to Iris Relay for the February 2027 pay run: 7,582.11 EUR counter-value of " +
        `8,264.50 USD at the manual rate 1.09 (${label.slice(label.indexOf(", ") + 2)}), plus 37.91 EUR commission ` +
        "(0.5 %). Mark it sent below.",
    );
  });

  it("the payer reports a problem on the funding; the send mark re-opens and the payer can still send it", async () => {
    const funding = await fundingOf(month.id);
    expect((await post(relay, `/hr/fundings/${funding.id}/problem`, { note: "Not yet" })).status).toBe(403);
    const res = await post(payer, `/hr/fundings/${funding.id}/problem`, { note: "The transfer bounced" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await fundingOf(month.id);
    expect(after).toMatchObject({ status: "problem", problem_note: "The transfer bounced" });
    expect(after.send_request_id).toBe((res.body as Json).approvalId);
    expect(await request(funding.send_request_id)).toMatchObject({ status: "denied" });
    expect((await audits("hr.funding_problem"))[0]).toMatchObject({ fundingId: funding.id, stage: "send" });
    await mark(payer, after.send_request_id);
    expect(await fundingOf(month.id)).toMatchObject({ status: "sent" });
  });
});
