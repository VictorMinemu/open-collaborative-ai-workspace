import { HR_TOOL_SENTENCES } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HrAgentStack, type Json, startHrAgentStack } from "../../testing-hr-agent";

/**
 * 07.19-17 (HRC-08; D-26, D-30, D-36, D-39, PD-18, PD-19; ADR-0054): the HR agent's two write tools on the Agent
 * Channel API. `ocw_hr_propose` stores an `hr.change` proposal and posts ONE `hr` card in the manager's DM; nothing
 * changes until a manager confirms it. `ocw_hr_ask` sends a manager's question to a person as an attributed platform
 * post. Real PostgreSQL + pg-boss; every name and amount is fictional.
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
