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

/**
 * 07.21-09 (HRO-03; D-04, D-06, D-24, D-28, PD-09, PD-10, PD-17; ADR-0056): recipients confirm what they received.
 * When an operator marks a payout paid and its person has an account, the platform (as the HR agent, no model turn)
 * asks the recipient ONCE in their 1:1 DM with the HR agent: "Did you receive …?" Yes / There is a problem. Only the
 * recipient answers. Real PostgreSQL + pg-boss; every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let agentId: string;
let lina: TestClient;
let linaId: string;
let omar: TestClient;
let omarId: string;
let xavi: TestClient;
const ids: Record<string, string> = {};

const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0]!;
const drainReceipts = () => stack.built.core.jobs.drain("hr.receipt_notify");
const audits = async (action: string) =>
  (
    await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
      [orgId, action],
    )
  ).map((r) => r.metadata as Json);
const monthOf = (period: string) =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [orgId, period]);
const payoutOf = (monthId: string, personId: string) =>
  one("select * from app.hr_payouts where month_id = $1 and person_id = $2 and status <> 'void'", [
    monthId,
    personId,
  ]);
const payoutById = (id: string) => one("select * from app.hr_payouts where id = $1", [id]);
const request = (id: string) => one("select * from app.approval_requests where id = $1", [id]);
const decide = (
  as: TestClient,
  approvalId: string,
  outcome: "approved" | "denied" = "approved",
  note?: string,
) =>
  request(approvalId).then((r) =>
    post(as, `/approvals/${approvalId}/decision`, {
      outcome,
      actionHash: r.action_hash,
      ...(note === undefined ? {} : { note }),
    }),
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

/** The 1:1 DM of a member with the HR agent, or undefined. */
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

const messagesIn = (conversationId: string) =>
  rows("select id, body from app.messages where conversation_id = $1 order by created_at, id", [
    conversationId,
  ]);

const receiptRequests = (payoutId: string) =>
  rows("select * from app.approval_requests where kind = 'hr.payout_receipt' and resource_id = $1", [
    payoutId,
  ]);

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
    orgName: "Fictional Receipts",
  }));
  ({ client: lina, userId: linaId } = await addMember(stack, admin, "Lina Sol"));
  ({ client: omar, userId: omarId } = await addMember(stack, admin, "Omar Reed"));
  ({ client: xavi } = await addMember(stack, admin, "Xavi Mont"));
  agentId = (await setupHr(admin)).agentId as string;

  ids.route = (
    await addRoute(admin, { name: "Direct USD", payCurrency: "USD", payerUserId: adminId, payByDay: 28 })
  ).id as string;
  const person = async (key: string, displayName: string, amountMinor: number, userId?: string) => {
    ids[key] = (
      await addPerson(admin, { displayName, startDate: "2032-01-01", ...(userId ? { userId } : {}) })
    ).id as string;
    await addTerms(admin, ids[key]!, {
      effectiveFrom: "2032-01-01",
      amountMinor,
      currency: "USD",
      routeId: ids.route,
    });
  };
  await person("lina", "Lina Sol", 124_000, linaId);
  await person("omar", "Omar Reed", 95_000, omarId);
  // An external without an account (D-06): never asked anything.
  await person("kai", "Kai Dunn", 70_000);
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a payout marked paid asks its recipient, and Yes records the receipt", () => {
  let jan: Json;
  let linaPayout: Json;
  let cardId: string;

  it("marking Lina's payout paid queues ONE ask; the job posts one card in Lina's DM with the HR agent", async () => {
    jan = await buildAndConfirm("2032-01");
    linaPayout = await payoutOf(jan.id, ids.lina!);
    expect(linaPayout).toMatchObject({ amount_minor: "124000", currency: "USD", status: "pending" });
    expect(linaPayout.receipt_request_id).toBeNull();

    await mark(admin, linaPayout.request_id);
    expect(await drainReceipts()).toBe(1);
    const paid = await payoutById(linaPayout.id);
    expect(paid.status).toBe("paid");
    expect(paid.receipt_request_id).toBeTruthy();
    expect(paid.receipt_status).toBeNull();

    const req = await request(paid.receipt_request_id);
    expect(req).toMatchObject({
      kind: "hr.payout_receipt",
      status: "pending",
      resource_id: linaPayout.id,
      requested_for_user_id: linaId,
    });
    expect(Date.parse(req.expires_at) - Date.parse(req.created_at)).toBeGreaterThan(29 * 86_400_000);
    cardId = req.card_message_id;
    expect(cardId).toBeTruthy();

    const dm = await agentDmOf(linaId);
    expect(dm).toBeTruthy();
    const msg = await one(
      `select m.conversation_id, m.author_kind, m.author_id, c.title, c.actions
         from app.messages m join app.message_cards c on c.message_id = m.id where m.id = $1`,
      [cardId],
    );
    expect(msg).toMatchObject({
      conversation_id: dm,
      author_kind: "agent",
      author_id: agentId,
      title: "Did you receive 1,240.00 USD for January 2032?",
    });
    const card = await lina.request("GET", `/api/v1/cards/${cardId}`);
    expect(card.status, JSON.stringify(card.body)).toBe(200);
    const text = JSON.stringify(card.body);
    expect(text).toContain('"Yes"');
    expect(text).toContain('"There is a problem"');

    // A retried ask posts nothing new.
    const core = stack.built.core;
    await core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      core.jobs.sendInTx(tx, "hr.receipt_notify", {
        organizationId: orgId,
        step: "ask",
        payoutId: linaPayout.id,
      }),
    );
    expect(await drainReceipts()).toBe(1);
    expect(await receiptRequests(linaPayout.id)).toHaveLength(1);
    expect(await messagesIn(dm!)).toHaveLength(1);
  });

  it("only Lina decides it: the operator and another member cannot; her Yes records received, and it is final", async () => {
    const req = await request(
      linaPayout.receipt_request_id ?? (await payoutById(linaPayout.id)).receipt_request_id,
    );
    // The request is hidden from everyone but its recipient (ADR-0023: not visible → 404).
    expect((await decide(admin, req.id)).status).toBe(404);
    expect((await decide(xavi, req.id)).status).toBe(404);
    expect((await payoutById(linaPayout.id)).receipt_status).toBeNull();

    const res = await decide(lina, req.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as Json).status).toBe("applied");
    const after = await payoutById(linaPayout.id);
    expect(after.receipt_status).toBe("received");
    expect(after.received_at).not.toBeNull();
    expect(await audits("hr.receipt_recorded")).toEqual([{ payoutId: linaPayout.id, outcome: "received" }]);
  });

  it("Kai has no account: marking him paid asks nothing (D-06); Omar is asked", async () => {
    const before = await rows("select id from app.messages where organization_id = $1", [orgId]);
    const kai = await payoutOf(jan.id, ids.kai!);
    await mark(admin, kai.request_id);
    // The operator cannot read whether a person has an account, so the user-less job decides and posts nothing.
    expect(await drainReceipts()).toBe(1);
    const kaiAfter = await payoutById(kai.id);
    expect(kaiAfter.status).toBe("paid");
    expect(kaiAfter.receipt_request_id).toBeNull();
    expect(await receiptRequests(kai.id)).toHaveLength(0);
    expect(await rows("select id from app.messages where organization_id = $1", [orgId])).toHaveLength(
      before.length,
    );

    const omarPayout = await payoutOf(jan.id, ids.omar!);
    await mark(admin, omarPayout.request_id);
    expect(await drainReceipts()).toBe(1);
    expect((await payoutById(omarPayout.id)).receipt_request_id).toBeTruthy();
    expect(await agentDmOf(omarId)).toBeTruthy();
    void omar;
  });
});
