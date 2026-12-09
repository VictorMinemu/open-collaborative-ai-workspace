import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { continueAs, drainTaskJobs, reportTurnDone, startTaskFor, taskEvents } from "../../testing-tasks";

/**
 * 07.23-16 (D-07, R8; AGS-06; T-07.23-16-01, T-07.23-16-02): every bot turn records where it came from, at its single
 * insert (`agent_turns.origin_kind` / `origin_ref`), and the bot's posts for that turn carry the same origin on the
 * message (`messages.origin_kind` / `origin_ref` / `turn_event_id`, written once at insert), on REST and on
 * `message.created` as `{ kind, refId }`, never a name. The origin is server state set by the delivery code; a person's
 * own message carries none. Real PostgreSQL + Redis + pg-boss and the in-memory sandboxd; Víctor Ruiz (admin) with his
 * personal agent in organization A; the team bots Archie and Bea (#ops, consults on), Rex (#floor, reply mode `all`) and
 * Scout (#eng, long tasks). The Work Zone wake and the fan-out item are asserted in their own suites
 * (`work-session-wakes.int.test.ts`, `automation-items.int.test.ts`), which already build a device and a fan-out run.
 */

let s: SandboxStack;
let personalId: string;
let victorDm: string;
let archieId: string;
let beaId: string;
let rexId: string;
let opsId: string;
let floorId: string;
let engId: string;
/** The long task Task 2 started (its platform card is checked in Task 3). */
let startedTaskId: string;

/** A team bot of organization A, ready. */
async function teamBot(name: string): Promise<string> {
  const { id } = await s.newBot(name);
  await s.su.query("update app.agents set status = 'ready' where id = $1", [id]);
  return id;
}

async function channel(name: string, botIds: string[]): Promise<string> {
  const id = (await ok(s.victor.request("POST", "/api/v1/channels", { name }) as Promise<Res>)).id as string;
  for (const botId of botIds) {
    await ok(
      s.victor.request("POST", `/api/v1/channels/${id}/members`, {
        kind: "agent",
        id: botId,
      }) as Promise<Res>,
    );
  }
  return id;
}

/** Every `agent.mention.v1` for one message and one bot. */
const deliveriesOn = async (messageId: string, agentId: string) =>
  (
    await s.su.query(
      `select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1'
         and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3 order by seq`,
      [`cell:${s.orgA}`, messageId, agentId],
    )
  ).rows.map((r) => r.payload as Json);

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
  archieId = await teamBot("Archie");
  beaId = await teamBot("Bea");
  rexId = await teamBot("Rex");
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${rexId}/capabilities`, { replyMode: "all" }) as Promise<Res>,
  );
  opsId = await channel("ops", [archieId, beaId]);
  floorId = await channel("floor", [rexId]);
  engId = await channel("eng", [s.scoutId]);
  // The organization switch "Bots may consult each other".
  await ok(
    s.victor.request("POST", "/api/v1/permission-rules", {
      subjectKind: "everyone",
      subjectId: null,
      permission: "agent.message",
      effect: "allow",
    }) as Promise<Res>,
  );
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

  it("REST shows `origin: { kind, refId }` (named for its owner, 07.23-20); `message.created` carries no name key", async () => {
    const m = await restMessage(chatId, replyId);
    // 07.23-20 (D-07, R8): REST adds the per-viewer name and the trigger; Víctor owns the automation.
    expect(m.origin).toEqual({
      kind: "automation",
      refId: automationId,
      trigger: "schedule",
      name: "Morning summary",
    });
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

// ---------------------------------------------------------------- Task 2: reply mode, consults, long tasks

describe("reply mode: a channel turn nobody addressed is `reply_mode` with no ref (D-07)", () => {
  it("Rex answers a plain message in #floor: the turn and its reply say `reply_mode`, ref null", async () => {
    const msg = await ok(
      s.victor.request("POST", `/api/v1/conversations/${floorId}/messages`, {
        body: `The pallet count is off again ${randomUUID().slice(0, 6)}`,
      }) as Promise<Res>,
    );
    const [ev] = (await deliveriesOn(msg.id as string, rexId)) as [Json];
    expect(ev).toBeDefined();
    expect(await turnRow(ev.eventId)).toMatchObject({ origin_kind: "reply_mode", origin_ref: null });
    const res = await replyTo(ev, "I will recount it.");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const replyId = res.body?.messageId as string;
    expect(await messageOrigin(replyId)).toMatchObject({
      origin_kind: "reply_mode",
      origin_ref: null,
      turn_event_id: ev.eventId,
    });
    expect((await createdFrame(floorId, replyId)).origin).toEqual({ kind: "reply_mode", refId: null });
  });
});

describe("a consult: the question turn and the return turn are `consult` + the chain id, and so are their replies", () => {
  let archie: Json;
  let chainId: string;
  let bea: Json;

  it("Archie's own turn (Víctor's mention) is `mention`; Bea's question turn is `consult` + the chain", async () => {
    const root = (
      await ok(
        s.victor.request("POST", `/api/v1/conversations/${opsId}/messages`, {
          body: "Pump order",
        }) as Promise<Res>,
      )
    ).id as string;
    const msg = await ok(
      s.victor.request("POST", `/api/v1/conversations/${opsId}/messages`, {
        body: "@archie can you check the pump order with Bea?",
        mentions: [{ kind: "agent", id: archieId }],
        threadRootId: root,
      }) as Promise<Res>,
    );
    [archie] = (await deliveriesOn(msg.id as string, archieId)) as [Json];
    expect(archie).toBeDefined();
    expect(await turnRow(archie.eventId)).toMatchObject({ origin_kind: "mention", origin_ref: null });

    const asked = await s.cell("/consultations", {
      eventId: archie.eventId,
      agentId: archieId,
      target: beaId,
      question: "Is the pump order confirmed?",
      idempotencyKey: `${archie.eventId}:consult:0`,
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    chainId = asked.body?.chainId as string;
    [bea] = (await deliveriesOn(asked.body?.questionMessageId as string, beaId)) as [Json];
    expect(bea).toBeDefined();
    expect(await turnRow(bea.eventId)).toMatchObject({
      origin_kind: "consult",
      origin_ref: chainId,
      user_id: s.victorId,
    });
  });

  it("Bea's answer carries `consult` + the chain; Archie's return turn and its reply too", async () => {
    const answered = await replyTo(bea, "Yes, PO-1187 is confirmed.");
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(await messageOrigin(answered.body?.messageId as string)).toMatchObject({
      origin_kind: "consult",
      origin_ref: chainId,
      turn_event_id: bea.eventId,
    });
    const done = await s.cell(`/turns/${bea.eventId}/done`, { agentId: beaId, outcome: "replied" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const back = (
      await s.su.query(
        `select payload from app.stream_events where stream_id = $1 and type = 'agent.consult_reply.v1'
           and payload->'consultReply'->>'chainId' = $2`,
        [`cell:${s.orgA}`, chainId],
      )
    ).rows.map((r) => r.payload as Json);
    expect(back).toHaveLength(1);
    const ret = back[0] as Json;
    expect(await turnRow(ret.eventId)).toMatchObject({
      origin_kind: "consult",
      origin_ref: chainId,
      agent_id: archieId,
    });
    const told = await replyTo(ret, "Bea confirms PO-1187.");
    expect(told.status, JSON.stringify(told.body)).toBe(200);
    const toldId = told.body?.messageId as string;
    expect(await messageOrigin(toldId)).toMatchObject({
      origin_kind: "consult",
      origin_ref: chainId,
      turn_event_id: ret.eventId,
    });
    expect((await createdFrame(opsId, toldId)).origin).toEqual({ kind: "consult", refId: chainId });
  });
});

describe("a long task's continuation is `task` + the task id, and so is its reply (D-07)", () => {
  it("Scout's continuation turn and its reply carry the task", async () => {
    const { taskId, event: start } = await startTaskFor(s, { who: s.victor, conversationId: engId });
    startedTaskId = taskId;
    // The turn that started the task is the person's mention.
    expect(await turnRow(start.eventId)).toMatchObject({ origin_kind: "mention", origin_ref: null });
    const c = await continueAs(s, start);
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const done = await reportTurnDone(s, start.eventId as string);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await drainTaskJobs(s)).toBeGreaterThan(0);
    const [next] = (await taskEvents(s, taskId)) as [Json];
    expect(next).toBeDefined();
    expect(await turnRow(next.eventId)).toMatchObject({ origin_kind: "task", origin_ref: taskId });
    const res = await replyTo(next, "Read the first forty files.");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await messageOrigin(res.body?.messageId as string)).toMatchObject({
      origin_kind: "task",
      origin_ref: taskId,
      turn_event_id: next.eventId,
    });
  });
});

// ---------------------------------------------------------------- Task 3: the run's own card

const drainInbound = () => core().jobs.drain("automation.inbound", { max: 50 });

const publicId = () =>
  Array.from({ length: 26 }, () => "0123456789abcdefghjkmnpqrstvwxyz"[Math.floor(Math.random() * 32)]).join(
    "",
  );

/** The conversation's first message (lowest seq). */
const firstMessageOf = async (conversationId: string) =>
  (
    await s.su.query(
      "select id from app.messages where conversation_id = $1 and thread_id is null order by seq limit 1",
      [conversationId],
    )
  ).rows[0]?.id as string | undefined;

describe("a run's own card is the first message of its chat and carries its automation (D-07)", () => {
  it("a scheduled run's card: `automation` + the automation id, no turn; it opens the run's new chat", async () => {
    const automationId = (
      await ok(
        s.victor.request("POST", "/api/v1/automations", {
          name: "Evening wrap-up",
          instructions: "Tell me what is left for tomorrow.",
          trigger: { kind: "schedule", schedule: { cron: "0 19 * * *", timeZone: "Europe/Madrid" } },
          target: { kind: "dm" },
          dmDelivery: "new_chat",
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
    const anchorId = (
      await s.su.query("select anchor_message_id from app.automation_runs where id = $1", [runId])
    ).rows[0].anchor_message_id as string;
    const stored = await messageOrigin(anchorId);
    expect(stored).toMatchObject({
      origin_kind: "automation",
      origin_ref: automationId,
      turn_event_id: null,
    });
    expect(await firstMessageOf(stored?.conversation_id as string)).toBe(anchorId);
    expect((await restMessage(stored?.conversation_id as string, anchorId)).origin).toEqual({
      kind: "automation",
      refId: automationId,
      trigger: "schedule",
      name: "Evening wrap-up",
    });
    expect((await createdFrame(stored?.conversation_id as string, anchorId)).origin).toEqual({
      kind: "automation",
      refId: automationId,
    });
  });

  it("an inbound item's card carries `automation` + the automation id too", async () => {
    const automationId = (
      await s.su.query(
        `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, instructions,
           trigger_kind, target_kind, inbound_action, inbound_ask_bot, inbound_config, dm_delivery)
         values ($1, 'Shop orders', $2, $3, $3, 'Read new orders and tell me what needs doing today.', 'webhook',
           'dm', 'post', true, '{}'::jsonb, 'new_chat') returning id`,
        [s.orgA, personalId, s.victorId],
      )
    ).rows[0].id as string;
    const endpointId = (
      await s.su.query(
        `insert into app.webhook_endpoints (organization_id, automation_id, public_id)
         values ($1, $2, $3) returning id`,
        [s.orgA, automationId, publicId()],
      )
    ).rows[0].id as string;
    const eventId = (
      await s.su.query(
        `insert into app.automation_events (organization_id, source, webhook_endpoint_id, external_id, subject, sender,
           body_text, result)
         values ($1, 'webhook', $2, $3, 'Order #2001', 'orders@shop.example', 'Two boxes of paper.', 'accepted')
         returning id`,
        [s.orgA, endpointId, `msg_${randomUUID()}`],
      )
    ).rows[0].id as string;
    await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
      core().jobs.sendInTx(tx, "automation.inbound", { organizationId: s.orgA, eventId }),
    );
    await drainInbound();
    const cardId = (await s.su.query("select message_id from app.automation_events where id = $1", [eventId]))
      .rows[0].message_id as string;
    expect(cardId).toEqual(expect.any(String));
    const stored = await messageOrigin(cardId);
    expect(stored).toMatchObject({
      origin_kind: "automation",
      origin_ref: automationId,
      turn_event_id: null,
    });
    expect(await firstMessageOf(stored?.conversation_id as string)).toBe(cardId);
  });

  it("a platform task card stays without origin (the card already names its task)", async () => {
    const cardId = (
      await s.su.query("select card_message_id from app.bot_tasks where id = $1", [startedTaskId])
    ).rows[0].card_message_id as string;
    expect(cardId).toEqual(expect.any(String));
    expect(await messageOrigin(cardId)).toMatchObject({
      origin_kind: null,
      origin_ref: null,
      turn_event_id: null,
    });
  });
});
