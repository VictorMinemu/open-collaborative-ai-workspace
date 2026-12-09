import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.23-16 (D-07, R8; AGS-06; T-07.23-16-01, T-07.23-16-02): every bot turn records where it came from, at its single
 * insert (`agent_turns.origin_kind` / `origin_ref`), and the bot's posts for that turn carry the same origin on the
 * message (`messages.origin_kind` / `origin_ref` / `turn_event_id`, written once at insert), on REST and on
 * `message.created` as `{ kind, refId }`, never a name. The origin is server state set by the delivery code; a person's
 * own message carries none. Real PostgreSQL + Redis + pg-boss and the in-memory sandboxd; Víctor Ruiz (admin) with his
 * personal agent in organization A.
 */

let s: SandboxStack;
let personalId: string;
let victorDm: string;

const core = () => s.stack.built.core;
const drain = () => core().jobs.drain("automation.fire", { max: 50 });

const turnRow = async (eventId: string) =>
  (
    await s.su.query(
      "select origin_kind, origin_ref, user_id, agent_id from app.agent_turns where event_id = $1",
      [eventId],
    )
  ).rows[0] as Json | undefined;

const messageOrigin = async (id: string) =>
  (
    await s.su.query(
      "select origin_kind, origin_ref, turn_event_id, conversation_id from app.messages where id = $1",
      [id],
    )
  ).rows[0] as Json | undefined;

/** The `message.created` payload of one message on its conversation's stream. */
const createdFrame = async (conversationId: string, messageId: string) => {
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'message.created' and payload->'message'->>'id' = $2",
      [`conv:${conversationId}`, messageId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0].payload.message as Json;
};

/** One message as the REST page shows it to `as` (Víctor by default). */
const restMessage = async (conversationId: string, messageId: string, as = s.victor) => {
  const page = await ok(
    as.request("GET", `/api/v1/conversations/${conversationId}/messages`) as Promise<Res>,
  );
  const m = (page.messages as Json[]).find((x) => x.id === messageId);
  expect(m, `message ${messageId} on the page`).toBeDefined();
  return m as Json;
};

/** The cell's reply to a delivered event, like the real plugin: flat in a private bot chat, else in the thread. */
const replyTo = (ev: Json, text = "Done.") =>
  s.cell("/messages", {
    agentId: ev.agent.id,
    conversationId: ev.conversation.id,
    threadRootMessageId: ev.conversation.kind === "channel" ? ev.thread.rootMessageId : null,
    inReplyToMessageId: ev.message.id,
    eventId: ev.eventId,
    text,
    idempotencyKey: `evt:${ev.eventId}:${randomUUID().slice(0, 6)}`,
  });

const runEvents = async (runId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.automation_run.v1' and payload->'automationRun'->>'runId' = $2 order by seq",
      [`cell:${s.orgA}`, runId],
    )
  ).rows.map((r) => r.payload as Json);

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query(
    `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
     on conflict (organization_id) do update set max_automations_per_user = 1000`,
    [s.orgA],
  );
  const personal = await ok(s.victor.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  personalId = personal.agent.id as string;
  victorDm = personal.dmId as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  // Many turns run in this file; the bots' daily limit is not what is tested here.
  await s.su.query("delete from app.agent_usage_daily");
});

// ---------------------------------------------------------------- Task 1: automation and mention

describe("tracer: a scheduled run's turn records `automation` and the reply carries it to the reader (D-07, R8)", () => {
  let automationId: string;
  let ev: Json;
  let replyId: string;
  let chatId: string;

  it("the run's turn row: origin `automation`, ref = the automation id", async () => {
    automationId = (
      await ok(
        s.victor.request("POST", "/api/v1/automations", {
          name: "Morning summary",
          instructions: "Summarise my calendar and unread mail for today.",
          trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "Europe/Madrid" } },
          target: { kind: "dm" },
          maxRunsPerDay: 24,
          agentId: personalId,
        }) as Promise<Res>,
        201,
      )
    ).automation.id as string;
    const runId = (
      await ok(s.victor.request("POST", `/api/v1/automations/${automationId}/run`) as Promise<Res>, 202)
    ).runId as string;
    expect(await drain()).toBe(1);
    [ev] = (await runEvents(runId)) as [Json];
    expect(ev).toBeDefined();
    chatId = ev.conversation.id as string;
    expect(await turnRow(ev.eventId)).toMatchObject({
      origin_kind: "automation",
      origin_ref: automationId,
      user_id: s.victorId,
      agent_id: personalId,
    });
  });

  it("the bot's reply stores origin `automation`, the automation id and the turn's event id, once, at insert", async () => {
    const res = await replyTo(ev, "Here is your morning summary.");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    replyId = res.body?.messageId as string;
    expect(await messageOrigin(replyId)).toEqual({
      origin_kind: "automation",
      origin_ref: automationId,
      turn_event_id: ev.eventId,
      conversation_id: chatId,
    });
  });

  it("REST shows `origin: { kind, refId }` and no name; `message.created` carries the same and no name key", async () => {
    const m = await restMessage(chatId, replyId);
    expect(m.origin).toEqual({ kind: "automation", refId: automationId });
    const frame = await createdFrame(chatId, replyId);
    expect(frame.origin).toEqual({ kind: "automation", refId: automationId });
    expect(Object.keys(frame.origin as Json)).not.toContain("name");
  });

  it("an idempotent retry of the same post returns the same message and changes nothing", async () => {
    const key = `evt:${ev.eventId}:retry`;
    const post = () =>
      s.cell("/messages", {
        agentId: ev.agent.id,
        conversationId: chatId,
        threadRootMessageId: null,
        inReplyToMessageId: ev.message.id,
        eventId: ev.eventId,
        text: "One more line.",
        idempotencyKey: key,
      });
    const first = await post();
    const again = await post();
    expect(again.body?.messageId).toBe(first.body?.messageId);
    expect(again.body?.created).toBe(false);
    expect(await messageOrigin(first.body?.messageId as string)).toMatchObject({
      origin_kind: "automation",
      origin_ref: automationId,
      turn_event_id: ev.eventId,
    });
  });
});

describe("a person's own message: its turn is `mention` with no ref; the person's message has no origin (D-07)", () => {
  let ev: Json;

  it("Víctor writes his agent: the turn is `mention`, ref null; the reply carries `{ kind: mention, refId: null }`", async () => {
    ev = await s.turnOf(s.victor, victorDm, personalId, { body: "What is on today?" });
    expect(await turnRow(ev.eventId)).toMatchObject({ origin_kind: "mention", origin_ref: null });
    const res = await replyTo(ev, "Two meetings.");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const replyId = res.body?.messageId as string;
    expect(await messageOrigin(replyId)).toMatchObject({
      origin_kind: "mention",
      origin_ref: null,
      turn_event_id: ev.eventId,
    });
    expect((await restMessage(victorDm, replyId)).origin).toEqual({ kind: "mention", refId: null });
    expect((await createdFrame(victorDm, replyId)).origin).toEqual({ kind: "mention", refId: null });
  });

  it("Víctor's own message stores no origin and shows none, on REST and on its frame", async () => {
    const mine = ev.message.id as string;
    expect(await messageOrigin(mine)).toMatchObject({
      origin_kind: null,
      origin_ref: null,
      turn_event_id: null,
    });
    expect((await restMessage(victorDm, mine)).origin ?? null).toBeNull();
    expect((await createdFrame(victorDm, mine)).origin ?? null).toBeNull();
  });
});
