import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.24-15 Task 1 (AGS2-03; D-11; T-0724-15-T): the first answer to a question wins under concurrency, and an expired
 * question takes no answer. Concurrent answers are separate HTTP requests fired with `Promise.all` from two signed-in
 * sessions of the same person (two devices), so each runs in its own transaction on its own pool connection. Real
 * PostgreSQL + Redis.
 *
 * Cast (organization A): Sam Lee owns the personal agent Nova and is signed in twice (`s.sam`, `samPhone`).
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;
let samPhone: TestClient;

const OPTIONS = ["Basic", "Pro", "Team"];

/** Sam writes in his DM with Nova; Nova's one delivered turn for that message. */
async function novaTurn(): Promise<Json> {
  await finishFixtureTurns(s.stack, s.su, novaDm);
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    s.sam.request("POST", `/api/v1/conversations/${novaDm}/messages`, {
      body: `please look into it ${randomUUID().slice(0, 6)}`,
    }) as Promise<Res>,
  );
  const rows = await mentionsOf(msg.id as string);
  expect(rows).toHaveLength(1);
  return rows[0] as Json;
}

/** Every `agent.mention.v1` the cell got for `messageId`. */
const mentionsOf = async (messageId: string): Promise<Json[]> =>
  (
    await s.su.query(
      `select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1'
         and payload->'message'->>'id' = $2`,
      [`cell:${s.orgA}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);

/** Nova asks Sam on `ev`. */
async function askOn(ev: Json, question: string): Promise<Json> {
  const body = await ok(
    s.cell("/questions", { eventId: ev.eventId, agentId: novaId, question, options: OPTIONS }),
  );
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body;
}

const answer = (who: TestClient, cardMessageId: string, body: Json) =>
  who.request("POST", `/api/v1/cards/${cardMessageId}/answer`, body) as Promise<Res>;

const answerMessages = async (questionId: string) =>
  (
    await s.su.query(
      "select id, author_id, body from app.messages where answers_question_id = $1 order by created_at",
      [questionId],
    )
  ).rows as Json[];

/** The `question_answer` turns the cell got for `questionId`. */
const answerTurns = async (questionId: string) =>
  (
    await s.su.query(
      `select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1'
         and payload->'answersQuestion'->>'questionId' = $2`,
      [`cell:${s.orgA}`, questionId],
    )
  ).rows.map((r) => r.payload as Json);

const questionRow = async (id: string) =>
  (await s.su.query("select * from app.agent_questions where id = $1", [id])).rows[0] as Json;

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
  // Sam's second device: its own session.
  samPhone = new TestClient(s.stack.baseUrl);
  await ok(
    samPhone.request("POST", "/api/auth/sign-in/email", {
      email: "sam@example.test",
      password: "another-long-password",
    }) as Promise<Res>,
  );
  expect((await ok(samPhone.request("GET", "/api/v1/me") as Promise<Res>)).user.id).toBe(s.samId);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.agent_usage_daily");
});

describe("first answer wins (D-11)", () => {
  it("two concurrent answers from Sam's two devices: exactly one 200, the other 409 question_already_answered; one answer message exists", async () => {
    const q = await askOn(await novaTurn(), "Which plan?");
    const results = await Promise.all([
      answer(s.sam, q.cardMessageId, { option: 0 }),
      answer(samPhone, q.cardMessageId, { option: 1 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200) as Res;
    const loser = results.find((r) => r.status === 409) as Res;
    expect(codeOf(loser)).toBe("question_already_answered");
    expect((loser.body?.error as Json | undefined)?.message).toBe("Already answered");

    const winnerOption = (winner.body as Json).question.answer.option as number;
    const messages = await answerMessages(q.questionId);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: (winner.body as Json).messageId,
      author_id: s.samId,
      body: OPTIONS[winnerOption],
    });
    expect(await questionRow(q.questionId)).toMatchObject({
      answered_by: s.samId,
      answer_option: winnerOption,
      answer_message_id: (winner.body as Json).messageId,
    });
    const turns = await answerTurns(q.questionId);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.agent.id).toBe(novaId);
    expect(turns[0]?.message.id).toBe((winner.body as Json).messageId);
  });

  it("four concurrent answers (option and Other… mixed): exactly one is recorded", async () => {
    const ev = await novaTurn();
    const body = await ok(
      s.cell("/questions", {
        eventId: ev.eventId,
        agentId: novaId,
        question: "Which day?",
        options: OPTIONS,
        allowOther: true,
      }),
    );
    const results = await Promise.all([
      answer(s.sam, body.cardMessageId, { option: 2 }),
      answer(samPhone, body.cardMessageId, { other: "Next Tuesday works" }),
      answer(s.sam, body.cardMessageId, { option: 0 }),
      answer(samPhone, body.cardMessageId, { option: 1 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    for (const r of results.filter((x) => x.status === 409)) {
      expect(codeOf(r)).toBe("question_already_answered");
    }
    expect(await answerMessages(body.questionId)).toHaveLength(1);
    expect(await answerTurns(body.questionId)).toHaveLength(1);
  });
});

describe("an expired question takes no answer (D-11)", () => {
  it("answer after expiry → 409 question_expired; no message posted; the row is not answered", async () => {
    const q = await askOn(await novaTurn(), "Which region?");
    await s.su.query(
      "update app.agent_questions set expires_at = now() - interval '1 second' where id = $1",
      [q.questionId],
    );
    for (const who of [s.sam, samPhone]) {
      const res = await answer(who, q.cardMessageId, { option: 0 });
      expect(res.status).toBe(409);
      expect(codeOf(res)).toBe("question_expired");
      expect((res.body?.error as Json | undefined)?.message).toBe("This question expired.");
    }
    expect(await answerMessages(q.questionId)).toHaveLength(0);
    expect(await answerTurns(q.questionId)).toHaveLength(0);
    expect(await questionRow(q.questionId)).toMatchObject({
      answered_at: null,
      answered_by: null,
      answer_option: null,
      answer_message_id: null,
    });
  });

  it("a question the expiry marked expired → 409 question_expired too", async () => {
    const q = await askOn(await novaTurn(), "Which venue?");
    await s.su.query("update app.agent_questions set expired_at = now() where id = $1", [q.questionId]);
    const res = await answer(s.sam, q.cardMessageId, { option: 1 });
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe("question_expired");
    expect(await answerMessages(q.questionId)).toHaveLength(0);
  });
});
