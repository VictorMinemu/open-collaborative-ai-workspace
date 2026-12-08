import { computeMonth, HrEngineInput } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalHash } from "../../lib/canonical-json";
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
 * 07.19-08 (D-27, D-28, PD-12, Pitfall 5; ADR-0054): the month is safe against stale cards, double clicks and rebuild
 * races, reaches every manager in ONE group conversation, and recomputes bit for bit from its snapshot. Two managers
 * (an admin and a delegate holding `hr.manage` by a user allow rule) and the HR agent. Real PostgreSQL + pg-boss; every
 * name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let delegate: TestClient;
let delegateId: string;
let agentId: string;

const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);
const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const monthRow = async (id: string) => (await rows("select * from app.hr_months where id = $1", [id]))[0]!;
const approvalRow = async (id: string) =>
  (await rows("select * from app.approval_requests where id = $1", [id]))[0]!;
const drain = () => stack.built.core.jobs.drain("hr.month_build");
const audits = (action: string) =>
  rows(
    "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
    [orgId, action],
  );

/** Build now for `period` and run the job; returns the month id. */
async function build(period: string): Promise<string> {
  const res = await post(admin, "/hr/months/build", { period });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  expect(await drain()).toBe(1);
  return (res.body as Json).monthId as string;
}

const decide = (as: TestClient, approvalId: string, actionHash: string) =>
  post(as, `/approvals/${approvalId}/decision`, { outcome: "approved", actionHash });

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
  ({ client: delegate, userId: delegateId } = await addMember(stack, admin, "Nora Quist"));
  // D-25: the "HR managers" card writes exactly this user allow rule.
  await su.query(
    `insert into app.permission_rules (organization_id, subject_kind, subject_id, permission, effect)
     values ($1, 'user', $2, 'hr.manage', 'allow')`,
    [orgId, delegateId],
  );
  agentId = (await setupHr(admin)).agentId as string;
  const route = await addRoute(admin, { name: "Office direct", payerUserId: adminId });
  const person = await addPerson(admin, { displayName: "Ilse Marrow", startDate: "2026-01-01" });
  await addTerms(admin, person.id as string, {
    effectiveFrom: "2026-01-01",
    amountMinor: 210_000,
    routeId: route.id,
  });
  const second = await addPerson(admin, { displayName: "Tobin Reyes", startDate: "2026-03-10" });
  await addTerms(admin, second.id as string, {
    effectiveFrom: "2026-03-10",
    amountMinor: 180_000,
    routeId: route.id,
  });
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("several managers get ONE group conversation (D-27, D-28)", () => {
  it("the card lands in one group of both managers and the HR agent; both read it", async () => {
    const monthId = await build("2026-09");
    const m = await monthRow(monthId);
    const [conv] = await rows("select kind from app.conversations where id = $1", [m.conversation_id]);
    expect(conv!.kind).toBe("group");
    const members = await rows(
      "select member_kind, member_id from app.conversation_members where conversation_id = $1",
      [m.conversation_id],
    );
    expect(members.map((r) => `${r.member_kind}:${r.member_id}`).sort()).toEqual(
      [`agent:${agentId}`, `user:${adminId}`, `user:${delegateId}`].sort(),
    );
    for (const reader of [admin, delegate]) {
      const page = await get(reader, `/conversations/${m.conversation_id}/messages`);
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      const ids = ((page.body as Json).messages as Json[]).map((x) => x.id);
      expect(ids).toContain(m.card_message_id);
    }
    const [settings] = await rows(
      "select managers_conversation_id from app.hr_settings where organization_id = $1",
      [orgId],
    );
    expect(settings!.managers_conversation_id).toBe(m.conversation_id);
  });
});

describe("rebuilds and stale cards (PD-12, Pitfall 5)", () => {
  it("a rebuild bumps build_seq, closes the old confirm as month_rebuilt and posts a new card", async () => {
    const monthId = await build("2026-10");
    const first = await monthRow(monthId);
    const firstApproval = await approvalRow(first.approval_request_id);
    expect(firstApproval.status).toBe("pending");

    await build("2026-10");
    const second = await monthRow(monthId);
    expect(second.build_seq).toBe(2);
    expect(second.status).toBe("proposed");
    expect(second.approval_request_id).not.toBe(first.approval_request_id);
    expect(await approvalRow(first.approval_request_id)).toMatchObject({
      status: "failed",
      result_code: "month_rebuilt",
    });
    const pending = await rows(
      "select id from app.approval_requests where resource_id = $1 and kind = 'hr.month_confirm' and status = 'pending'",
      [monthId],
    );
    expect(pending.map((r) => r.id)).toEqual([second.approval_request_id]);
    // Both cards are in the managers' conversation; the old one is closed.
    const cards = await rows(
      `select c.message_id, c.status from app.message_cards c join app.messages m on m.id = c.message_id
        where m.conversation_id = $1 and c.message_id = any($2::uuid[]) order by m.seq`,
      [second.conversation_id, [first.card_message_id, second.card_message_id]],
    );
    expect(cards).toEqual([
      { message_id: first.card_message_id, status: "failed" },
      { message_id: second.card_message_id, status: "pending" },
    ]);

    // The old card's Confirm is refused; the new one confirms.
    const stale = await post(admin, `/cards/${first.card_message_id}/decision`, {
      outcome: "approved",
      actionHash: firstApproval.action_hash,
    });
    expect(stale.status).toBe(409);
    const fresh = await approvalRow(second.approval_request_id);
    const ok = await post(admin, `/cards/${second.card_message_id}/decision`, {
      outcome: "approved",
      actionHash: fresh.action_hash,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await monthRow(monthId)).status).toBe("confirmed");
  });

  it("an old hash on the current request answers approval_action_changed", async () => {
    const monthId = await build("2026-08");
    const first = await monthRow(monthId);
    const oldHash = (await approvalRow(first.approval_request_id)).action_hash;
    await build("2026-08");
    const second = await monthRow(monthId);
    const res = await decide(admin, second.approval_request_id, oldHash);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "approval_action_changed" } });
    expect((await monthRow(monthId)).status).toBe("proposed");
  });

  it("two managers confirming at once apply it once: one set of ledger lines and payouts", async () => {
    const monthId = await build("2026-11");
    const m = await monthRow(monthId);
    const hash = (await approvalRow(m.approval_request_id)).action_hash;
    const results = await Promise.all([
      decide(admin, m.approval_request_id, hash),
      decide(delegate, m.approval_request_id, hash),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const after = await monthRow(monthId);
    expect(after.status).toBe("confirmed");
    expect(after.confirmation_seq).toBe(1);
    const ledger = await rows(
      "select person_id from app.hr_ledger where month_id = $1 and stage = 'confirmed'",
      [monthId],
    );
    const payouts = await rows("select person_id from app.hr_payouts where month_id = $1", [monthId]);
    expect(ledger).toHaveLength(2);
    expect(payouts).toHaveLength(2);
    expect((await audits("hr.month_confirmed")).filter((a) => a.metadata.monthId === monthId)).toHaveLength(
      1,
    );
  });

  it("a confirmed month is never rebuilt: Build now is 409 and a stray job changes nothing", async () => {
    const [confirmed] = await rows("select * from app.hr_months where period = '2026-11'");
    const res = await post(admin, "/hr/months/build", { period: "2026-11" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "month_closed" } });

    await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      stack.built.core.jobs.sendInTx(tx, "hr.month_build", { organizationId: orgId, monthId: confirmed!.id }),
    );
    expect(await drain()).toBe(1);
    const after = await monthRow(confirmed!.id);
    expect(after.build_seq).toBe(confirmed!.build_seq);
    expect(after.snapshot_hash).toBe(confirmed!.snapshot_hash);
    expect(after.status).toBe("confirmed");
  });
});

describe("the snapshot reproduces the month (D-27, Pitfall 6)", () => {
  it("computeMonth(stored snapshot) equals the stored output and the hash matches", async () => {
    const monthId = await build("2026-07");
    const m = await monthRow(monthId);
    expect(canonicalHash(m.snapshot)).toBe(m.snapshot_hash);
    expect(computeMonth(HrEngineInput.parse(m.snapshot))).toEqual(m.output);
    expect(JSON.stringify(computeMonth(HrEngineInput.parse(m.snapshot)))).toBe(
      JSON.stringify(computeMonth(HrEngineInput.parse(m.snapshot))),
    );
    // A second build of the same facts stores the same snapshot hash (no clock, no row order in it).
    await build("2026-07");
    expect((await monthRow(monthId)).snapshot_hash).toBe(m.snapshot_hash);
  });
});

describe("no HR agent (PD-10)", () => {
  it("the job audits hr.month_unposted (no_agent) and keeps the month proposed without a card", async () => {
    await su.query("update app.agents set deleted_at = now() where id = $1", [agentId]);
    const monthId = await build("2026-06");
    const m = await monthRow(monthId);
    expect(m.status).toBe("proposed");
    expect(m.card_message_id).toBeNull();
    expect(m.conversation_id).toBeNull();
    expect(m.approval_request_id).not.toBeNull();
    const unposted = (await audits("hr.month_unposted")).filter((a) => a.metadata.monthId === monthId);
    expect(unposted).toHaveLength(1);
    expect(unposted[0]!.metadata).toMatchObject({ code: "no_agent", period: "2026-06" });
    // The panel still confirms it.
    const view = (await get(admin, "/hr/months/2026-06")).body as Json;
    expect(view.approval).toMatchObject({ id: m.approval_request_id, status: "pending" });
    const res = await decide(delegate, view.approval.id, view.approval.actionHash);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await monthRow(monthId)).status).toBe("confirmed");
  });
});
