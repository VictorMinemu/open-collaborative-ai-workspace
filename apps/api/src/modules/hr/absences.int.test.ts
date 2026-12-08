import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, type HrStack, setupHr, startHrStack } from "../../testing-hr";
import { ABSENCE_WAITING_TEXT, absenceDecidedText } from "./time-text";

/**
 * 07.20-09 (HRT-05; D-07, D-28, D-29, D-41, PD-11 … PD-15, PD-20, PD-24, PD-27; ADR-0055): time off. A person asks for
 * days off in the panel, the `hr.time_notify absence_review` job puts ONE `hr.absence_decide` card in front of the
 * managers (dates, working days, balance before → after, who else is away), a manager's Approve is one audited call,
 * the person is told in their DM and the month is queued (`hr.time_changed`). Real PostgreSQL; every name is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let adminId: string;
let agentId: string;
let latamId: string;
let spainId: string;
let ana: { client: TestClient; userId: string; personId: string };
let ben: { client: TestClient; userId: string; personId: string };

const rows = async (q: string, params: unknown[] = []) => (await su.query(q, params)).rows as Json[];
const requestOff = (as: TestClient, body: Json) => as.request("POST", "/api/v1/hr/absences", body);
const drainNotify = () => stack.built.core.jobs.drain("hr.time_notify");
const resend = (data: Json) =>
  stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
    stack.built.core.jobs.sendInTx(tx, "hr.time_notify", data as never),
  );
async function decide(as: TestClient, approvalId: string, outcome: "approved" | "denied") {
  const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return as.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
    outcome,
    actionHash: a!.action_hash,
  });
}
const requestsFor = (absenceId: string, kind = "hr.absence_decide") =>
  rows(
    "select id, status, result_code, card_message_id, requested_for_user_id, card_warnings from app.approval_requests where kind = $2 and resource_id = $1 order by created_at, id",
    [absenceId, kind],
  );
const notifyJobs = (absenceId: string) =>
  rows(
    "select data from pgboss.job where name = 'hr.time_notify' and data->>'absenceId' = $1 order by created_on",
    [absenceId],
  );
const changedJobs = (personId: string) =>
  rows(
    "select data from pgboss.job where name = 'hr.time_changed' and data->>'personId' = $1 order by created_on",
    [personId],
  );
const cardOf = async (messageId: string) =>
  (
    await rows(
      `select m.id, m.conversation_id, m.author_kind, m.author_id, m.body, c.kind as card_kind, c.title, c.fields, c.actions
         from app.messages m left join app.message_cards c on c.message_id = m.id where m.id = $1`,
      [messageId],
    )
  )[0]!;
async function agentDmOf(userId: string): Promise<string | null> {
  const [row] = await rows(
    `select c.id from app.conversations c
       join app.conversation_members u on u.conversation_id = c.id and u.member_kind = 'user' and u.member_id = $1
       join app.conversation_members a on a.conversation_id = c.id and a.member_kind = 'agent' and a.member_id = $2
      where c.kind = 'dm'`,
    [userId, agentId],
  );
  return (row?.id as string | undefined) ?? null;
}
const messagesIn = (conversationId: string) =>
  rows("select id, author_kind, author_id, body from app.messages where conversation_id = $1 order by seq", [
    conversationId,
  ]);

/** A member linked to an active HR person in `groupId`. */
async function hrMember(name: string, groupId: string) {
  const { client, userId } = await addMember(stack, admin, name);
  const person = await addPerson(admin, {
    displayName: name,
    userId,
    startDate: "2025-01-01",
    groupIds: [groupId],
  });
  return { client, userId, personId: person.id as string };
}

/** Sets a group's (or the organization's, `groupId` null) policy for `typeKey` as the superuser. */
async function setPolicy(
  typeKey: string,
  groupId: string | null,
  days: number | null,
  cap: number | null = 0,
) {
  const updated = await su.query(
    `update app.hr_absence_policies set days_per_year_halves = $3, carry_over_cap_halves = $4
      where organization_id = $1 and type_key = $2 and group_id is not distinct from $5`,
    [orgId, typeKey, days, cap, groupId],
  );
  if (updated.rowCount === 0) {
    await su.query(
      `insert into app.hr_absence_policies (organization_id, type_key, group_id, days_per_year_halves, carry_over_cap_halves)
       values ($1, $2, $5, $3, $4)`,
      [orgId, typeKey, days, cap, groupId],
    );
  }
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
  await setupHr(admin, "A");
  const [owner] = await rows(
    "select user_id from app.org_members where organization_id = $1 and role = 'admin' limit 1",
    [orgId],
  );
  adminId = owner!.user_id;
  agentId = ((await admin.request("GET", "/api/v1/hr/settings")).body as Json).agentId;
  const groups = (await admin.request("GET", "/api/v1/hr/groups")).body as unknown as Json[];
  latamId = groups.find((g) => g.name === "LatAm")!.id;
  spainId = groups.find((g) => g.name === "Spain")!.id;
  ana = await hrMember("Ana Ruiz", latamId);
  ben = await hrMember("Ben Hollow", latamId);
  await setPolicy("vacation", latamId, 44);
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("Ana asks for three days off and a manager approves them with one press (D-28, PD-11, PD-20)", () => {
  let absenceId: string;
  let approvalId: string;

  it("POST /hr/absences → requested, via the panel, 6 working halves; audited with ids only", async () => {
    const res = await requestOff(ana.client, {
      typeKey: "vacation",
      from: "2031-03-03",
      to: "2031-03-05",
      note: "Family trip",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    absenceId = body.id;
    expect(body).toMatchObject({
      personId: ana.personId,
      typeKey: "vacation",
      from: "2031-03-03",
      to: "2031-03-05",
      halfStart: false,
      halfEnd: false,
      note: "Family trip",
      status: "requested",
      via: "panel",
      tainted: false,
      requestedBy: { userId: ana.userId, agentId: null, label: "Ana Ruiz" },
      decidedBy: null,
      workingHalves: 6,
      approvalId: null,
    });
    const audits = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.absence_requested'",
      [orgId],
    );
    expect(audits.map((a) => a.metadata)).toEqual([
      { absenceId, personId: ana.personId, typeKey: "vacation" },
    ]);
  });

  it("queues one absence_review; draining opens one hr.absence_decide card in the manager's DM; a rerun adds nothing", async () => {
    expect((await notifyJobs(absenceId)).map((j) => j.data)).toEqual([
      { organizationId: orgId, step: "absence_review", questionId: null, correctionId: null, absenceId },
    ]);
    expect(await drainNotify()).toBeGreaterThanOrEqual(1);
    const reqs = await requestsFor(absenceId);
    expect(reqs).toHaveLength(1);
    approvalId = reqs[0]!.id;
    expect(reqs[0]).toMatchObject({ status: "pending", requested_for_user_id: null });
    const [row] = await rows("select approval_request_id from app.hr_absences where id = $1", [absenceId]);
    expect(row!.approval_request_id).toBe(approvalId);

    const card = await cardOf(reqs[0]!.card_message_id);
    expect(card.conversation_id).toBe(await agentDmOf(adminId));
    expect(card).toMatchObject({ author_kind: "agent", author_id: agentId, card_kind: "hr" });
    expect(card.fields).toEqual([
      { label: "Person", value: "Ana Ruiz" },
      { label: "Type", value: "Vacation" },
      { label: "Dates", value: "Mon 3 – Wed 5 Mar 2031" },
      { label: "Working days", value: "3 working days" },
      { label: "Balance", value: "22 → 19 days" },
      { label: "Also away", value: "nobody" },
      { label: "Note", value: "Family trip" },
    ]);

    await resend({
      organizationId: orgId,
      step: "absence_review",
      questionId: null,
      correctionId: null,
      absenceId,
    });
    await drainNotify();
    expect(await requestsFor(absenceId)).toHaveLength(1);
  });

  it("Ben cannot decide it (404) and cannot read it in his own absences", async () => {
    expect((await decide(ben.client, approvalId, "approved")).status).toBe(404);
    expect((await ana.client.request("GET", `/api/v1/approvals/${approvalId}`)).status).toBe(404);
    const mine = await ben.client.request("GET", "/api/v1/hr/absences/mine?year=2031");
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect((mine.body as Json).absences).toEqual([]);
  });

  it("Ana cannot decide her own request (404)", async () => {
    expect((await decide(ana.client, approvalId, "approved")).status).toBe(404);
  });

  it("the manager approves: approved, decided by the manager, the month queued, the decision audited", async () => {
    const res = await decide(admin, approvalId, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [a] = await rows("select status from app.approval_requests where id = $1", [approvalId]);
    expect(a!.status).toBe("applied");
    const [row] = await rows(
      "select status, decided_by_user_id, decided_at from app.hr_absences where id = $1",
      [absenceId],
    );
    expect(row).toMatchObject({ status: "approved", decided_by_user_id: adminId });
    expect(row!.decided_at).not.toBeNull();
    expect((await changedJobs(ana.personId)).map((j) => j.data)).toEqual([
      { organizationId: orgId, personId: ana.personId, from: "2031-03-03", to: "2031-03-05" },
    ]);
    const audits = await rows(
      "select metadata from app.audit_events where organization_id = $1 and action = 'hr.absence_decided'",
      [orgId],
    );
    expect(audits.map((x) => x.metadata)).toEqual([{ absenceId, outcome: "approved" }]);
    expect((await decide(admin, approvalId, "approved")).status).toBe(409);
  });

  it("draining absence_decided tells Ana in her DM with the HR agent, once", async () => {
    // Two absence_review jobs: the request's and the rerun above; one absence_decided from the decision.
    expect((await notifyJobs(absenceId)).map((j) => j.data.step)).toEqual([
      "absence_review",
      "absence_review",
      "absence_decided",
    ]);
    await drainNotify();
    await resend({
      organizationId: orgId,
      step: "absence_decided",
      questionId: null,
      correctionId: null,
      absenceId,
    });
    await drainNotify();
    const dm = await agentDmOf(ana.userId);
    expect(dm).not.toBeNull();
    const text = absenceDecidedText("approved", "2031-03-03", "2031-03-05");
    expect(text).toBe("Your time off for Mon 3 – Wed 5 Mar 2031 was approved.");
    const posts = (await messagesIn(dm!)).filter((m) => m.body === text);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ author_kind: "agent", author_id: agentId });
  });

  it("GET /hr/absences/mine shows 19 days left and the approved request", async () => {
    const res = await ana.client.request("GET", "/api/v1/hr/absences/mine?year=2031");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Json;
    expect(body.year).toBe(2031);
    const vacation = (body.balances as Json[]).find((b) => b.typeKey === "vacation");
    expect(vacation).toMatchObject({
      set: true,
      entitlementHalves: 44,
      carryHalves: 0,
      approvedHalves: 6,
      requestedHalves: 0,
      remainingHalves: 38,
      afterRequestedHalves: 38,
    });
    expect((body.absences as Json[]).map((x) => [x.id, x.status])).toEqual([[absenceId, "approved"]]);
  });
});

describe("a manager rejects a request (D-28)", () => {
  it("rejected, Ana told it was not approved, nothing queued for the month", async () => {
    const res = await requestOff(ana.client, { typeKey: "vacation", from: "2031-04-07", to: "2031-04-08" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const id = (res.body as Json).id;
    await drainNotify();
    const [req] = await requestsFor(id);
    expect((await decide(admin, req!.id, "denied")).status).toBe(200);
    const [row] = await rows("select status, decided_by_user_id from app.hr_absences where id = $1", [id]);
    expect(row).toMatchObject({ status: "rejected", decided_by_user_id: adminId });
    expect((await changedJobs(ana.personId)).map((j) => j.data.from)).toEqual(["2031-03-03"]);
    await drainNotify();
    const text = absenceDecidedText("rejected", "2031-04-07", "2031-04-08");
    expect(text).toBe(
      "Your time off for Mon 7 – Tue 8 Apr 2031 was not approved. You can ask an HR manager why.",
    );
    const posts = (await messagesIn((await agentDmOf(ana.userId))!)).filter((m) => m.body === text);
    expect(posts).toHaveLength(1);
  });
});

describe("refusals (PD-11, PD-15)", () => {
  it("an overlapping request is 409 absence_overlap and nothing is written", async () => {
    const before = await rows("select count(*)::int as n from app.hr_absences");
    const res = await requestOff(ana.client, { typeKey: "sick", from: "2031-03-05", to: "2031-03-06" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "absence_overlap" } });
    expect(await rows("select count(*)::int as n from app.hr_absences")).toEqual(before);
  });

  it("a weekend only is 400 no_working_days; an unknown type is 400 unknown_absence_type", async () => {
    const weekend = await requestOff(ana.client, {
      typeKey: "vacation",
      from: "2031-03-08",
      to: "2031-03-09",
    });
    expect(weekend.status).toBe(400);
    expect(weekend.body).toMatchObject({ error: { code: "no_working_days" } });
    const unknown = await requestOff(ana.client, {
      typeKey: "sabbatical",
      from: "2031-05-05",
      to: "2031-05-05",
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ error: { code: "unknown_absence_type" } });
  });

  it("someone without an HR record gets 404 no_record", async () => {
    const { client } = await addMember(stack, admin, "Cleo Marsh");
    const res = await requestOff(client, { typeKey: "vacation", from: "2031-05-05", to: "2031-05-05" });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "no_record" } });
  });
});

describe("a managers' conversation someone else reads gets a pointer only (PD-27)", () => {
  it("opens the request without a card and posts the fixed sentence", async () => {
    const ch = await admin.request("POST", "/api/v1/channels", { name: "hr-leads", visibility: "private" });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    const channelId = (ch.body as Json).id as string;
    for (const m of [
      { kind: "agent", id: agentId },
      { kind: "user", id: ben.userId },
    ]) {
      const add = await admin.request("POST", `/api/v1/channels/${channelId}/members`, m);
      expect(add.status, JSON.stringify(add.body)).toBe(200);
    }
    const set = await admin.request("PATCH", "/api/v1/hr/settings", { managersConversationId: channelId });
    expect(set.status, JSON.stringify(set.body)).toBe(200);

    const res = await requestOff(ben.client, { typeKey: "personal", from: "2031-06-02", to: "2031-06-02" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const id = (res.body as Json).id;
    await drainNotify();
    const [req] = await requestsFor(id);
    expect(req).toMatchObject({ status: "pending", card_message_id: null });
    const posts = await messagesIn(channelId);
    expect(posts.map((m) => [m.author_kind, m.body])).toEqual([["agent", ABSENCE_WAITING_TEXT]]);
    expect(ABSENCE_WAITING_TEXT).toBe("A time-off request is waiting for an HR manager in HR → Absences.");
    // Restore the managers' DM for the cases that follow.
    await admin.request("PATCH", "/api/v1/hr/settings", { managersConversationId: null });
    // The Spain group exists for the policy cases (Task 2).
    expect(spainId).toBeTruthy();
  });
});
