import { addDays, HR_TOOL_SENTENCES } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addPerson } from "../../testing-hr";
import { type HrAgentStack, type Json, startHrAgentStack } from "../../testing-hr-agent";
import { TAINTED_WARNING } from "../hr/change-kind";
import { localDateOf } from "../hr/time-zone";

/**
 * 07.19-17 (HRC-08; D-26, D-30, D-36, D-39, PD-18, PD-19; ADR-0054): the HR agent's two write tools on the Agent
 * Channel API. `ocw_hr_propose` stores an `hr.change` proposal and posts ONE `hr` card in the manager's DM; nothing
 * changes until a manager confirms it. `ocw_hr_ask` sends a manager's question to a person as an attributed platform
 * post. 07.20-14 (HRT-02, HRT-05; D-07, D-32, RD-08, PD-09 … PD-11): the same tool turns a person's clock fix or
 * time-off request into a card that person confirms, and a manager's correction or decision into a card in the manager's
 * DM. Real PostgreSQL + pg-boss; every name and amount is fictional.
 */

let s: HrAgentStack;
let adaDmId: string;
let channelId: string;

const hrCall = (verb: string, event: Json, body: Json = {}) =>
  s.cell(`/hr/${verb}`, { eventId: event.eventId, agentId: event.agent.id, ...body });
const rows = async (q: string, params: unknown[] = []) => (await s.su.query(q, params)).rows as Json[];
const refused = (code: keyof typeof HR_TOOL_SENTENCES) => ({
  ok: false,
  code,
  sentence: HR_TOOL_SENTENCES[code],
});

const adaTurn = () => s.turnOf(s.admin, adaDmId, s.agentId);
const maraTurn = async () => s.turnOf(s.mara, await s.dmWith(s.mara, s.agentId), s.agentId);
const adaChannel = () => s.turnOf(s.admin, channelId, s.agentId, `@${s.agentHandle} please`);

/** The Worker raise as the model writes it (an `HrChange`). */
const raise = () => ({
  kind: "terms.add",
  personId: s.people.mara,
  terms: {
    effectiveFrom: "2027-01-01",
    basis: "monthly",
    amountMinor: 130_000,
    currency: "USD",
    routeId: s.routes.provider,
    reason: "Raise to Worker",
  },
});

/** Decides an approval through the approvals route as `who` with its stored hash. */
async function decide(approvalId: string, outcome: "approved" | "denied", who = s.admin) {
  const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return who.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
    outcome,
    actionHash: a!.action_hash,
  });
}

beforeAll(async () => {
  s = await startHrAgentStack();
  adaDmId = await s.dmWith(s.admin, s.agentId);
  const ch = await s.admin.request("POST", "/api/v1/channels", { name: "hr-desk", visibility: "public" });
  expect(ch.status, JSON.stringify(ch.body)).toBe(200);
  channelId = (ch.body as Json).id as string;
  const res = await s.admin.request("POST", `/api/v1/channels/${channelId}/members`, {
    kind: "agent",
    id: s.agentId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("ocw_hr_propose: the agent proposes, a manager confirms (D-26, D-39)", () => {
  let approvalId: string;
  let proposalId: string;
  let turnMessageId: string;

  it("a manager's DM turn stores one pending proposal and posts one hr card in that DM", async () => {
    const event = await adaTurn();
    turnMessageId = event.message.id as string;
    const before = await rows("select id from app.hr_terms where person_id = $1", [s.people.mara]);
    const res = await hrCall("propose", event, { change: raise() });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      personal: true,
      text: "Proposed: new terms for Mara Quill: 1,300.00 USD a month from 1 Jan 2027. A manager confirms it on the card.",
    });
    approvalId = res.body!.approvalId as string;
    expect(approvalId).toBeTruthy();

    const proposals = await rows(
      "select id, kind, status, person_id, requested_by_agent_id, requested_for_user_id, event_id, tainted, approval_request_id from app.hr_proposals",
    );
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      kind: "terms.add",
      status: "pending",
      person_id: s.people.mara,
      requested_by_agent_id: s.agentId,
      requested_for_user_id: s.adminId,
      event_id: event.eventId,
      tainted: false,
      approval_request_id: approvalId,
    });
    proposalId = proposals[0]!.id as string;

    // Nothing changed yet.
    expect(await rows("select id from app.hr_terms where person_id = $1", [s.people.mara])).toHaveLength(
      before.length,
    );

    const [approval] = await rows(
      "select kind, status, resource_id, card_message_id, card_warnings from app.approval_requests where id = $1",
      [approvalId],
    );
    expect(approval).toMatchObject({ kind: "hr.change", status: "pending", resource_id: proposalId });
    expect(approval!.card_warnings).toEqual([]);
    const cards = await rows(
      `select m.id, m.conversation_id, m.author_kind, m.author_id, c.kind, c.title, c.fields, c.actions, c.status,
              c.platform_owned
         from app.messages m join app.message_cards c on c.message_id = m.id
        where m.conversation_id = $1 and m.seq > (select seq from app.messages where id = $2)`,
      [adaDmId, turnMessageId],
    );
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card).toMatchObject({
      id: approval!.card_message_id,
      conversation_id: adaDmId,
      author_kind: "agent",
      author_id: s.agentId,
      kind: "hr",
      status: "pending",
      platform_owned: true,
      title: "HR change · Mara Quill",
    });
    expect(card.fields).toEqual([
      { label: "Person", value: "Mara Quill" },
      { label: "Change", value: "New pay terms: Raise to Worker" },
      { label: "Amount", value: "1,300.00 USD a month" },
      { label: "From", value: "1 Jan 2027" },
    ]);
    expect((card.actions as Json[]).map((a) => [a.kind, a.label])).toEqual([
      ["approve", "Confirm"],
      ["open", "Open in panel"],
    ]);
    expect((card.actions as Json[])[0]!.denyLabel).toBe("Not now");

    const [audit] = await rows(
      "select metadata from app.audit_events where action = 'hr.change_proposed' and resource_id = $1",
      [proposalId],
    );
    expect(audit!.metadata).toMatchObject({ proposalId, kind: "terms.add", approvalId, tainted: false });
    expect(JSON.stringify(audit!.metadata)).not.toContain("130000");
  });

  it("the manager confirms: one terms row by the HR agent for the manager, proposal applied, audited", async () => {
    const res = await decide(approvalId, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const terms = await rows(
      `select effective_from::text as from, basis, amount_minor::int as amount_minor, currency, reason, created_by,
              created_by_agent_id
         from app.hr_terms where person_id = $1 and effective_from = '2027-01-01'`,
      [s.people.mara],
    );
    expect(terms).toEqual([
      {
        from: "2027-01-01",
        basis: "monthly",
        amount_minor: 130_000,
        currency: "USD",
        reason: "Raise to Worker",
        created_by: s.adminId,
        created_by_agent_id: s.agentId,
      },
    ]);
    const [p] = await rows("select status, decided_at from app.hr_proposals where id = $1", [proposalId]);
    expect(p!.status).toBe("applied");
    expect(p!.decided_at).not.toBeNull();
    const [a] = await rows("select status from app.approval_requests where id = $1", [approvalId]);
    expect(a!.status).toBe("applied");
    const [audit] = await rows(
      "select metadata from app.audit_events where action = 'hr.change_applied' and resource_id = $1",
      [proposalId],
    );
    expect(audit!.metadata).toEqual({
      proposalId,
      kind: "terms.add",
      personId: s.people.mara,
      approvalId,
    });
  });

  it("Not now denies it: nothing written, the proposal denied", async () => {
    const event = await adaTurn();
    const res = await hrCall("propose", event, {
      change: { ...raise(), terms: { ...raise().terms, effectiveFrom: "2027-03-01", amountMinor: 140_000 } },
    });
    expect(res.body).toMatchObject({ ok: true });
    const id = res.body!.approvalId as string;
    expect((await decide(id, "denied")).status).toBe(200);
    expect(
      await rows("select id from app.hr_terms where person_id = $1 and effective_from = '2027-03-01'", [
        s.people.mara,
      ]),
    ).toEqual([]);
    const [p] = await rows("select status from app.hr_proposals where approval_request_id = $1", [id]);
    expect(p!.status).toBe("denied");
  });

  it("a change that is not an HrChange is invalid and stores nothing", async () => {
    const event = await adaTurn();
    const before = await rows("select id from app.hr_proposals");
    for (const change of [
      // The flat shape the model might guess (no `terms` object).
      { kind: "terms.add", personId: s.people.mara, effectiveFrom: "2027-01-01", basis: "monthly" },
      { kind: "salary.double", personId: s.people.mara },
      { ...raise(), terms: { ...raise().terms, amountMinor: -5 } },
    ]) {
      const res = await hrCall("propose", event, { change });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual(refused("invalid"));
    }
    expect(await rows("select id from app.hr_proposals")).toHaveLength(before.length);
  });

  it("a member's turn is manager_only; a manager in a channel is personal_dm_only", async () => {
    const before = await rows("select id from app.hr_proposals");
    const member = await hrCall("propose", await maraTurn(), { change: raise() });
    expect(member.body).toEqual(refused("manager_only"));
    const channel = await hrCall("propose", await adaChannel(), { change: raise() });
    expect(channel.body).toEqual(refused("personal_dm_only"));
    expect(await rows("select id from app.hr_proposals")).toHaveLength(before.length);
    // Both refusals are denied claims with their code (ids only).
    const denied = await rows(
      "select reason from app.agent_tool_calls where tool = 'ocw_hr_propose' and decision = 'denied' order by created_at",
    );
    expect(denied.map((d) => d.reason)).toEqual(expect.arrayContaining(["manager_only", "personal_dm_only"]));
  });

  it("a person the manager cannot find is not_found", async () => {
    const res = await hrCall("propose", await adaTurn(), {
      change: { ...raise(), personId: "00000000-0000-4000-8000-000000000001" },
    });
    expect(res.body).toEqual(refused("not_found"));
  });
});

describe("ocw_hr_ask: a manager's question to a person, as the platform (D-30, PD-19)", () => {
  const QUESTION = "Did you agree an extra this month?";

  it("a manager's untainted DM turn records one question and the platform posts it in the person's DM", async () => {
    const event = await adaTurn();
    const res = await hrCall("ask", event, { personId: s.people.mara, question: QUESTION });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ ok: true });
    const questions = await rows(
      `select id, kind, person_id, target_user_id, asked_by_user_id, asked_by_agent_id, text, status
         from app.hr_questions where kind = 'free'`,
    );
    expect(questions).toHaveLength(1);
    const q = questions[0]!;
    expect(q).toMatchObject({
      kind: "free",
      person_id: s.people.mara,
      target_user_id: s.maraId,
      asked_by_user_id: s.adminId,
      asked_by_agent_id: s.agentId,
      text: QUESTION,
      status: "open",
    });

    expect(await s.stack.built.core.jobs.drain("hr.notify")).toBe(1);
    const maraDm = await s.dmWith(s.mara, s.agentId);
    const posts = await rows(
      "select id, body, author_kind, author_id from app.messages where conversation_id = $1 and body like 'Question from HR%'",
      [maraDm],
    );
    expect(posts).toEqual([
      {
        id: expect.any(String),
        body: `Question from HR (asked by Ada Fernhill): ${QUESTION}`,
        author_kind: "agent",
        author_id: s.agentId,
      },
    ]);
    const [after] = await rows("select conversation_id, message_id from app.hr_questions where id = $1", [
      q.id,
    ]);
    expect(after).toEqual({ conversation_id: maraDm, message_id: posts[0]!.id });

    const [audit] = await rows(
      "select metadata from app.audit_events where action = 'hr.question_asked' and resource_id = $1",
      [q.id],
    );
    expect(audit!.metadata).toMatchObject({
      questionId: q.id,
      personId: s.people.mara,
      eventId: event.eventId,
    });
    expect(JSON.stringify(audit!.metadata)).not.toContain("extra");
  });

  it("a person without an account is no_account", async () => {
    const res = await hrCall("ask", await adaTurn(), { personId: s.people.kai, question: QUESTION });
    expect(res.body).toEqual(refused("no_account"));
  });

  it("a tainted turn is refused (tainted) and records nothing", async () => {
    const event = await adaTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [event.eventId]);
    const before = await rows("select id from app.hr_questions");
    const res = await hrCall("ask", event, { personId: s.people.mara, question: QUESTION });
    expect(res.body).toEqual(refused("tainted"));
    expect(await rows("select id from app.hr_questions")).toHaveLength(before.length);
  });

  it("at most two asks per turn: the third is limit_reached", async () => {
    const event = await adaTurn();
    const one = await hrCall("ask", event, { personId: s.people.mara, question: "First question?" });
    const two = await hrCall("ask", event, { personId: s.people.xavi, question: "Second question?" });
    const three = await hrCall("ask", event, { personId: s.people.mara, question: "Third question?" });
    expect([one.body!.ok, two.body!.ok]).toEqual([true, true]);
    expect(three.body).toEqual(refused("limit_reached"));
    expect(await rows("select id from app.hr_questions where text = 'Third question?'")).toEqual([]);
  });

  it("a member's turn is manager_only; a manager outside a 1:1 DM is personal_dm_only", async () => {
    const member = await hrCall("ask", await maraTurn(), { personId: s.people.xavi, question: QUESTION });
    expect(member.body).toEqual(refused("manager_only"));
    const channel = await hrCall("ask", await adaChannel(), { personId: s.people.mara, question: QUESTION });
    expect(channel.body).toEqual(refused("personal_dm_only"));
  });
});

describe("07.20-14: ocw_hr_propose for the clock and time off, confirmed on a card (D-07, D-32, RD-08)", () => {
  let today: string;
  let yesterday: string;
  let twoDaysAgo: string;
  let maraDmId: string;
  let maraAbsenceId: string;

  const xaviTurn = async () => s.turnOf(s.xavi, await s.dmWith(s.xavi, s.agentId), s.agentId);
  const approvalOf = async (id: string) =>
    (
      await rows(
        `select a.kind, a.status, a.resource_id, a.requested_for_user_id, a.card_warnings, m.conversation_id
           from app.approval_requests a left join app.messages m on m.id = a.card_message_id where a.id = $1`,
        [id],
      )
    )[0]!;
  const correctionOf = async (approvalId: string) =>
    (
      await rows(
        `select id, status, step, via, tainted, requested_by_user_id, requested_by_agent_id
           from app.hr_time_corrections where approval_request_id = $1`,
        [approvalId],
      )
    )[0]!;
  const notifyJobs = (key: string, id: string) =>
    rows("select data from pgboss.job where name = 'hr.time_notify' and data->>$1 = $2 order by created_on", [
      key,
      id,
    ]);
  const fixClockOut = (date: string, time = "18:00", personId?: string) => ({
    change: {
      kind: "time.correct",
      ...(personId ? { personId } : {}),
      date,
      add: [{ kind: "clock_out", time }],
      voidIds: [],
      reason: "Left at six",
    },
  });
  const statusOf = async (table: "hr_time_corrections" | "hr_absences", id: string) =>
    (await rows(`select status from app.${table} where id = $1`, [id]))[0]!.status as string;

  beforeAll(async () => {
    today = localDateOf(new Date(), await s.zoneOf(s.people.mara));
    yesterday = addDays(today, -1);
    twoDaysAgo = addDays(today, -2);
    maraDmId = await s.dmWith(s.mara, s.agentId);
    await s.tap(s.people.mara, "clock_in", yesterday, "09:00");
    await s.tap(s.people.xavi, "clock_in", yesterday, "09:00");
    await s.tap(s.people.mara, "clock_in", twoDaysAgo, "09:00");
  });

  it("Mara's own time.correct: an hr.time_correct card in her DM, decided by her, applied on her monitor day", async () => {
    const res = await hrCall("propose", await maraTurn(), fixClockOut(yesterday));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      personal: true,
      text: "I put the change on a card for you to confirm.",
    });
    const approvalId = res.body!.approvalId as string;
    expect(await approvalOf(approvalId)).toMatchObject({
      kind: "hr.time_correct",
      status: "pending",
      requested_for_user_id: s.maraId,
      conversation_id: maraDmId,
      card_warnings: [],
    });
    const correction = await correctionOf(approvalId);
    expect(correction).toMatchObject({
      status: "pending",
      step: "person",
      via: "agent",
      tainted: false,
      requested_by_user_id: s.maraId,
      requested_by_agent_id: s.agentId,
    });
    const [card] = await rows(
      `select c.fields from app.approval_requests a join app.message_cards c on c.message_id = a.card_message_id
        where a.id = $1`,
      [approvalId],
    );
    expect(card!.fields).toEqual(
      expect.arrayContaining([{ label: "Requested by", value: "Mara Quill, via the HR agent" }]),
    );
    // A manager cannot decide the person's step; Mara confirms and it applies at once.
    expect((await decide(approvalId, "approved", s.admin)).status).toBe(404);
    const confirm = await decide(approvalId, "approved", s.mara);
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);
    expect(await statusOf("hr_time_corrections", correction.id)).toBe("applied");
    expect(
      await rows("select kind from app.hr_time_events where correction_id = $1 and kind = 'clock_out'", [
        correction.id,
      ]),
    ).toHaveLength(1);
  });

  it("Xavi's own correction on a deduct day: his Confirm moves it to a manager", async () => {
    const res = await hrCall("propose", await xaviTurn(), fixClockOut(yesterday, "17:00"));
    expect(res.body).toMatchObject({ ok: true });
    const approvalId = res.body!.approvalId as string;
    const correction = await correctionOf(approvalId);
    expect((await decide(approvalId, "approved", s.xavi)).status).toBe(200);
    const [after] = await rows("select status, step from app.hr_time_corrections where id = $1", [
      correction.id,
    ]);
    expect(after).toEqual({ status: "pending", step: "manager" });
    expect((await notifyJobs("correctionId", correction.id)).map((j) => j.data.step)).toContain(
      "correction_review",
    );
  });

  it("a manager's time.correct about Mara: a card in the manager's DM, applied at once, Mara told", async () => {
    const res = await hrCall("propose", await adaTurn(), fixClockOut(twoDaysAgo, "17:30", s.people.mara));
    expect(res.body).toMatchObject({ ok: true, text: "I put the change on a card for you to confirm." });
    const approvalId = res.body!.approvalId as string;
    expect(await approvalOf(approvalId)).toMatchObject({
      kind: "hr.time_correct",
      requested_for_user_id: s.adminId,
      conversation_id: adaDmId,
    });
    const correction = await correctionOf(approvalId);
    expect(correction).toMatchObject({ step: "manager", requested_by_user_id: s.adminId });
    expect((await decide(approvalId, "approved", s.admin)).status).toBe(200);
    expect(await statusOf("hr_time_corrections", correction.id)).toBe("applied");
    expect((await notifyJobs("correctionId", correction.id)).map((j) => j.data.step)).toContain(
      "time_corrected",
    );
  });

  it("Mara's absence.request: a proposed absence and an hr.absence_request card she confirms", async () => {
    const res = await hrCall("propose", await maraTurn(), {
      change: { kind: "absence.request", typeKey: "vacation", from: "2031-06-02", to: "2031-06-03" },
    });
    expect(res.body).toMatchObject({
      ok: true,
      personal: true,
      text: "I put the request on a card for you to confirm.",
    });
    const approvalId = res.body!.approvalId as string;
    const approval = await approvalOf(approvalId);
    expect(approval).toMatchObject({
      kind: "hr.absence_request",
      requested_for_user_id: s.maraId,
      conversation_id: maraDmId,
    });
    maraAbsenceId = approval.resource_id as string;
    const [proposed] = await rows(
      "select status, via, requested_by_user_id, requested_by_agent_id from app.hr_absences where id = $1",
      [maraAbsenceId],
    );
    expect(proposed).toEqual({
      status: "proposed",
      via: "agent",
      requested_by_user_id: s.maraId,
      requested_by_agent_id: s.agentId,
    });
    expect((await decide(approvalId, "approved", s.mara)).status).toBe(200);
    expect(await statusOf("hr_absences", maraAbsenceId)).toBe("requested");
    expect((await notifyJobs("absenceId", maraAbsenceId)).map((j) => j.data.step)).toContain(
      "absence_review",
    );
  });

  it("a manager's absence.decide: a second card in the manager's DM; deciding it closes the managers' review", async () => {
    // The managers' review request opens first (the queued absence_review).
    await s.stack.built.core.jobs.drain("hr.time_notify");
    const [review] = await rows(
      "select id from app.approval_requests where kind = 'hr.absence_decide' and resource_id = $1 and status = 'pending'",
      [maraAbsenceId],
    );
    expect(review).toBeDefined();
    const res = await hrCall("propose", await adaTurn(), {
      change: { kind: "absence.decide", absenceId: maraAbsenceId },
    });
    expect(res.body).toMatchObject({ ok: true, text: "I put it on a card for you to decide." });
    const approvalId = res.body!.approvalId as string;
    expect(await approvalOf(approvalId)).toMatchObject({
      kind: "hr.absence_decide",
      requested_for_user_id: s.adminId,
      conversation_id: adaDmId,
    });
    expect((await decide(approvalId, "approved", s.admin)).status).toBe(200);
    expect(await statusOf("hr_absences", maraAbsenceId)).toBe("approved");
    const [closed] = await rows("select status from app.approval_requests where id = $1", [review!.id]);
    expect(closed!.status).not.toBe("pending");
  });

  it("refusals use the fixed sentences and store nothing", async () => {
    const corrections = await rows("select id from app.hr_time_corrections");
    // Naming someone else, or deciding time off, is a manager's.
    const other = await hrCall("propose", await maraTurn(), fixClockOut(yesterday, "18:00", s.people.xavi));
    expect(other.body).toEqual(refused("manager_only"));
    const decideOwn = await hrCall("propose", await maraTurn(), {
      change: { kind: "absence.decide", absenceId: maraAbsenceId },
    });
    expect(decideOwn.body).toEqual(refused("manager_only"));
    // A time that has not happened yet; a clock-out with nothing to close.
    const future = await hrCall("propose", await maraTurn(), fixClockOut(addDays(today, 1), "08:00"));
    expect(future.body).toEqual(refused("future_time"));
    const outOfOrder = await hrCall("propose", await maraTurn(), fixClockOut(addDays(today, -5), "17:00"));
    expect(outOfOrder.body).toEqual(refused("correction_invalid"));
    expect(await rows("select id from app.hr_time_corrections")).toHaveLength(corrections.length);
    // Time off on days she already has.
    const overlap = await hrCall("propose", await maraTurn(), {
      change: { kind: "absence.request", typeKey: "vacation", from: "2031-06-03", to: "2031-06-04" },
    });
    expect(overlap.body).toEqual(refused("absence_overlap"));
    // A request already cancelled.
    const cancelled = await s.absence(s.people.mara, {
      typeKey: "vacation",
      from: "2031-09-01",
      to: "2031-09-01",
      status: "cancelled",
    });
    const gone = await hrCall("propose", await adaTurn(), {
      change: { kind: "absence.decide", absenceId: cancelled },
    });
    expect(gone.body).toEqual(refused("not_pending"));
    // Outside a 1:1 DM.
    expect((await hrCall("propose", await adaChannel(), fixClockOut(yesterday))).body).toEqual(
      refused("personal_dm_only"),
    );
  });

  it("a tainted turn's proposal is marked and its card warns", async () => {
    const event = await maraTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [event.eventId]);
    const res = await hrCall("propose", event, {
      change: { kind: "absence.request", typeKey: "personal", from: "2031-10-06", to: "2031-10-06" },
    });
    expect(res.body).toMatchObject({ ok: true });
    const approval = await approvalOf(res.body!.approvalId as string);
    expect(approval.card_warnings).toEqual([TAINTED_WARNING]);
    const [row] = await rows("select tainted from app.hr_absences where id = $1", [approval.resource_id]);
    expect(row!.tainted).toBe(true);
  });

  it("the 07.19 kinds still take the manager-only hr.change path", async () => {
    expect((await hrCall("propose", await maraTurn(), { change: raise() })).body).toEqual(
      refused("manager_only"),
    );
    const res = await hrCall("propose", await adaTurn(), {
      change: { ...raise(), terms: { ...raise().terms, effectiveFrom: "2027-06-01" } },
    });
    expect(res.body).toMatchObject({ ok: true });
    expect((await approvalOf(res.body!.approvalId as string)).kind).toBe("hr.change");
  });

  it("nobody decides their own time off: a manager's absence.decide on their own request is refused", async () => {
    const ada = await addPerson(s.admin, {
      displayName: "Ada Fernhill",
      startDate: "2026-01-01",
      groupIds: [s.groups.spain],
      userId: s.adminId,
    });
    const own = await s.absence(ada.id as string, {
      typeKey: "vacation",
      from: "2031-11-03",
      to: "2031-11-03",
      status: "requested",
    });
    const res = await hrCall("propose", await adaTurn(), {
      change: { kind: "absence.decide", absenceId: own },
    });
    expect(res.body).toEqual(refused("manager_only"));
  });
});
