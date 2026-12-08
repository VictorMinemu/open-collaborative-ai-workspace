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
 * 07.19-14 Task 3 (HRC-07, HRC-06; D-05, D-27, D-38, PD-13; ADR-0054): managers follow where the money is
 * (`GET /hr/months/:period/progress`), each operator gets their own list (`GET /hr/payouts/mine`), and a manager reopens
 * a confirmed month only while nothing is marked: its fundings and payouts turn void, their marks close as gone, the
 * month is rebuilt and confirmed again as the next confirmation. The funding and the payouts are always apart. Real
 * PostgreSQL + pg-boss; FX from the fake source; every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const PERIOD = "2026-12";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let payer: TestClient;
let payerId: string;
let relay: TestClient;
let relayId: string;
let member: TestClient;
const ids: Record<string, string> = {};

const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const post = (as: TestClient, path: string, body: Json = {}) => as.request("POST", `/api/v1${path}`, body);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const one = async (q: string, params: unknown[] = []) => (await rows(q, params))[0]!;
const monthRow = () =>
  one("select * from app.hr_months where organization_id = $1 and period = $2", [orgId, PERIOD]);
const ok = async (res: Promise<{ status: number; body: unknown }>, status = 200): Promise<Json> => {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body as Json;
};
const decide = async (as: TestClient, approvalId: string) => {
  const r = await one("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return post(as, `/approvals/${approvalId}/decision`, { outcome: "approved", actionHash: r.action_hash });
};

async function buildAndConfirm(): Promise<Json> {
  await ok(post(admin, "/hr/months/build", { period: PERIOD }), 202);
  expect(await stack.built.core.jobs.drain("hr.month_build")).toBe(1);
  const m = await monthRow();
  expect(m.status).toBe("proposed");
  expect((await ok(decide(admin, m.approval_request_id))).status).toBe("applied");
  await stack.built.core.jobs.drain("hr.notify");
  return monthRow();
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
  ({ client: relay, userId: relayId } = await addMember(stack, admin, "Iris Relay"));
  ({ client: member } = await addMember(stack, admin, "Milo Brand"));
  await setupHr(admin);
  await controlFakeFx(stack, {
    reset: true,
    rateDate: Date.parse("2026-12-24T08:00:00Z"),
    airwallexRate: 1.087015,
  });
  ids.direct = (await addRoute(admin, { name: "Spain direct", payerUserId: payerId })).id as string;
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
    })
  ).id as string;
  ids.s1 = (await addPerson(admin, { displayName: "Sara Llull", startDate: "2026-01-01" })).id as string;
  await addTerms(admin, ids.s1, { effectiveFrom: "2026-01-01", amountMinor: 154_000, routeId: ids.direct });
  ids.l1 = (await addPerson(admin, { displayName: "Lena Ortiz", startDate: "2026-01-01" })).id as string;
  await addTerms(admin, ids.l1, {
    effectiveFrom: "2026-01-01",
    amountMinor: 124_000,
    currency: "USD",
    routeId: ids.provider,
  });
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("progress, my payouts and reopen", () => {
  let first: Json;

  it("managers see, per route, the funding apart from the payouts; members and operators get 403", async () => {
    first = await buildAndConfirm();
    const progress = await ok(get(admin, `/hr/months/${PERIOD}/progress`));
    expect(progress).toMatchObject({ monthId: first.id, period: PERIOD, status: "confirmed" });
    expect(progress.routes.map((r: Json) => r.name)).toEqual(["Provider", "Spain direct"]);
    const [provider, direct] = progress.routes as Json[];
    expect(provider).toMatchObject({
      routeId: ids.provider,
      kind: "via_intermediary",
      funding: {
        status: "pending",
        currency: "EUR",
        counterValueMinor: 114_074,
        commissionMinor: 570,
        totalMinor: 114_644,
        sentAt: null,
        receivedAt: null,
      },
      done: 0,
      total: 1,
    });
    expect(provider!.payouts).toEqual([
      expect.objectContaining({
        payeeLabel: "Lena Ortiz",
        amountMinor: 124_000,
        currency: "USD",
        status: "pending",
      }),
    ]);
    expect(direct).toMatchObject({ kind: "direct", funding: null, done: 0, total: 1 });
    expect(direct!.payouts[0]).toMatchObject({
      payeeLabel: "Sara Llull",
      amountMinor: 154_000,
      currency: "EUR",
    });
    for (const who of [member, payer, relay]) {
      expect((await get(who, `/hr/months/${PERIOD}/progress`)).status).toBe(403);
    }
  });

  it("each operator lists their own steps with the marks they may decide; a member has none", async () => {
    const mine = await ok(get(payer, "/hr/payouts/mine"));
    const steps = new Map((mine.steps as Json[]).map((s) => [s.routeName, s]));
    const funding = await one("select * from app.hr_fundings where month_id = $1 and status <> 'void'", [
      first.id,
    ]);
    const [s1] = await rows("select * from app.hr_payouts where person_id = $1 and status <> 'void'", [
      ids.s1,
    ]);
    const [l1] = await rows("select * from app.hr_payouts where person_id = $1 and status <> 'void'", [
      ids.l1,
    ]);
    expect(steps.get("Provider")).toMatchObject({
      monthId: first.id,
      period: PERIOD,
      role: "payer",
      // 07.19-19: the other side of the funding, so My payouts reads "Send … to Iris Relay".
      counterpartLabel: "Iris Relay",
      funding: { id: funding.id, status: "pending", totalMinor: 114_644 },
      payouts: [],
      approvals: [
        {
          kind: "funding_send",
          id: funding.id,
          approvalId: funding.send_request_id,
          actionHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      ],
    });
    expect(steps.get("Spain direct")).toMatchObject({
      role: "payer",
      counterpartLabel: null,
      funding: null,
      payouts: [expect.objectContaining({ id: s1!.id, status: "pending" })],
      approvals: [expect.objectContaining({ kind: "payout", id: s1!.id, approvalId: s1!.request_id })],
    });

    const relayMine = await ok(get(relay, "/hr/payouts/mine"));
    expect(relayMine.steps).toHaveLength(1);
    expect(relayMine.steps[0]).toMatchObject({
      routeName: "Provider",
      role: "intermediary",
      counterpartLabel: "Avery Payer",
      funding: { id: funding.id, status: "pending" },
      payouts: [expect.objectContaining({ id: l1!.id, payeeLabel: "Lena Ortiz" })],
      // The receipt is not theirs to mark before the payer sent it.
      approvals: [expect.objectContaining({ kind: "payout", id: l1!.id, approvalId: l1!.request_id })],
    });
    expect((await ok(get(member, "/hr/payouts/mine"))).steps).toEqual([]);
  });

  it("a manager reopens a month nothing was marked in: rows void, marks closed as gone, cards updated, rebuilt", async () => {
    expect((await post(member, `/hr/months/${first.id}/reopen`)).status).toBe(403);
    const before = await rows(
      "select id, request_id, card_message_id from app.hr_payouts where month_id = $1 and status <> 'void'",
      [first.id],
    );
    const funding = await one("select * from app.hr_fundings where month_id = $1 and status <> 'void'", [
      first.id,
    ]);
    const res = await ok(post(admin, `/hr/months/${first.id}/reopen`));
    expect(res).toEqual({
      monthId: first.id,
      period: PERIOD,
      status: "draft",
      voided: { fundings: 1, payouts: 2 },
    });
    expect(
      await rows("select status from app.hr_payouts where month_id = $1 and status <> 'void'", [first.id]),
    ).toHaveLength(0);
    expect((await one("select status from app.hr_fundings where id = $1", [funding.id])).status).toBe("void");
    for (const id of [funding.send_request_id, ...before.map((p) => p.request_id)]) {
      expect(await one("select status, result_code from app.approval_requests where id = $1", [id])).toEqual({
        status: "failed",
        result_code: "month_reopened",
      });
    }
    // The payer's direct card now shows its row void and offers nothing.
    const card = before.find((p) => p.card_message_id)!.card_message_id;
    const shown = await ok(get(payer, `/cards/${card}`));
    expect(shown.hr.rows.map((r: Json) => [r.status, r.approvalId])).toEqual([["void", null]]);
    expect(shown.hr.canMark).toBe(false);
    expect(shown.status).toBe("cancelled");
    const [audit] = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.month_reopened'",
      [orgId],
    );
    expect(audit!.metadata).toMatchObject({ monthId: first.id, period: PERIOD, fundings: 1, payouts: 2 });
    expect((await monthRow()).status).toBe("draft");

    // The rebuild proposes it again with a fresh card.
    expect(await stack.built.core.jobs.drain("hr.month_build")).toBe(1);
    const rebuilt = await monthRow();
    expect(rebuilt.status).toBe("proposed");
    expect(rebuilt.card_message_id).not.toBe(first.card_message_id);
    expect((await ok(get(admin, `/hr/months/${PERIOD}/progress`))).routes).toEqual([]);
    expect((await ok(get(payer, "/hr/payouts/mine"))).steps).toEqual([]);
  });

  it("the second Confirm is confirmation 2; the views show only it; once a payout is paid, reopen is refused", async () => {
    const m = await monthRow();
    expect((await ok(decide(admin, m.approval_request_id))).status).toBe("applied");
    await stack.built.core.jobs.drain("hr.notify");
    const again = await monthRow();
    expect(again).toMatchObject({ status: "confirmed", confirmation_seq: 2 });
    const seqs = await rows(
      "select confirmation_seq, count(*)::int as n from app.hr_ledger where month_id = $1 group by 1 order by 1",
      [again.id],
    );
    expect(seqs.map((r) => r.confirmation_seq)).toEqual([1, 2]);
    const progress = await ok(get(admin, `/hr/months/${PERIOD}/progress`));
    const live = await rows("select id from app.hr_payouts where month_id = $1 and status <> 'void'", [
      again.id,
    ]);
    expect((progress.routes as Json[]).flatMap((r) => r.payouts.map((p: Json) => p.id)).sort()).toEqual(
      live.map((r) => r.id).sort(),
    );
    expect(
      await rows("select confirmation_seq from app.hr_payouts where month_id = $1 and status <> 'void'", [
        again.id,
      ]),
    ).toEqual([{ confirmation_seq: 2 }, { confirmation_seq: 2 }]);

    const [s1] = await rows("select * from app.hr_payouts where person_id = $1 and status <> 'void'", [
      ids.s1,
    ]);
    expect((await decide(payer, s1!.request_id)).status).toBe(200);
    const refused = await post(admin, `/hr/months/${again.id}/reopen`);
    expect(refused.status).toBe(409);
    expect((refused.body as Json).error.code).toBe("month_has_payments");
    expect((await monthRow()).status).toBe("paying");
    const done = await ok(get(admin, `/hr/months/${PERIOD}/progress`));
    expect(done.routes.find((r: Json) => r.routeId === ids.direct)).toMatchObject({ done: 1, total: 1 });
  });
});
