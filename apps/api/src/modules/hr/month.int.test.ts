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
 * 07.19-08 (HRC-06, HRC-10; D-09, D-26, D-27, D-28, D-34, D-36, PD-10 … PD-12, PD-17; ADR-0054): the phase's API
 * tracer. A manager's Build now queues `hr.month_build`; the job (user-less) loads the stored facts, runs the engine,
 * stores the snapshot, its hash and the output, and posts ONE platform `hr` card (Confirm month / Not now / Open in
 * panel) to the managers' conversation, in reply to nothing. Confirm, on the card or through the approvals route,
 * freezes the month: confirmed ledger lines and one payout per person and route. Real PostgreSQL + pg-boss; every name
 * and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const PERIOD = "2026-12";
const PERSON_NAME = "Rowan Pike";
const ROUTE_NAME = "Spain direct";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let member: TestClient;
let agentId: string;
let routeId: string;
let personId: string;
let monthId: string;

const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);
const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const monthRow = async (id: string) => (await rows("select * from app.hr_months where id = $1", [id]))[0]!;
const drain = () => stack.built.core.jobs.drain("hr.month_build");
const audits = (action: string) =>
  rows(
    "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
    [orgId, action],
  );

/** The messages of a conversation with their cards, oldest first. */
const messagesIn = (conversationId: string) =>
  rows(
    `select m.id, m.author_kind, m.author_id, m.body, m.thread_id, c.kind as card_kind, c.title, c.fields,
            c.actions, c.status as card_status, c.platform_owned
       from app.messages m left join app.message_cards c on c.message_id = m.id
      where m.conversation_id = $1 order by m.seq`,
    [conversationId],
  );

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
  ({ client: member } = await addMember(stack, admin, "Milo Brand"));
  const settings = await setupHr(admin);
  agentId = settings.agentId as string;
  const route = await addRoute(admin, { name: ROUTE_NAME, payerUserId: adminId });
  routeId = route.id as string;
  const person = await addPerson(admin, { displayName: PERSON_NAME, startDate: "2026-01-01" });
  personId = person.id as string;
  await addTerms(admin, personId, { effectiveFrom: "2026-01-01", amountMinor: 150_000, routeId });
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("Build now → one Confirm card → a frozen month", () => {
  it("Build now queues the build; the job proposes the month with its snapshot hash", async () => {
    const res = await post(admin, "/hr/months/build", { period: PERIOD });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    monthId = (res.body as Json).monthId;
    expect(monthId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await monthRow(monthId)).status).toBe("draft");

    expect(await drain()).toBe(1);
    const m = await monthRow(monthId);
    expect(m.status).toBe("proposed");
    expect(m.build_seq).toBe(1);
    expect(m.snapshot.period).toBe(PERIOD);
    expect(m.snapshot_hash).toBe(canonicalHash(m.snapshot));
    expect(m.output.routes).toHaveLength(1);
    expect(m.built_at).not.toBeNull();
    expect(m.proposed_at).not.toBeNull();
    expect(m.approval_request_id).not.toBeNull();
    expect(m.card_message_id).not.toBeNull();
  });

  it("posts exactly one platform hr card in the manager's DM with the HR agent, replying to nothing", async () => {
    const m = await monthRow(monthId);
    const [conv] = await rows("select kind from app.conversations where id = $1", [m.conversation_id]);
    expect(conv!.kind).toBe("dm");
    const members = await rows(
      "select member_kind, member_id from app.conversation_members where conversation_id = $1 order by member_kind",
      [m.conversation_id],
    );
    expect(members.map((r) => [r.member_kind, r.member_id])).toEqual([
      ["agent", agentId],
      ["user", adminId],
    ]);
    const [settings] = await rows(
      "select managers_conversation_id from app.hr_settings where organization_id = $1",
      [orgId],
    );
    expect(settings!.managers_conversation_id).toBe(m.conversation_id);

    const msgs = await messagesIn(m.conversation_id);
    expect(msgs).toHaveLength(1);
    const card = msgs[0]!;
    expect(card.id).toBe(m.card_message_id);
    expect(card.author_kind).toBe("agent");
    expect(card.author_id).toBe(agentId);
    expect(card.thread_id).toBeNull();
    expect(card.card_kind).toBe("hr");
    expect(card.card_status).toBe("pending");
    expect(card.platform_owned).toBe(true);
    expect(card.title).toBe("Payments to confirm · December 2026");
    expect(card.fields).toEqual(
      expect.arrayContaining([
        { label: "Period", value: "December 2026" },
        { label: "Pay by", value: "28 December 2026" },
        { label: "People", value: "1" },
        { label: ROUTE_NAME, value: "1,500.00 EUR" },
      ]),
    );
    expect(card.actions).toEqual([
      { kind: "approve", label: "Confirm month", denyLabel: "Not now" },
      { kind: "open", label: "Open in panel", target: `/hr/month?period=${PERIOD}` },
    ]);
    // PD-17: the card is non-personal (no person's name, no per-person amount).
    expect(JSON.stringify([card.title, card.fields, card.body])).not.toContain(PERSON_NAME);

    const [approval] = await rows(
      "select kind, status, resource_id, requested_by_agent_id from app.approval_requests where id = $1",
      [m.approval_request_id],
    );
    expect(approval).toMatchObject({
      kind: "hr.month_confirm",
      status: "pending",
      resource_id: monthId,
      requested_by_agent_id: agentId,
    });
  });

  it("the manager's inbox says what confirming does and links to the month; nothing is decided there", async () => {
    const m = await monthRow(monthId);
    const listed = await get(admin, "/approvals-inbox");
    const item = (listed.body as Json).items.find((i: Json) => i.approval?.id === m.approval_request_id);
    expect(item.decision).toBe("open");
    const headline = {
      title: "Payments to confirm · December 2026",
      context: "Check who gets paid and how much. Confirming tells the payers what to send. No money moves.",
      open: { label: "Open the month", target: `/hr/month?period=${PERIOD}` },
    };
    expect(item.approval.headline).toMatchObject(headline);
    const detail = await get(admin, `/approvals/${m.approval_request_id}`);
    expect((detail.body as Json).headline).toMatchObject(headline);
  });

  it("a member without hr.manage can neither see nor decide the confirm", async () => {
    const m = await monthRow(monthId);
    expect((await get(member, `/approvals/${m.approval_request_id}`)).status).toBe(404);
    const inbox = JSON.stringify((await get(member, "/approvals-inbox")).body);
    for (const hidden of [m.approval_request_id, "/hr/month", "Payments to confirm"]) {
      expect(inbox).not.toContain(hidden);
    }
    const [approval] = await rows("select action_hash from app.approval_requests where id = $1", [
      m.approval_request_id,
    ]);
    const viaApprovals = await post(member, `/approvals/${m.approval_request_id}/decision`, {
      outcome: "approved",
      actionHash: approval!.action_hash,
    });
    expect(viaApprovals.status).toBe(404);
    const viaCard = await post(member, `/cards/${m.card_message_id}/decision`, {
      outcome: "approved",
      actionHash: approval!.action_hash,
    });
    expect([403, 404]).toContain(viaCard.status);
    expect((await monthRow(monthId)).status).toBe("proposed");
    expect(await rows("select id from app.hr_payouts where month_id = $1", [monthId])).toHaveLength(0);
  });

  it("Confirm on the card freezes the month: confirmed ledger lines and one payout per person and route", async () => {
    const m = await monthRow(monthId);
    const [approval] = await rows("select action_hash from app.approval_requests where id = $1", [
      m.approval_request_id,
    ]);
    const res = await post(admin, `/cards/${m.card_message_id}/decision`, {
      outcome: "approved",
      actionHash: approval!.action_hash,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const after = await monthRow(monthId);
    expect(after.status).toBe("confirmed");
    expect(after.confirmation_seq).toBe(1);
    expect(after.confirmed_by).toBe(adminId);
    expect(after.confirmed_at).not.toBeNull();
    const [decided] = await rows("select status from app.approval_requests where id = $1", [
      m.approval_request_id,
    ]);
    expect(decided!.status).toBe("applied");

    const ledger = await rows(
      "select person_id, route_id, kind, stage, amount_minor, currency, breakdown, source, confirmation_seq from app.hr_ledger where month_id = $1",
      [monthId],
    );
    expect(ledger).toEqual([
      {
        person_id: personId,
        route_id: routeId,
        kind: "base",
        stage: "confirmed",
        amount_minor: "150000",
        currency: "EUR",
        breakdown: "1,500.00 EUR monthly",
        source: "terms",
        confirmation_seq: 1,
      },
    ]);
    const payouts = await rows(
      "select person_id, route_id, amount_minor, currency, status, operator_user_id, payee_label, confirmation_seq from app.hr_payouts where month_id = $1",
      [monthId],
    );
    expect(payouts).toEqual([
      {
        person_id: personId,
        route_id: routeId,
        amount_minor: "150000",
        currency: "EUR",
        status: "pending",
        operator_user_id: adminId,
        payee_label: PERSON_NAME,
        confirmation_seq: 1,
      },
    ]);
  });

  it("audits the build, the proposal and the confirmation with ids and counts only", async () => {
    const started = await audits("hr.month_build_started");
    const proposed = await audits("hr.month_proposed");
    const confirmed = await audits("hr.month_confirmed");
    expect(started).toHaveLength(1);
    expect(proposed).toHaveLength(1);
    expect(confirmed).toHaveLength(1);
    expect(started[0]!.metadata).toMatchObject({ monthId, period: PERIOD });
    expect(proposed[0]!.metadata).toMatchObject({
      monthId,
      period: PERIOD,
      buildSeq: 1,
      people: 1,
      routes: 1,
    });
    expect(confirmed[0]!.metadata).toMatchObject({
      monthId,
      period: PERIOD,
      confirmationSeq: 1,
      lines: 1,
      payouts: 1,
    });
    const text = JSON.stringify([started, proposed, confirmed]);
    expect(text).not.toContain(PERSON_NAME);
    expect(text).not.toContain("150000");
    expect(text).not.toContain("1,500.00");
  });

  it("a confirmed period is never rebuilt (409 month_closed)", async () => {
    const res = await post(admin, "/hr/months/build", { period: PERIOD });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "month_closed" } });
  });

  it("Build now is a manager action", async () => {
    const res = await post(member, "/hr/months/build", { period: "2027-01" });
    expect(res.status).toBe(403);
    expect(await rows("select id from app.hr_months where period = '2027-01'")).toHaveLength(0);
  });
});

describe("the panel reads the same numbers the card shows (D-09, D-31)", () => {
  const NEXT = "2027-01";
  let nextId: string;

  it("GET /hr/months/:period answers the stored month with names, lines, totals and last month's totals", async () => {
    const res = await post(admin, "/hr/months/build", { period: NEXT });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    nextId = (res.body as Json).monthId;
    expect(await drain()).toBe(1);

    const view = await get(admin, `/hr/months/${NEXT}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    const v = view.body as Json;
    const m = await monthRow(nextId);
    expect(v).toMatchObject({
      id: nextId,
      period: NEXT,
      status: "proposed",
      buildSeq: 1,
      confirmationSeq: 0,
      headcount: 1,
      unrouted: [],
      withoutTerms: [],
      snapshotHash: m.snapshot_hash,
      approval: { id: m.approval_request_id, status: "pending" },
    });
    expect(v.routes).toHaveLength(1);
    const route = v.routes[0];
    expect(route).toMatchObject({ routeId, name: ROUTE_NAME, kind: "direct", payByDay: 28, headcount: 1 });
    expect(route.pay).toEqual({ EUR: 150_000 });
    expect(route.people).toEqual([
      {
        personId,
        displayName: PERSON_NAME,
        lines: [
          {
            personId,
            routeId,
            kind: "base",
            amountMinor: 150_000,
            currency: "EUR",
            breakdown: "1,500.00 EUR monthly",
            source: "terms",
          },
        ],
        totals: { EUR: 150_000 },
        // The last confirmed month (2026-12) paid the same.
        previous: { EUR: 150_000 },
      },
    ]);

    // The card's route field is the same total (one source: the stored output).
    const [card] = await rows("select fields from app.message_cards where message_id = $1", [
      m.card_message_id,
    ]);
    expect(card!.fields).toEqual(expect.arrayContaining([{ label: ROUTE_NAME, value: "1,500.00 EUR" }]));
    const [approval] = await rows("select action_hash from app.approval_requests where id = $1", [
      m.approval_request_id,
    ]);
    expect(v.approval.actionHash).toBe(approval!.action_hash);
  });

  it("GET /hr/months lists months newest first with status and totals; members get 403", async () => {
    const res = await get(admin, "/hr/months");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const list = res.body as unknown as Json[];
    expect(list.map((m) => [m.period, m.status])).toEqual([
      [NEXT, "proposed"],
      [PERIOD, "confirmed"],
    ]);
    expect(list[0]).toMatchObject({ id: nextId, headcount: 1, totals: { EUR: 150_000 }, buildSeq: 1 });
    expect(list[1]).toMatchObject({ id: monthId, confirmationSeq: 1, totals: { EUR: 150_000 } });
    expect(JSON.stringify(list)).not.toContain(PERSON_NAME);

    const asMember = await get(member, "/hr/months");
    expect(asMember.status).toBe(403);
    expect(asMember.body).toMatchObject({ error: { code: "manager_only" } });
    expect((await get(member, `/hr/months/${NEXT}`)).status).toBe(403);
  });

  it("deciding the view's approval through /approvals/:id/decision confirms exactly like the card", async () => {
    const v = (await get(admin, `/hr/months/${NEXT}`)).body as Json;
    const res = await post(admin, `/approvals/${v.approval.id}/decision`, {
      outcome: "approved",
      actionHash: v.approval.actionHash,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = (await get(admin, `/hr/months/${NEXT}`)).body as Json;
    expect(after).toMatchObject({ status: "confirmed", confirmationSeq: 1, approval: { status: "applied" } });
    expect(after.confirmedAt).not.toBeNull();
    expect(await rows("select id from app.hr_payouts where month_id = $1", [nextId])).toHaveLength(1);
    expect(
      await rows("select id from app.hr_ledger where month_id = $1 and stage = 'confirmed'", [nextId]),
    ).toHaveLength(1);
    expect(await audits("hr.month_confirmed")).toHaveLength(2);
  });

  it("a period never built is 404 month_not_found", async () => {
    const res = await get(admin, "/hr/months/2030-05");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "month_not_found" } });
  });
});
