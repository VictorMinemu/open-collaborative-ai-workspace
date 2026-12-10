import { randomUUID } from "node:crypto";
import { ASK_FLAGS, ASK_LIMITS, ASK_SENTENCES, type AskRefusal, BUILTIN_TOOLS } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.24-08 (AGS2-03; D-10, D-11, D-12, D-31, D-35; T-0724-08-*): `POST /agent-channel/v1/questions` (`ocw_ask`) and the
 * question card's round trip. A bot asks the person of its turn one structured question; the platform posts a
 * platform-owned `question` card; only the asked person answers, once; the answer is that person's real message in the
 * card's place and the asking bot's next turn, tainted exactly when the question was asked after outside content.
 * Real PostgreSQL + Redis.
 *
 * Cast (organization A): Sam Lee owns the personal agent Nova; Scout is the organization's team bot (Sam's DM with it,
 * a group DM with Sam and Alex Kim, and `#ops` where Sam and Alex read). Organization B (Eve) has its own cell token.
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;

const ASK = BUILTIN_TOOLS.ask;
const QUESTION = "Which plan?";
const OPTIONS = ["Basic", "Pro"];

/** `who` writes in `conversationId`; `agentId`'s one delivered turn for that message. */
async function turnIn(
  who: TestClient,
  conversationId: string,
  agentId: string,
  body?: string,
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: body ?? `please look into it ${randomUUID().slice(0, 6)}`,
    }) as Promise<Res>,
  );
  return deliveredFor(msg.id as string, agentId);
}

/** `agentId`'s one delivered turn for `messageId`. */
async function deliveredFor(messageId: string, agentId: string): Promise<Json> {
  const rows = await mentionsOf(messageId, agentId);
  expect(rows, `one delivered turn of ${agentId}`).toHaveLength(1);
  return rows[0] as Json;
}

/** Every `agent.mention.v1` the cell got for `messageId` (for `agentId` only, when given). */
const mentionsOf = async (messageId: string, agentId?: string): Promise<Json[]> =>
  (
    await s.su.query(
      `select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1'
         and payload->'message'->>'id' = $2 and ($3::text is null or payload->'agent'->>'id' = $3)`,
      [`cell:${s.orgA}`, messageId, agentId ?? null],
    )
  ).rows.map((r) => r.payload as Json);

/** The cell's `ocw_ask` call for the delivered event `ev` (organization A's token by default). */
const ask = (ev: Json, extra: Json = {}, token?: string) =>
  s.cell(
    "/questions",
    { eventId: ev.eventId, agentId: ev.agent.id, question: QUESTION, options: OPTIONS, ...extra },
    ...(token ? [token] : []),
  );

const askOk = async (ev: Json, extra: Json = {}): Promise<Json> => {
  const body = await ok(ask(ev, extra));
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body;
};

const refusalOf = (code: AskRefusal) => ({ ok: false, code, sentence: ASK_SENTENCES[code] });

const questionRow = async (id: string) =>
  (await s.su.query("select * from app.agent_questions where id = $1", [id])).rows[0] as Json | undefined;

const messageRow = async (id: string) =>
  (
    await s.su.query(
      "select id, conversation_id, author_kind, author_id, body, thread_id, origin_kind, origin_ref, turn_event_id, answers_question_id from app.messages where id = $1",
      [id],
    )
  ).rows[0] as Json | undefined;

const turnRow = async (eventId: string) =>
  (await s.su.query("select * from app.agent_turns where event_id = $1", [eventId])).rows[0] as Json;

const toolCalls = async (eventId: string) =>
  (
    await s.su.query(
      "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
      [eventId, ASK],
    )
  ).rows as Json[];

/** The single card read (`GET /api/v1/cards/:messageId`), as `who` sees it. */
const cardRead = async (who: TestClient, messageId: string): Promise<Json> =>
  (await ok(who.request("GET", `/api/v1/cards/${messageId}`) as Promise<Res>)) as Json;

/** The card in `who`'s read of a flat conversation's messages. */
async function cardInList(who: TestClient, conversationId: string, messageId: string): Promise<Json> {
  const list = (await ok(
    who.request("GET", `/api/v1/conversations/${conversationId}/messages`) as Promise<Res>,
  )) as Json;
  const message = (list.messages as Json[]).find((m) => m.id === messageId);
  expect(message?.card, `the card ${messageId} in the list`).toBeTruthy();
  return message?.card as Json;
}

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.agent_usage_daily");
});

// ================================================================ Task 1 (tracer)

describe("tracer: Nova asks Sam in their DM; the question card shows for every viewer (D-10)", () => {
  let ev: Json;
  let asked: Json;

  it("Sam's DM turn to Nova offers ocw_ask with its flags", async () => {
    ev = await turnIn(s.sam, novaDm, novaId);
    expect(ev.turn.tools).toContain(ASK);
    expect(ev.turn.toolFlags[ASK]).toEqual(ASK_FLAGS);
    expect((await turnRow(ev.eventId)).tools).toContain(ASK);
  });

  it("the ask stores the question for Sam and posts a platform-owned question card by Nova in the DM", async () => {
    const before = (await turnRow(ev.eventId)).tool_calls as number;
    asked = await askOk(ev);
    expect(asked).toEqual({ ok: true, questionId: expect.any(String), cardMessageId: expect.any(String) });

    const row = await questionRow(asked.questionId);
    expect(row).toMatchObject({
      organization_id: s.orgA,
      agent_id: novaId,
      asked_user_id: s.samId,
      conversation_id: novaDm,
      thread_root_message_id: null,
      card_message_id: asked.cardMessageId,
      event_id: ev.eventId,
      question: QUESTION,
      options: OPTIONS,
      allow_other: false,
      outside_content: false,
      answered_at: null,
      expired_at: null,
    });
    const days =
      (new Date(row?.expires_at).getTime() - new Date(row?.created_at).getTime()) / (24 * 3600 * 1000);
    expect(days).toBeCloseTo(ASK_LIMITS.expiryDays, 3);

    expect(await messageRow(asked.cardMessageId)).toMatchObject({
      conversation_id: novaDm,
      author_kind: "agent",
      author_id: novaId,
      body: QUESTION,
      thread_id: null,
      origin_kind: "mention",
      turn_event_id: ev.eventId,
      answers_question_id: null,
    });
    const card = (
      await s.su.query(
        "select kind, platform_owned, agent_id, status from app.message_cards where message_id = $1",
        [asked.cardMessageId],
      )
    ).rows[0];
    expect(card).toEqual({ kind: "question", platform_owned: true, agent_id: novaId, status: "pending" });
    expect((await turnRow(ev.eventId)).tool_calls).toBe(before + 1);
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null }]);
  });

  it("Sam reads the card pending with canAnswer, in the list and in the single read", async () => {
    for (const card of [
      await cardInList(s.sam, novaDm, asked.cardMessageId),
      await cardRead(s.sam, asked.cardMessageId),
    ]) {
      expect(card).toMatchObject({
        kind: "question",
        platformOwned: true,
        status: "pending",
        statusLabel: "Waiting",
      });
      expect(card.question).toEqual({
        id: asked.questionId,
        agentId: novaId,
        askedUserId: s.samId,
        question: QUESTION,
        options: OPTIONS,
        allowOther: false,
        state: "pending",
        answer: null,
        answeredBy: null,
        answeredAt: null,
        expiresAt: expect.any(String),
        canAnswer: true,
      });
    }
  });

  it("the live frame carries the question without a viewer's canAnswer", async () => {
    const frames = (
      await s.su.query(
        "select type, payload from app.stream_events where stream_id = $1 and payload->'message'->>'id' = $2 order by seq",
        [`conv:${novaDm}`, asked.cardMessageId],
      )
    ).rows as Json[];
    const last = frames.at(-1);
    expect(last?.type).toBe("message.updated");
    expect(last?.payload.message.card.question).toMatchObject({
      id: asked.questionId,
      state: "pending",
      canAnswer: false,
    });
  });

  it("a second ask in the same turn while the first is open → question_open_in_turn, not counted", async () => {
    const before = (await turnRow(ev.eventId)).tool_calls as number;
    expect(await ok(ask(ev, { question: "And the color?" }))).toEqual(refusalOf("question_open_in_turn"));
    expect((await turnRow(ev.eventId)).tool_calls).toBe(before);
    expect((await toolCalls(ev.eventId)).at(-1)).toEqual({
      decision: "denied",
      reason: "question_open_in_turn",
    });
  });

  it("the asking turn's taint is stored: a turn that read outside content still asks, outside_content = true", async () => {
    const tainted = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [tainted.eventId]);
    const body = await askOk(tainted, { question: "Pay the supplier invoice?" });
    expect((await questionRow(body.questionId))?.outside_content).toBe(true);
    const claim = (
      await s.su.query(
        "select result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
        [ASK, tainted.eventId],
      )
    ).rows;
    expect(claim).toHaveLength(1);
    expect(claim[0]).toMatchObject({ result: "success", metadata: { outsideContent: true, reason: null } });
  });
});

describe("a question in a group DM reads the same for every reader, with buttons only for the asked person", () => {
  it("Sam asks Scout; Alex reads the card pending without canAnswer", async () => {
    const groupId = (
      await ok(
        s.sam.request("POST", "/api/v1/dms", {
          participants: [
            { kind: "user", id: s.alexId },
            { kind: "agent", id: s.scoutId },
          ],
        }) as Promise<Res>,
      )
    ).id as string;
    const ev = await turnIn(s.sam, groupId, s.scoutId, "@scout which plan should we take?");
    expect(ev.turn.tools).toContain(ASK);
    const asked = await askOk(ev);
    expect((await questionRow(asked.questionId))?.asked_user_id).toBe(s.samId);
    const forSam = await cardInList(s.sam, groupId, asked.cardMessageId);
    const forAlex = await cardInList(s.alex, groupId, asked.cardMessageId);
    expect(forSam.question).toMatchObject({ state: "pending", askedUserId: s.samId, canAnswer: true });
    expect(forAlex.question).toMatchObject({ state: "pending", askedUserId: s.samId, canAnswer: false });
    expect({ ...forAlex.question, canAnswer: true }).toEqual(forSam.question);
  });
});

// ================================================================ Task 2

/** `who` answers the question card `cardMessageId`. */
const answer = (who: TestClient, cardMessageId: string, body: Json) =>
  who.request("POST", `/api/v1/cards/${cardMessageId}/answer`, body) as Promise<Res>;

const answerMessages = async (questionId: string) =>
  (await s.su.query("select id from app.messages where answers_question_id = $1", [questionId]))
    .rows as Json[];

describe("Sam answers; the answer is Sam's message and Nova's next turn (D-11, D-12)", () => {
  let ev: Json;
  let asked: Json;
  let messageId: string;

  it("Sam answers option 2: his message with the structural reference, the card answered, one turn for Nova", async () => {
    ev = await turnIn(s.sam, novaDm, novaId);
    asked = await askOk(ev);
    const res = await ok(answer(s.sam, asked.cardMessageId, { option: 1 }));
    messageId = res.messageId as string;
    expect(res.question).toMatchObject({
      id: asked.questionId,
      state: "answered",
      answer: { option: 1, label: "Pro", messageId },
      answeredBy: s.samId,
      answeredAt: expect.any(String),
      canAnswer: false,
    });

    expect(await messageRow(messageId)).toMatchObject({
      conversation_id: novaDm,
      author_kind: "user",
      author_id: s.samId,
      body: "Pro",
      thread_id: null,
      origin_kind: "question_answer",
      origin_ref: asked.questionId,
      turn_event_id: null,
      answers_question_id: asked.questionId,
    });
    expect(await questionRow(asked.questionId)).toMatchObject({
      answered_by: s.samId,
      answer_option: 1,
      answer_message_id: messageId,
      expired_at: null,
    });

    const delivered = await mentionsOf(messageId);
    expect(delivered).toHaveLength(1);
    const turn = delivered[0] as Json;
    expect(turn.agent.id).toBe(novaId);
    expect(turn.answersQuestion).toEqual({ questionId: asked.questionId, question: QUESTION });
    expect(turn.message).toMatchObject({ id: messageId, text: "Pro", author: { kind: "user", id: s.samId } });
    expect(turn.message.mentions).toEqual([]);
    expect(await turnRow(turn.eventId)).toMatchObject({
      user_id: s.samId,
      origin_kind: "question_answer",
      origin_ref: asked.questionId,
      tainted: false,
    });
  });

  it("the card reads answered for Sam in the list and the single read", async () => {
    for (const card of [
      await cardInList(s.sam, novaDm, asked.cardMessageId),
      await cardRead(s.sam, asked.cardMessageId),
    ]) {
      expect(card).toMatchObject({ status: "succeeded", statusLabel: "Answered" });
      expect(card.notices).toEqual([{ tone: "neutral", text: "Sam Lee answered «Pro»" }]);
      expect(card.question).toMatchObject({
        state: "answered",
        answer: { option: 1, label: "Pro", messageId },
        answeredBy: s.samId,
        canAnswer: false,
      });
    }
  });

  it("a second answer → 409 question_already_answered, no second message, no second turn", async () => {
    const again = await answer(s.sam, asked.cardMessageId, { option: 0 });
    expect(again.status).toBe(409);
    expect(codeOf(again)).toBe("question_already_answered");
    expect(await answerMessages(asked.questionId)).toHaveLength(1);
    expect((await questionRow(asked.questionId))?.answer_option).toBe(1);
  });

  it("an option that does not exist → 400, nothing recorded", async () => {
    const fresh = await askOk(await turnIn(s.sam, novaDm, novaId), { question: "Which day?" });
    const bad = await answer(s.sam, fresh.cardMessageId, { option: 5 });
    expect(bad.status).toBe(400);
    expect(codeOf(bad)).toBe("option_out_of_range");
    const other = await answer(s.sam, fresh.cardMessageId, { other: "Friday" });
    expect(other.status).toBe(400);
    expect(codeOf(other)).toBe("other_not_allowed");
    expect((await questionRow(fresh.questionId))?.answered_at).toBeNull();
    expect(await answerMessages(fresh.questionId)).toHaveLength(0);
  });

  it("an Other… answer posts Sam's own words as his message, with no option", async () => {
    const otherEv = await turnIn(s.sam, novaDm, novaId);
    const q = await askOk(otherEv, {
      question: "Which venue?",
      options: ["Hall A", "Hall B"],
      allowOther: true,
    });
    const res = await ok(answer(s.sam, q.cardMessageId, { other: "Neither" }));
    expect(res.question.answer).toEqual({ option: null, label: null, messageId: res.messageId });
    expect(await messageRow(res.messageId as string)).toMatchObject({
      author_id: s.samId,
      body: "Neither",
      origin_kind: "question_answer",
      answers_question_id: q.questionId,
    });
    expect(await mentionsOf(res.messageId as string, novaId)).toHaveLength(1);
    expect((await cardRead(s.sam, q.cardMessageId)).notices).toEqual([
      { tone: "neutral", text: "Sam Lee answered." },
    ]);
  });
});

describe("D-35: a question asked after outside content gives a tainted answer turn; a clean one a clean turn", () => {
  it("tainted → tainted", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const q = await askOk(ev, { question: "Pay the supplier invoice?", options: ["Yes", "No"] });
    const res = await ok(answer(s.sam, q.cardMessageId, { option: 0 }));
    const turn = await deliveredFor(res.messageId as string, novaId);
    expect(turn.turn.tainted).toBe(true);
    expect(await turnRow(turn.eventId)).toMatchObject({ tainted: true, origin_kind: "question_answer" });
    // D-31: the tainted answer turn may ask again.
    expect(turn.turn.tools).toContain(ASK);
  });

  it("clean → clean", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    const q = await askOk(ev, { question: "Book the venue?", options: ["Yes", "No"] });
    const res = await ok(answer(s.sam, q.cardMessageId, { option: 0 }));
    const turn = await deliveredFor(res.messageId as string, novaId);
    expect(turn.turn.tainted).toBeUndefined();
    expect((await turnRow(turn.eventId)).tainted).toBe(false);
  });
});

// ================================================================ Task 3

describe("a team bot in a channel thread asks; only the turn's person answers (D-10, D-31)", () => {
  let opsId: string;
  let rootId: string;
  let ev: Json;
  let asked: Json;

  it("Sam's @mention of Scout in #ops offers ocw_ask; the card lands in Sam's thread", async () => {
    opsId = (
      await ok(s.victor.request("POST", "/api/v1/channels", { name: "ops-questions" }) as Promise<Res>)
    ).id as string;
    for (const c of [s.sam, s.alex])
      await ok(c.request("POST", `/api/v1/channels/${opsId}/join`) as Promise<Res>);
    await ok(
      s.victor.request("POST", `/api/v1/channels/${opsId}/members`, {
        kind: "agent",
        id: s.scoutId,
      }) as Promise<Res>,
    );
    await s.su.query("delete from app.agent_usage_daily");
    const root = await ok(
      s.sam.request("POST", `/api/v1/conversations/${opsId}/messages`, {
        body: "@scout which region do we deploy to?",
        mentions: [{ kind: "agent", id: s.scoutId }],
      }) as Promise<Res>,
    );
    rootId = root.id as string;
    ev = await deliveredFor(rootId, s.scoutId);
    expect(ev.turn.tools).toContain(ASK);
    expect(ev.turn.toolFlags[ASK]).toEqual(ASK_FLAGS);

    asked = await askOk(ev, { question: "Which region?", options: ["eu-west", "us-east"] });
    expect(await questionRow(asked.questionId)).toMatchObject({
      agent_id: s.scoutId,
      asked_user_id: s.samId,
      conversation_id: opsId,
      thread_root_message_id: rootId,
      card_message_id: asked.cardMessageId,
    });
    expect(await messageRow(asked.cardMessageId)).toMatchObject({
      conversation_id: opsId,
      author_kind: "agent",
      author_id: s.scoutId,
      thread_id: rootId,
    });
    expect((await cardRead(s.sam, asked.cardMessageId)).question).toMatchObject({
      state: "pending",
      canAnswer: true,
    });
    expect((await cardRead(s.alex, asked.cardMessageId)).question).toMatchObject({
      state: "pending",
      askedUserId: s.samId,
      canAnswer: false,
    });
  });

  it("Alex, a reader of #ops, answering → 403 not_asked, nothing recorded", async () => {
    const res = await answer(s.alex, asked.cardMessageId, { option: 0 });
    expect(res.status).toBe(403);
    expect(codeOf(res)).toBe("not_asked");
    expect((await questionRow(asked.questionId))?.answered_at).toBeNull();
    expect(await answerMessages(asked.questionId)).toHaveLength(0);
  });

  it("Eve (organization B) answering → 404, nothing recorded", async () => {
    const res = await answer(s.eve, asked.cardMessageId, { option: 0 });
    expect(res.status).toBe(404);
    expect((await questionRow(asked.questionId))?.answered_at).toBeNull();
    expect(await answerMessages(asked.questionId)).toHaveLength(0);
  });

  it("Sam answers: a reply in his thread, and Scout gets one question_answer turn without an @mention", async () => {
    const res = await ok(answer(s.sam, asked.cardMessageId, { option: 1 }));
    const messageId = res.messageId as string;
    expect(await messageRow(messageId)).toMatchObject({
      conversation_id: opsId,
      author_kind: "user",
      author_id: s.samId,
      body: "us-east",
      thread_id: rootId,
      origin_kind: "question_answer",
      answers_question_id: asked.questionId,
    });
    const delivered = await mentionsOf(messageId);
    expect(delivered).toHaveLength(1);
    const turn = delivered[0] as Json;
    expect(turn.agent.id).toBe(s.scoutId);
    expect(turn.thread).toEqual({ rootMessageId: rootId });
    expect(turn.message.mentions).toEqual([]);
    expect(turn.answersQuestion).toEqual({ questionId: asked.questionId, question: "Which region?" });
    expect(await turnRow(turn.eventId)).toMatchObject({
      user_id: s.samId,
      conversation_id: opsId,
      origin_kind: "question_answer",
      origin_ref: asked.questionId,
    });
  });
});

describe("ocw_ask is offered on every turn with a person except the HR agent's locked turn", () => {
  it("the HR-locked turn keeps its fixed tool set: no ocw_ask", async () => {
    await s.su.query(
      `insert into app.hr_settings (organization_id, agent_id) values ($1, $2)
       on conflict (organization_id) do update set agent_id = excluded.agent_id`,
      [s.orgA, novaId],
    );
    try {
      const locked = await turnIn(s.sam, novaDm, novaId);
      expect(locked.turn.tools).not.toContain(ASK);
      expect(locked.turn.toolFlags[ASK]).toBeUndefined();
    } finally {
      await s.su.query("update app.hr_settings set agent_id = null where organization_id = $1", [s.orgA]);
    }
  });

  it("Scout's turn in Sam's DM offers it too (a team bot)", async () => {
    const ev = await turnIn(s.sam, s.samDm, s.scoutId);
    expect(ev.turn.tools).toContain(ASK);
    expect(ev.turn.toolFlags[ASK]).toEqual(ASK_FLAGS);
  });
});

describe("refusals re-decide every term at call time", () => {
  it("the tool taken off the turn → not_in_turn, audited, no question", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agent_turns set tools = array_remove(tools, $2) where event_id = $1", [
      ev.eventId,
      ASK,
    ]);
    expect(await ok(ask(ev))).toEqual(refusalOf("not_in_turn"));
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "denied", reason: "not_in_turn" }]);
    expect(
      (
        await s.su.query("select count(*)::int as n from app.agent_questions where event_id = $1", [
          ev.eventId,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("a turned-off agent → agent_off", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agents set status = 'disabled' where id = $1", [novaId]);
    try {
      expect(await ok(ask(ev))).toEqual(refusalOf("agent_off"));
    } finally {
      await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
    }
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "denied", reason: "agent_off" }]);
  });

  it("a turn Sam stopped → 404 unknown_turn, no question", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await ok(s.sam.request("POST", `/api/v1/agent-turns/${ev.eventId}/stop`) as Promise<Res>);
    const res = await ask(ev);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(codeOf(res)).toBe("unknown_turn");
    expect(
      (
        await s.su.query("select count(*)::int as n from app.agent_questions where event_id = $1", [
          ev.eventId,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("an unknown event, another agent's id or organization B's token → 404 unknown_turn, audited without a person", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    const unknown = randomUUID();
    const res = await ask({ eventId: unknown, agent: { id: novaId } });
    expect(res.status).toBe(404);
    expect(codeOf(res)).toBe("unknown_turn");
    expect(
      (
        await s.su.query(
          "select actor_kind, user_id, result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
          [ASK, unknown],
        )
      ).rows,
    ).toEqual([
      {
        actor_kind: "system",
        user_id: null,
        result: "denied",
        metadata: { tool: ASK, reason: "unknown_turn", eventId: unknown },
      },
    ]);

    const other = await ask({ eventId: ev.eventId, agent: { id: s.scoutId } });
    expect(other.status).toBe(404);
    expect(codeOf(other)).toBe("unknown_turn");

    const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await s.su.query(
      "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
      [s.orgB, sha256Hex(tokenB)],
    );
    const foreign = await ask(ev, {}, tokenB);
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe("unknown_turn");
    expect(
      (
        await s.su.query(
          "select organization_id, actor_kind, result from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
          [ASK, ev.eventId],
        )
      ).rows,
    ).toEqual(
      // Scout's id on Nova's turn is audited in A; B's token sees no turn and is audited in B, never A's row.
      expect.arrayContaining([
        { organization_id: s.orgA, actor_kind: "system", result: "denied" },
        { organization_id: s.orgB, actor_kind: "system", result: "denied" },
      ]),
    );
    expect(
      (
        await s.su.query(
          "select count(*)::int as n from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
          [ASK, ev.eventId],
        )
      ).rows[0].n,
    ).toBe(2);
    expect(await toolCalls(ev.eventId)).toEqual([]);
    expect(
      (
        await s.su.query("select count(*)::int as n from app.agent_questions where event_id = $1", [
          ev.eventId,
        ])
      ).rows[0].n,
    ).toBe(0);
  });
});

describe("audit carries ids only (T-0724-08)", () => {
  const ALLOWED = new Set([
    "questionId",
    "agentId",
    "conversationId",
    "cardMessageId",
    "messageId",
    "eventId",
    "optionCount",
    "answer",
    "outsideContent",
  ]);
  // Every question, label and answer text this file sent.
  const TEXTS = new Set([
    QUESTION,
    ...OPTIONS,
    "Which day?",
    "Which venue?",
    "Hall A",
    "Hall B",
    "Friday",
    "Neither",
    "Pay the supplier invoice?",
    "Book the venue?",
    "Yes",
    "No",
    "Which region?",
    "eu-west",
    "us-east",
  ]);

  it("agent.question.asked and agent.question.answer: keys within the ids set, no value is a question, label or answer", async () => {
    const rows = (
      await s.su.query(
        "select action, actor_kind, resource_type, metadata from app.audit_events where action in ('agent.question.asked', 'agent.question.answer')",
      )
    ).rows as Json[];
    const asked = rows.filter((r) => r.action === "agent.question.asked");
    const answered = rows.filter((r) => r.action === "agent.question.answer");
    expect(asked.length).toBeGreaterThanOrEqual(8);
    expect(answered.length).toBeGreaterThanOrEqual(5);
    for (const r of rows) {
      expect(r.resource_type).toBe("agent_question");
      for (const [key, value] of Object.entries(r.metadata as Json)) {
        expect(ALLOWED.has(key), `${r.action} key ${key}`).toBe(true);
        expect(TEXTS.has(value as string), `${r.action} ${key}`).toBe(false);
      }
    }
    for (const r of answered) {
      expect(r.actor_kind).toBe("user");
      expect(["option", "other"]).toContain((r.metadata as Json).answer);
    }
    expect(answered.some((r) => (r.metadata as Json).answer === "other")).toBe(true);
  });

  it("the ask's claim (bot.tool_call) carries no question or label either", async () => {
    const rows = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1",
        [ASK],
      )
    ).rows as Json[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const text = JSON.stringify(r.metadata);
      for (const t of TEXTS) expect(text.includes(JSON.stringify(t)), `claim carries ${t}`).toBe(false);
    }
  });
});
