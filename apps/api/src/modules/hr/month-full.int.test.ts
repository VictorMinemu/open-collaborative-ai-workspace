import { computeMonth, HrEngineInput } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalHash } from "../../lib/canonical-json";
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
 * 07.19-11 (HRC-06; D-04, D-06, D-08, PD-05, PD-06; ADR-0054): a whole preset-A month end to end through the API: LatAm
 * monthly USD funded in EUR through the provider (sourced FX + commission), Spain daily EUR with inputs, an invoice
 * external, a person without terms, a gated raise due and an adjustment. Every figure below is checked by hand; every
 * name and amount is fictional. Real PostgreSQL + pg-boss; FX from the fake source.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const PERIOD = "2026-12";
const RATE_DATE = Date.parse("2026-12-24T08:00:00Z");

/**
 * Hand-checked funding of the provider route (plan-04 method, exact rationals, rounded once half away from zero):
 *   pay total  = 4,000.00 + 100.00 (L1's bonus) + 4,264.50 (L2) = 8,364.50 USD = 836,450 cents
 *   counter    = 836,450 ÷ 1.087015 = 769,492.601… → 769,493 cents = 7,694.93 EUR
 *   commission = 0.5 % × 769,493 = 3,847.465 → 3,847 cents = 38.47 EUR
 *   total      = 769,493 + 3,847 = 773,340 cents = 7,733.40 EUR
 * Spain direct: S1 daily 70.00 EUR × (20 worked + 2 paid vacation days) = 1,540.00 EUR. Invoice route: K's 1,200.00 EUR.
 */
const FUND = { counter: 769_493, commission: 3_847, total: 773_340 };

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let monthId: string;
const ids: Record<string, string> = {};

const req = async (as: TestClient, method: string, path: string, body?: Json): Promise<Json> => {
  const res = await as.request(method, `/api/v1${path}`, body);
  if (res.status !== 200 && res.status !== 202) {
    throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body as Json;
};
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const monthRow = async () => (await rows("select * from app.hr_months where id = $1", [monthId]))[0]!;

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  const { userId: payerId } = await addMember(stack, admin, "Avery Payer");
  const { userId: relayId } = await addMember(stack, admin, "Iris Relay");
  await setupHr(admin, "A");
  await controlFakeFx(stack, { reset: true, rateDate: RATE_DATE });

  const routes = (await req(admin, "GET", "/hr/pay-routes")) as unknown as Json[];
  ids.provider = routes.find((r) => r.name === "Provider")!.id;
  ids.spain = routes.find((r) => r.name === "Spain direct")!.id;
  await req(admin, "PATCH", `/hr/pay-routes/${ids.provider}`, {
    payerUserId: payerId,
    intermediaryUserId: relayId,
  });
  await req(admin, "PATCH", `/hr/pay-routes/${ids.spain}`, { payerUserId: payerId });
  ids.invoice = (
    await req(admin, "POST", "/hr/pay-routes", {
      name: "Externals invoice",
      kind: "invoice",
      payCurrency: "EUR",
      payerUserId: payerId,
      payByDay: 28,
    })
  ).id;
  const groups = (await req(admin, "GET", "/hr/groups")) as unknown as Json[];
  ids.latam = groups.find((g) => g.name === "LatAm")!.id;
  ids.spainGroup = groups.find((g) => g.name === "Spain")!.id;
  ids.externals = (
    await req(admin, "POST", "/hr/groups", {
      name: "Externals",
      timePolicy: "monitor",
      currency: "EUR",
      defaultRouteId: ids.invoice,
    })
  ).id;

  const person = async (key: string, displayName: string, groupId: string | undefined) => {
    ids[key] = (await addPerson(admin, { displayName, startDate: "2026-01-01", groupIds: [groupId] }))
      .id as string;
  };
  await person("l1", "Lena Ortiz", ids.latam);
  await person("l2", "Luca Moreno", ids.latam);
  await person("s1", "Sara Llull", ids.spainGroup);
  await person("s2", "Saul Ibarra", ids.spainGroup);
  await person("k", "Kai Brenner", ids.externals);

  const monthly = { effectiveFrom: "2026-01-01", basis: "monthly", currency: "USD", routeId: ids.provider };
  await addTerms(admin, ids.l1!, { ...monthly, amountMinor: 400_000 });
  await addTerms(admin, ids.l2!, { ...monthly, amountMinor: 426_450 });
  await addTerms(admin, ids.s1!, {
    effectiveFrom: "2026-01-01",
    basis: "daily",
    amountMinor: 7_000,
    currency: "EUR",
    routeId: ids.spain,
    paidVacations: true,
  });
  // S2 has no terms; K is an invoice external without terms (the group's invoice route).

  // A gated raise to Expert due on 15 December for L2: listed, never applied (PD-04).
  ids.raise = (
    await req(admin, "POST", "/hr/raise-rules", {
      personId: ids.l2,
      kind: "on_date",
      onDate: "2026-12-15",
      amountMinor: 450_000,
      currency: "USD",
      levelName: "Expert",
      requiresApproval: true,
    })
  ).id;
  await req(admin, "PUT", `/hr/people/${ids.s1}/inputs/${PERIOD}`, {
    days: [{ from: "2026-12-01", to: "2026-12-31", quantity: "20" }],
    absences: [
      { date: "2026-12-07", kind: "vacation" },
      { date: "2026-12-08", kind: "vacation" },
    ],
  });
  await req(admin, "PUT", `/hr/people/${ids.k}/inputs/${PERIOD}`, {
    invoice: { amountMinor: 120_000, currency: "EUR" },
  });
  await req(admin, "POST", `/hr/people/${ids.l1}/adjustments`, {
    period: PERIOD,
    kind: "bonus",
    amountMinor: 10_000,
    currency: "USD",
    reason: "Weekend release support",
  });

  monthId = (await req(admin, "POST", "/hr/months/build", { period: PERIOD })).monthId;
  expect(await stack.built.core.jobs.drain("hr.month_build")).toBe(1);
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a preset-A month, end to end", () => {
  it("the card shows the headcount, each route's totals with the provider's funding, and the attention counts", async () => {
    const m = await monthRow();
    expect(m.status).toBe("proposed");
    const [card] = await rows("select fields from app.message_cards where message_id = $1", [
      m.card_message_id,
    ]);
    expect(card!.fields).toEqual([
      { label: "Period", value: "December 2026" },
      { label: "Pay by", value: "28 December 2026" },
      { label: "People", value: "5" },
      ...[
        {
          id: ids.provider,
          value: "8,364.50 USD · fund 7,733.40 EUR (1.087015, Airwallex, 24 Dec 2026 09:00)",
        },
        { id: ids.spain, value: "1,540.00 EUR" },
        { id: ids.invoice, value: "1,200.00 EUR" },
      ]
        .sort((a, b) => (a.id! < b.id! ? -1 : 1))
        .map((r) => ({
          label:
            r.id === ids.provider ? "Provider" : r.id === ids.spain ? "Spain direct" : "Externals invoice",
          value: r.value,
        })),
      { label: "Needs attention", value: "1 without terms · 1 raise to approve" },
    ]);
    // PD-17: no person's name on the card.
    for (const name of ["Lena Ortiz", "Luca Moreno", "Sara Llull", "Saul Ibarra", "Kai Brenner"]) {
      expect(JSON.stringify(card!.fields)).not.toContain(name);
    }
  });

  it("the panel shows the engine's lines, route totals and funding, the gated raise unapplied and who has no terms", async () => {
    const view = await req(admin, "GET", `/hr/months/${PERIOD}`);
    expect(view.headcount).toBe(5);
    const routes = new Map((view.routes as Json[]).map((r) => [r.routeId, r]));
    const provider = routes.get(ids.provider)!;
    expect(provider.pay).toEqual({ USD: 836_450 });
    expect(provider.fundingStatus).toBe("ok");
    expect(provider.funding).toMatchObject({
      currency: "EUR",
      counterValueMinor: FUND.counter,
      commissionMinor: FUND.commission,
      totalMinor: FUND.total,
    });
    expect(provider.funding.breakdown).toEqual([
      "8,364.50 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00) = 7,694.93 EUR",
      "0.5 % × 7,694.93 EUR = 38.47 EUR",
    ]);
    expect(routes.get(ids.spain)!.pay).toEqual({ EUR: 154_000 });
    expect(routes.get(ids.invoice)!.pay).toEqual({ EUR: 120_000 });
    expect(routes.get(ids.spain)!.funding).toBeNull();

    const personRow = (id: string) =>
      (view.routes as Json[]).flatMap((r) => r.people as Json[]).find((p) => p.personId === id)!;
    expect(personRow(ids.l1!).lines.map((l: Json) => [l.kind, l.amountMinor, l.currency])).toEqual([
      ["base", 400_000, "USD"],
      ["bonus", 10_000, "USD"],
    ]);
    // L2's raise needs approval: no Expert split, the base stays.
    expect(personRow(ids.l2!).lines.map((l: Json) => [l.kind, l.amountMinor, l.breakdown])).toEqual([
      ["base", 426_450, expect.not.stringContaining("Expert")],
    ]);
    expect(personRow(ids.s1!).lines.map((l: Json) => [l.amountMinor, l.breakdown])).toEqual([
      [154_000, "20 days × 70.00 + 2 paid vacation days × 70.00 EUR"],
    ]);
    expect(personRow(ids.k!).lines.map((l: Json) => [l.kind, l.amountMinor])).toEqual([["invoice", 120_000]]);
    expect(view.dueSteps).toEqual([
      {
        personId: ids.l2,
        ruleId: ids.raise,
        effectiveOn: "2026-12-15",
        levelName: "Expert",
        amountMinor: 450_000,
        currency: "USD",
        requiresApproval: true,
        applied: false,
      },
    ]);
    expect(view.withoutTerms).toEqual([{ personId: ids.s2, displayName: "Saul Ibarra" }]);
    expect(
      (view.anomalies as Json[]).map((a) => a.code).sort((a: string, b: string) => (a < b ? -1 : 1)),
    ).toEqual(["no_terms", "raise_due"]);
  });

  it("the stored output recomputes bit for bit from the snapshot, which holds only engine facts", async () => {
    const m = await monthRow();
    expect(HrEngineInput.parse(m.snapshot)).toEqual(m.snapshot);
    expect(m.snapshot_hash).toBe(canonicalHash(m.snapshot));
    expect(computeMonth(m.snapshot)).toEqual(m.output);
    expect(m.snapshot.quotes).toHaveLength(1);
    expect(m.snapshot.routeIssues).toBeUndefined();
    // The rate in the snapshot is the stored, sourced one.
    const [rate] = await rows("select id, rate, source from app.hr_fx_rates where month_id = $1", [monthId]);
    expect(m.snapshot.quotes[0]).toMatchObject({ id: rate!.id, rate: rate!.rate, source: "airwallex" });
  });
});
