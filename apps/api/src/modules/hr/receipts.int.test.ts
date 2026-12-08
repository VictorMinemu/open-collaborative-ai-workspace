import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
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
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { hrApprovals } from "./payouts";

/**
 * 07.21-09 (HRO-03; D-04, D-06, D-24, D-28, PD-09, PD-10, PD-17; ADR-0056): recipients confirm what they received.
 * When an operator marks a payout paid and its person has an account, the platform (as the HR agent, no model turn)
 * asks the recipient ONCE in their 1:1 DM with the HR agent: "Did you receive …?" Yes / There is a problem. Only the
 * recipient answers. Real PostgreSQL + pg-boss; every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let storage: TestStorage;
let noor: TestClient;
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
  storage = await startTestStorage();
  try {
    stack = await startHrStack({ ...storage.env });
  } catch (err) {
    await storage.stop();
    throw err;
  }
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
  // A second manager: the managers' conversation is then the group of both with the HR agent.
  ({ client: noor } = await addMember(stack, admin, "Noor Vale", "admin"));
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
  await storage?.stop();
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
  });
});

const pngBytes = () =>
  sharp({ create: { width: 32, height: 24, channels: 3, background: "#3a6" } })
    .png()
    .toBuffer();

/** `GET /hr/payouts/:id/receipt-image` as `who`, raw (headers and bytes). */
const image = (who: TestClient, payoutId: string) =>
  fetch(`${stack.baseUrl}/api/v1/hr/payouts/${payoutId}/receipt-image`, {
    headers: { origin: WEB_ORIGIN, cookie: who.cookieHeader },
  });

const answer = (who: TestClient, payoutId: string, body: Json) =>
  post(who, `/hr/payouts/${payoutId}/receipt`, body);

const SENTENCE =
  "Lina Sol reports a problem with the February 2032 payment (1,240.00 USD). Open My payouts to see it.";

const problemQuestions = () =>
  rows("select * from app.hr_questions where organization_id = $1 and kind = 'receipt_problem'", [orgId]);

describe("a problem asks the operator and tells the managers; the panel answers the same request", () => {
  let feb: Json;
  let p: Json;
  let png: Uint8Array;
  let imageId: string;

  it("the panel refuses a payout that is not paid yet (409 not_paid) and anyone but the recipient (404)", async () => {
    feb = await buildAndConfirm("2032-02");
    p = await payoutOf(feb.id, ids.lina!);
    const early = await answer(lina, p.id, { outcome: "received" });
    expect(early.status, JSON.stringify(early.body)).toBe(409);
    expect((early.body as Json).error.code).toBe("not_paid");
    await mark(admin, p.request_id);
    expect(await drainReceipts()).toBe(1);
    p = await payoutById(p.id);
    expect(p.receipt_request_id).toBeTruthy();
    for (const who of [xavi, admin, noor]) {
      expect((await answer(who, p.id, { outcome: "received" })).status).toBe(404);
    }
    expect((await payoutById(p.id)).receipt_status).toBeNull();
  });

  it("There is a problem records the note privately; the operator gets ONE question and the managers a notice", async () => {
    const res = await decide(lina, p.receipt_request_id, "denied", "Only 1,100 arrived");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as Json).status).toBe("denied");
    const after = await payoutById(p.id);
    expect(after).toMatchObject({ receipt_status: "problem", received_note: "Only 1,100 arrived" });
    expect(after.received_at).toBeNull();
    expect((await audits("hr.receipt_recorded")).at(-1)).toEqual({ payoutId: p.id, outcome: "problem" });

    expect(await drainReceipts()).toBe(1);
    const questions = await problemQuestions();
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      ref: p.id,
      status: "open",
      target_user_id: adminId,
      person_id: ids.lina,
      route_id: ids.route,
      month_id: feb.id,
    });
    const adminDm = await agentDmOf(adminId);
    expect((await messagesIn(adminDm!)).map((m) => m.body)).toContain(SENTENCE);
    const toManagers = await rows(
      `select m.body from app.messages m join app.conversations c on c.id = m.conversation_id
        where m.organization_id = $1 and c.kind = 'group' and m.body = $2`,
      [orgId, SENTENCE],
    );
    expect(toManagers).toHaveLength(1);
    // The recipient's words never enter a message body or the audit.
    expect(
      await rows("select id from app.messages where organization_id = $1 and body like '%1,100 arrived%'", [
        orgId,
      ]),
    ).toHaveLength(0);
    const audit = await rows("select metadata from app.audit_events where organization_id = $1", [orgId]);
    expect(JSON.stringify(audit)).not.toContain("1,100 arrived");
    // A rerun opens nothing new and posts nothing new.
    const core = stack.built.core;
    await core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      core.jobs.sendInTx(tx, "hr.receipt_notify", { organizationId: orgId, step: "problem", payoutId: p.id }),
    );
    expect(await drainReceipts()).toBe(1);
    expect(await problemQuestions()).toHaveLength(1);
    expect(
      await rows("select id from app.messages where organization_id = $1 and body = $2", [orgId, SENTENCE]),
    ).toHaveLength(2);
  });

  it("the panel adds an image of Lina's own upload; anything else is bad_attachment", async () => {
    png = await pngBytes();
    const linaDm = (await agentDmOf(linaId))!;
    imageId = await uploadAttachment(lina, linaDm, { name: "transfer.png", type: "image/png", bytes: png });
    const text = await uploadAttachment(lina, linaDm, {
      name: "note.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("a fictional note"),
    });
    const adminDm = (await agentDmOf(adminId))!;
    const adaImage = await uploadAttachment(admin, adminDm, {
      name: "other.png",
      type: "image/png",
      bytes: png,
    });
    // Review WR-09: an own image upload that was purged is no longer an image to attach.
    const purged = await uploadAttachment(lina, linaDm, { name: "gone.png", type: "image/png", bytes: png });
    await su.query("update app.attachments set purged_at = now() where id = $1", [purged]);
    for (const attachmentId of [text, adaImage, purged, "00000000-0000-4000-8000-000000000000"]) {
      const bad = await answer(lina, p.id, { outcome: "problem", note: "See the image", attachmentId });
      expect(bad.status, JSON.stringify(bad.body)).toBe(400);
      expect((bad.body as Json).error.code).toBe("bad_attachment");
    }
    const ok = await answer(lina, p.id, { outcome: "problem", note: "See the image", attachmentId: imageId });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await payoutById(p.id)).toMatchObject({
      receipt_status: "problem",
      received_note: "See the image",
      receipt_attachment_id: imageId,
    });
    expect(await drainReceipts()).toBe(1);
    expect(await problemQuestions()).toHaveLength(1);
  });

  it("the recipient's note reaches the managers and the operator only (07.21-15)", async () => {
    const [route] = (await progressOf("2032-02")).routes as Json[];
    const byId = new Map((route!.payouts as Json[]).map((x) => [x.id, x]));
    expect(byId.get(p.id)).toMatchObject({
      receiptStatus: "problem",
      receiptNote: "See the image",
      hasReceiptImage: true,
    });
    const omarFeb = await payoutOf(feb.id, ids.omar!);
    expect(byId.get(omarFeb.id)).toMatchObject({ receiptNote: null });
    // Ada pays the route: her own list (the operator's) carries the note too.
    const mine = await admin.request("GET", "/api/v1/hr/payouts/mine");
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    const operated = ((mine.body as Json).steps as Json[]).flatMap((s) => s.payouts as Json[]);
    expect(operated.find((x) => x.id === p.id)).toMatchObject({ receiptNote: "See the image" });
    // Anyone else: no step to read, Month progress refused, and the recipient's own My HR has no note field.
    const other = await xavi.request("GET", "/api/v1/hr/payouts/mine");
    expect((other.body as Json).steps).toEqual([]);
    expect((await xavi.request("GET", "/api/v1/hr/months/2032-02/progress")).status).toBe(403);
    expect(await myPayment(lina, p.id)).not.toHaveProperty("receiptNote");
  });

  it("the image reaches the recipient, the operator and a manager only, never cached", async () => {
    for (const who of [lina, admin, noor]) {
      const res = await image(who, p.id);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(png));
    }
    const other = await image(xavi, p.id);
    expect(other.status).toBe(404);
    await other.body?.cancel();
    // A payout without an image answers 404 too.
    const jan = await monthOf("2032-01");
    const none = await image(admin, (await payoutOf(jan.id, ids.lina!)).id);
    expect(none.status).toBe(404);
    await none.body?.cancel();
    // Review WR-09: once the image is purged (its message deleted and swept), it answers no_image, never the bytes.
    await su.query("update app.attachments set purged_at = now() where id = $1", [imageId]);
    for (const who of [lina, admin]) {
      const gone = await image(who, p.id);
      expect(gone.status).toBe(404);
      expect(((await gone.json()) as Json).error.code).toBe("no_image");
    }
    await su.query("update app.attachments set purged_at = null where id = $1", [imageId]);
  });

  it("a later Yes from the panel turns the problem into received and answers the question; then it is final", async () => {
    const res = await answer(lina, p.id, { outcome: "received" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await payoutById(p.id);
    expect(after.receipt_status).toBe("received");
    expect(after.received_at).not.toBeNull();
    expect(await drainReceipts()).toBe(1);
    const [q] = await problemQuestions();
    expect(q).toMatchObject({ ref: p.id, status: "answered" });
    expect(q!.closed_at).not.toBeNull();
    const again = await answer(lina, p.id, { outcome: "received" });
    expect(again.status).toBe(409);
    expect((again.body as Json).error.code).toBe("already_received");
    const problem = await answer(lina, p.id, { outcome: "problem" });
    expect((problem.body as Json).error.code).toBe("already_received");
  });

  it("the panel decides the same open card request: Omar's Yes there applies it", async () => {
    const op = await payoutOf(feb.id, ids.omar!);
    await mark(admin, op.request_id);
    expect(await drainReceipts()).toBe(1);
    const requestId = (await payoutById(op.id)).receipt_request_id as string;
    expect((await request(requestId)).status).toBe("pending");
    const res = await answer(omar, op.id, { outcome: "received" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await payoutById(op.id)).receipt_status).toBe("received");
    expect(await request(requestId)).toMatchObject({ status: "applied", decided_by: omarId });
  });
});

const progressOf = async (period: string): Promise<Json> => {
  const res = await admin.request("GET", `/api/v1/hr/months/${period}/progress`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Json;
};
const myPayment = async (who: TestClient, payoutId: string): Promise<Json> => {
  const res = await who.request("GET", "/api/v1/hr/me");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ((res.body as Json).payments as Json[]).find((x) => x.payoutId === payoutId)!;
};

describe("the month and My HR say what was received", () => {
  it("Month progress counts received of the paid payouts that can be asked, with each payout's receipt state", async () => {
    const jan = await monthOf("2032-01");
    const [route] = (await progressOf("2032-01")).routes as Json[];
    expect(route).toMatchObject({ routeId: ids.route, done: 3, total: 3, received: { done: 1, total: 2 } });
    const byLabel = new Map((route!.payouts as Json[]).map((x) => [x.payeeLabel, x]));
    expect(byLabel.get("Kai Dunn")).toMatchObject({
      hasAccount: false,
      receiptStatus: null,
      receivedAt: null,
      hasReceiptImage: false,
    });
    const linaJan = await payoutOf(jan.id, ids.lina!);
    expect(byLabel.get("Lina Sol")).toMatchObject({
      id: linaJan.id,
      hasAccount: true,
      receiptStatus: "received",
      receivedAt: new Date(linaJan.received_at).toISOString(),
      hasReceiptImage: false,
    });
    expect(byLabel.get("Omar Reed")).toMatchObject({ hasAccount: true, receiptStatus: null });

    const [febRoute] = (await progressOf("2032-02")).routes as Json[];
    // Kai's February payout is still pending: only paid payouts with an account count.
    expect(febRoute).toMatchObject({ done: 2, total: 3, received: { done: 2, total: 2 } });
    const febLina = (febRoute!.payouts as Json[]).find((x) => x.payeeLabel === "Lina Sol");
    expect(febLina).toMatchObject({ receiptStatus: "received", hasReceiptImage: true });
  });

  it("My HR shows each own payment's receipt state and whether it can be answered now", async () => {
    const jan = await monthOf("2032-01");
    const feb = await monthOf("2032-02");
    expect(await myPayment(lina, (await payoutOf(jan.id, ids.lina!)).id)).toMatchObject({
      receiptStatus: "received",
      canAnswer: false,
    });
    expect(await myPayment(omar, (await payoutOf(jan.id, ids.omar!)).id)).toMatchObject({
      status: "paid",
      receiptStatus: null,
      receivedAt: null,
      canAnswer: true,
    });
    expect(await myPayment(omar, (await payoutOf(feb.id, ids.omar!)).id)).toMatchObject({
      receiptStatus: "received",
      canAnswer: false,
    });
  });

  it("a month nobody answered reads received 0 of n; a problem can still be answered; a void payout's question goes", async () => {
    const mar = await buildAndConfirm("2032-03");
    const linaMar = await payoutOf(mar.id, ids.lina!);
    const omarMar = await payoutOf(mar.id, ids.omar!);
    expect(await myPayment(lina, linaMar.id)).toMatchObject({ status: "pending", canAnswer: false });
    await mark(admin, linaMar.request_id);
    await mark(admin, omarMar.request_id);
    expect(await drainReceipts()).toBe(2);
    expect(((await progressOf("2032-03")).routes as Json[])[0]).toMatchObject({
      received: { done: 0, total: 2 },
    });

    const omarReq = (await payoutById(omarMar.id)).receipt_request_id as string;
    const denied = await decide(omar, omarReq, "denied");
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect(await drainReceipts()).toBe(1);
    expect(await myPayment(omar, omarMar.id)).toMatchObject({ receiptStatus: "problem", canAnswer: true });
    expect(((await progressOf("2032-03")).routes as Json[])[0]).toMatchObject({
      received: { done: 0, total: 2 },
    });

    // A void payout (never through a reopen once paid, so set here) closes its open question as gone.
    const linaReq = (await payoutById(linaMar.id)).receipt_request_id as string;
    expect((await request(linaReq)).status).toBe("pending");
    await su.query("update app.hr_payouts set status = 'void' where id = $1", [linaMar.id]);
    const core = stack.built.core;
    const closed = await core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      hrApprovals(core).closeGone(tx, { ids: [linaReq] }),
    );
    expect(closed).toEqual([linaReq]);
    expect(await request(linaReq)).toMatchObject({ status: "failed", result_code: "payout_void" });
  });
});
