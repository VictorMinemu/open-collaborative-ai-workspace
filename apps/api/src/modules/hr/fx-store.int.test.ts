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
    amountMinor: 795_812,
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
      counterValueMinor: 732_108,
      commissionMinor: 3_661,
      totalMinor: 735_769,
    });
    expect(await field(decemberId, "Provider")).toBe(
      "7,958.12 USD · fund 7,357.69 EUR (1.087015, Airwallex, 24 Dec 2026 09:00)",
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
      "7,958.12 USD · fund 7,357.69 EUR (1.087015, Airwallex, 24 Dec 2026 09:00)",
    );
    await controlFakeFx(stack, { reset: true, rateDate: RATE_DATE });
  });

  it("a member reads the panel's funding only as a manager; the route there carries the same funding", async () => {
    const view = await get(admin, `/hr/months/${DECEMBER}`);
    expect(view.status).toBe(200);
    const route = ((view.body as Json).routes as Json[]).find((r) => r.routeId === providerId)!;
    expect(route.funding.totalMinor).toBe(735_769);
    expect((await get(payer, `/hr/months/${DECEMBER}`)).status).toBe(403);
  });
});
