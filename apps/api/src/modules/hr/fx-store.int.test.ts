import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import {
  addMember,
  addPerson,
  addTerms,
  controlFakeFx,
  type HrStack,
  setupHr,
  startHrStack,
} from "../../testing-hr";

/**
 * 07.19-11 (HRC-05; D-07, D-08, PD-03, PD-10, PD-22; ADR-0054): a via-intermediary month reads its FX rate once from
 * the route's source (the fake FX, through the egress guard), stores it with its payload, route and month, freezes it
 * in the snapshot and shows the funding on the card. Real PostgreSQL + pg-boss; every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** The fake's answer time: 24 Dec 2026 09:00 in Europe/Madrid (preset A's time zone). */
const RATE_DATE = Date.parse("2026-12-24T08:00:00Z");
const DECEMBER = "2026-12";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let payer: TestClient;
let payerId: string;
let intermediaryId: string;
let providerId: string;
let decemberId: string;

const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);
const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const monthRow = async (id: string) => (await rows("select * from app.hr_months where id = $1", [id]))[0]!;
const drain = () => stack.built.core.jobs.drain("hr.month_build");
const fxRows = (monthId: string | null = null) =>
  rows(
    `select base, quote, rate, source, rate_at, payload, route_id, month_id, entered_by, evidence_url
       from app.hr_fx_rates where organization_id = $1 and ($2::uuid is null or month_id = $2) order by created_at, id`,
    [orgId, monthId],
  );
/** The fields of the month's current card. */
const cardFields = async (monthId: string): Promise<Array<{ label: string; value: string }>> => {
  const m = await monthRow(monthId);
  const [card] = await rows("select fields from app.message_cards where message_id = $1", [
    m.card_message_id,
  ]);
  return card!.fields;
};
const field = async (monthId: string, label: string) =>
  (await cardFields(monthId)).find((f) => f.label === label)?.value;

async function build(period: string): Promise<string> {
  const res = await post(admin, "/hr/months/build", { period });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  expect(await drain()).toBe(1);
  return (res.body as Json).monthId as string;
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
  ({ client: payer, userId: payerId } = await addMember(stack, admin, "Avery Payer"));
  ({ userId: intermediaryId } = await addMember(stack, admin, "Iris Relay"));
  await setupHr(admin, "A");
  const routes = (await get(admin, "/hr/pay-routes")).body as unknown as Json[];
  providerId = routes.find((r) => r.name === "Provider")!.id;
  const patched = await admin.request("PATCH", `/api/v1/hr/pay-routes/${providerId}`, {
    payerUserId: payerId,
    intermediaryUserId: intermediaryId,
  });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  const person = await addPerson(admin, { displayName: "Lina Vale", startDate: "2026-01-01" });
  await addTerms(admin, person.id as string, {
    effectiveFrom: "2026-01-01",
    amountMinor: 826_450,
    currency: "USD",
    routeId: providerId,
  });
  await controlFakeFx(stack, { reset: true, rateDate: RATE_DATE });
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a via-intermediary month fetches, stores and freezes its rate", () => {
  it("stores the source's rate once with its payload, route and month, and funds the route with it", async () => {
    decemberId = await build(DECEMBER);
    const stored = await fxRows(decemberId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      base: "EUR",
      quote: "USD",
      rate: "1.087015",
      source: "airwallex",
      route_id: providerId,
      month_id: decemberId,
      entered_by: null,
      evidence_url: null,
    });
    expect(new Date(stored[0]!.rate_at).toISOString()).toBe("2026-12-24T08:00:00.000Z");
    expect(JSON.parse(stored[0]!.payload)).toMatchObject({ ccyPair: "EURUSD", rate: 1.087015 });

    const m = await monthRow(decemberId);
    const route = (m.output.routes as Json[]).find((r) => r.routeId === providerId)!;
    expect(route.fundingStatus).toBe("ok");
    expect(route.funding).toMatchObject({
      currency: "EUR",
      counterValueMinor: 760_293,
      commissionMinor: 3_801,
      totalMinor: 764_094,
    });
    expect(await field(decemberId, "Provider")).toBe(
      "8,264.50 USD · fund 7,640.94 EUR (1.087015, Airwallex, 24 Dec 2026 09:00)",
    );

    const audits = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.fx_rate_stored'",
      [orgId],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({
      monthId: decemberId,
      routeId: providerId,
      source: "airwallex",
    });
    expect(JSON.stringify(audits[0]!.metadata)).not.toContain("1.087015");
  });

  it("freezes the quote in the snapshot with its label, so a recompute never needs the clock", async () => {
    const m = await monthRow(decemberId);
    const [stored] = await rows("select id from app.hr_fx_rates where month_id = $1", [decemberId]);
    expect(m.snapshot.quotes).toEqual([
      {
        id: stored!.id,
        base: "EUR",
        quote: "USD",
        rate: "1.087015",
        source: "airwallex",
        rateAt: "2026-12-24T08:00:00.000Z",
        label: "Airwallex, 24 Dec 2026 09:00",
      },
    ]);
    const route = (m.output.routes as Json[]).find((r) => r.routeId === providerId)!;
    expect(route.funding.quoteId).toBe(stored!.id);
  });

  it("a rebuild reuses the month's stored rate even when the source moved", async () => {
    await controlFakeFx(stack, { airwallexRate: 1.2 });
    const before = (await controlFakeFx(stack, {})).requests.length;
    expect(await build(DECEMBER)).toBe(decemberId);
    expect((await monthRow(decemberId)).build_seq).toBe(2);
    expect((await controlFakeFx(stack, {})).requests.length).toBe(before);
    const stored = await fxRows(decemberId);
    expect(stored.map((r) => r.rate)).toEqual(["1.087015"]);
    expect(await field(decemberId, "Provider")).toBe(
      "8,264.50 USD · fund 7,640.94 EUR (1.087015, Airwallex, 24 Dec 2026 09:00)",
    );
    await controlFakeFx(stack, { reset: true, rateDate: RATE_DATE });
  });

  it("a member reads the panel's funding only as a manager; the route there carries the same funding", async () => {
    const view = await get(admin, `/hr/months/${DECEMBER}`);
    expect(view.status).toBe(200);
    const route = ((view.body as Json).routes as Json[]).find((r) => r.routeId === providerId)!;
    expect(route.funding.totalMinor).toBe(764_094);
    expect((await get(payer, `/hr/months/${DECEMBER}`)).status).toBe(403);
  });
});

const ASK_TAIL =
  "Reply with the rate you see and where you saw it, or an HR manager can enter it in the HR panel.";

/** The FX questions of one month, oldest first. */
const questionsFor = (monthId: string) =>
  rows(
    `select kind, target_user_id, asked_by_agent_id, route_id, month_id, status, closed_at, conversation_id,
            message_id, text
       from app.hr_questions where month_id = $1 order by created_at, id`,
    [monthId],
  );
const agentMessages = (conversationId: string) =>
  rows("select id, author_kind, body from app.messages where conversation_id = $1 order by seq", [
    conversationId,
  ]);

describe("no rate is ever guessed: a failing source asks the route's payer once", () => {
  const JANUARY = "2027-01";
  let januaryId: string;

  it("a failing source leaves the funding open, lists it under attention and asks the payer in their DM", async () => {
    await controlFakeFx(stack, { fail: "both", status: 503 });
    januaryId = await build(JANUARY);
    const m = await monthRow(januaryId);
    const route = (m.output.routes as Json[]).find((r) => r.routeId === providerId)!;
    expect(route.fundingStatus).toBe("rate_missing");
    expect(route.funding).toBeNull();
    expect(m.output.anomalies).toContainEqual({ code: "fx_missing", personId: null, routeId: providerId });
    expect(await fxRows(januaryId)).toHaveLength(0);
    expect(await field(januaryId, "Needs attention")).toContain("FX missing: Provider — payer asked");

    const questions = await questionsFor(januaryId);
    expect(questions).toHaveLength(1);
    const q = questions[0]!;
    expect(q).toMatchObject({
      kind: "fx_rate",
      target_user_id: payerId,
      route_id: providerId,
      month_id: januaryId,
      status: "open",
    });
    const sentence = `I could not get the USD → EUR rate from Airwallex for the January 2027 pay run. ${ASK_TAIL}`;
    expect(q.text).toBe(sentence);
    const [conv] = await rows("select kind from app.conversations where id = $1", [q.conversation_id]);
    expect(conv!.kind).toBe("dm");
    const members = await rows(
      "select member_kind, member_id from app.conversation_members where conversation_id = $1 order by member_kind",
      [q.conversation_id],
    );
    expect(members.map((r) => [r.member_kind, r.member_id])).toEqual([
      ["agent", q.asked_by_agent_id],
      ["user", payerId],
    ]);
    const msgs = await agentMessages(q.conversation_id);
    expect(msgs).toEqual([{ id: q.message_id, author_kind: "agent", body: sentence }]);
    const asked = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.fx_rate_asked'",
      [orgId],
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]!.metadata).toMatchObject({ monthId: januaryId, routeId: providerId });
  });

  it("a rebuild does not ask again while the question is open", async () => {
    expect(await build(JANUARY)).toBe(januaryId);
    expect((await monthRow(januaryId)).build_seq).toBe(2);
    const questions = await questionsFor(januaryId);
    expect(questions).toHaveLength(1);
    expect(await agentMessages(questions[0]!.conversation_id)).toHaveLength(1);
    expect(await field(januaryId, "Needs attention")).toContain("FX missing: Provider — payer asked");
  });

  it("only an HR manager enters a manual rate, and only with an https evidence link", async () => {
    const body = {
      base: "EUR",
      quote: "USD",
      rate: "1.09",
      rateAt: "2027-01-24T08:00:00Z",
      evidenceUrl: "http://example.test/rates/eurusd",
      routeId: providerId,
      period: JANUARY,
    };
    expect((await post(admin, "/hr/fx/manual", body)).status).toBe(400);
    const asMember = await post(payer, "/hr/fx/manual", {
      ...body,
      evidenceUrl: "https://example.test/rates",
    });
    expect(asMember.status).toBe(403);
    expect((await fxRows(januaryId)).filter((r) => r.source === "manual")).toHaveLength(0);
  });

  it("a manager's manual rate answers the question, queues a rebuild and funds the route with it", async () => {
    const res = await post(admin, "/hr/fx/manual", {
      base: "EUR",
      quote: "USD",
      rate: "1.09",
      rateAt: "2027-01-24T08:00:00Z",
      evidenceUrl: "https://example.test/rates/eurusd",
      routeId: providerId,
      period: JANUARY,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      rate: {
        base: "EUR",
        quote: "USD",
        rate: "1.09",
        source: "manual",
        routeId: providerId,
        monthId: januaryId,
      },
      rebuildQueued: true,
    });
    const [manual] = (await fxRows(januaryId)).filter((r) => r.source === "manual");
    expect(manual).toMatchObject({ evidence_url: "https://example.test/rates/eurusd", route_id: providerId });
    expect(manual!.entered_by).not.toBeNull();
    const [q] = await questionsFor(januaryId);
    expect(q!.status).toBe("answered");
    expect(q!.closed_at).not.toBeNull();

    expect(await drain()).toBe(1);
    const m = await monthRow(januaryId);
    expect(m.build_seq).toBe(3);
    const route = (m.output.routes as Json[]).find((r) => r.routeId === providerId)!;
    expect(route.fundingStatus).toBe("ok");
    expect(route.funding.totalMinor).toBe(762_002);
    expect(await field(januaryId, "Provider")).toBe(
      "8,264.50 USD · fund 7,620.02 EUR (1.09, Manual, 24 Jan 2027 09:00)",
    );
    expect(await field(januaryId, "Needs attention")).toBeUndefined();
    const audit = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.fx_rate_manual'",
      [orgId],
    );
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]!.metadata)).not.toContain("1.09");
  });

  it("a rate jumping past the deviation limit is stored without a month, never converts, and asks the payer", async () => {
    const FEBRUARY = "2027-02";
    await controlFakeFx(stack, {
      reset: true,
      rateDate: Date.parse("2027-02-24T08:00:00Z"),
      airwallexRate: 1.25,
    });
    const februaryId = await build(FEBRUARY);
    const [jump] = await rows(
      "select rate, month_id, route_id from app.hr_fx_rates where rate = '1.25' and organization_id = $1",
      [orgId],
    );
    expect(jump).toMatchObject({ rate: "1.25", month_id: null, route_id: providerId });
    const m = await monthRow(februaryId);
    expect(m.snapshot.quotes).toEqual([]);
    const route = (m.output.routes as Json[]).find((r) => r.routeId === providerId)!;
    expect(route.fundingStatus).toBe("rate_missing");
    expect(m.output.anomalies).toContainEqual({ code: "fx_deviation", personId: null, routeId: providerId });
    expect((m.output.lines as Json[]).filter((l) => l.kind === "counter_value")).toHaveLength(0);
    const [q] = await questionsFor(februaryId);
    expect(q!.text).toBe(
      `The USD → EUR rate from Airwallex for the February 2027 pay run moved more than 5 % from the last one, so I did not use it. ${ASK_TAIL}`,
    );
    expect(await field(februaryId, "Needs attention")).toContain("FX missing: Provider — payer asked");
  });

  it("a route without a payer is an attention item, never a question", async () => {
    const MARCH = "2027-03";
    const other = await post(admin, "/hr/pay-routes", {
      name: "Provider B",
      kind: "via_intermediary",
      intermediaryUserId: intermediaryId,
      payCurrency: "USD",
      fundingCurrency: "EUR",
      fxSource: "airwallex",
      commissionPercent: "0.5",
      payByDay: 28,
    });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    const otherId = (other.body as Json).id as string;
    const person = await addPerson(admin, { displayName: "Noor Quill", startDate: "2027-03-01" });
    await addTerms(admin, person.id as string, {
      effectiveFrom: "2027-03-01",
      amountMinor: 300_000,
      currency: "USD",
      routeId: otherId,
    });
    await controlFakeFx(stack, { fail: "both", status: 503 });
    const marchId = await build(MARCH);
    const m = await monthRow(marchId);
    expect(m.output.anomalies).toContainEqual({ code: "route_no_payer", personId: null, routeId: otherId });
    const questions = await questionsFor(marchId);
    expect(questions.map((q) => q.route_id)).toEqual([providerId]);
    const attention = await field(marchId, "Needs attention");
    expect(attention).toContain("FX missing: Provider — payer asked");
    expect(attention).toContain("FX missing: Provider B — no payer to ask");
  });
});

describe("FX rates through the API", () => {
  it("any member reads the latest rate of a pair; an unknown pair is 404", async () => {
    const res = await get(payer, "/hr/fx/latest?base=EUR&quote=USD");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // The latest rate a month used or a person entered: the manual 1.09 (the jump to 1.25 was never used).
    expect(res.body).toMatchObject({ base: "EUR", quote: "USD", rate: "1.09", source: "manual" });
    expect((await get(payer, "/hr/fx/latest?base=EUR&quote=JPY")).status).toBe(404);
  });

  it("a manager refreshes a route's rate from its source; a failing source answers fx_unavailable", async () => {
    await controlFakeFx(stack, { reset: true, rateDate: RATE_DATE, airwallexRate: 1.0912 });
    expect((await post(payer, "/hr/fx/refresh", { routeId: providerId })).status).toBe(403);
    const res = await post(admin, "/hr/fx/refresh", { routeId: providerId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      rate: {
        base: "EUR",
        quote: "USD",
        rate: "1.0912",
        source: "airwallex",
        routeId: providerId,
        monthId: null,
      },
      deviation: false,
    });
    await controlFakeFx(stack, { fail: "both", status: 503 });
    const failed = await post(admin, "/hr/fx/refresh", { routeId: providerId });
    expect(failed.status).toBe(502);
    expect((failed.body as Json).error.code).toBe("fx_unavailable");
    await controlFakeFx(stack, { reset: true, rateDate: RATE_DATE });
  });
});
