import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.23-13 (D-03, D-15, D-16, R12; AGS-02; T-07.23-13-01…04): "A new chat each run". A personal agent's automation
 * with `dmDelivery: "new_chat"` opens one agent chat per run (titled after the automation, emoji by trigger, opened by
 * the automation, `open_key` = the run id), anchors the run card there and delivers the run's turn in that chat; a
 * retried run finds its chat again. `same` keeps the DM exactly as before. New personal automations default to
 * `new_chat`; the choice is refused off a personal agent's DM target. Real PostgreSQL + Redis + pg-boss and the
 * in-memory sandboxd; Víctor Ruiz (admin) with his personal agent and the team bot Scout in organization A.
 */

let s: SandboxStack;
let personalId: string;
let personalName: string;
let victorDm: string;
let salesId: string;

const core = () => s.stack.built.core;
const drain = () => core().jobs.drain("automation.fire", { max: 50 });

const MORNING = {
  name: "Morning summary",
  instructions: "Summarise my calendar and unread mail for today.",
  trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "Europe/Madrid" } },
  target: { kind: "dm" },
  maxRunsPerDay: 24,
};

/** Víctor's automation through the REST resource; the whole response. */
const create = (extra: Json = {}, as = s.victor) =>
  as.request("POST", "/api/v1/automations", { ...MORNING, agentId: personalId, ...extra }) as Promise<Res>;

const update = (id: string, body: Json) =>
  s.victor.request("PATCH", `/api/v1/automations/${id}`, body) as Promise<Res>;

const automationRow = async (id: string) =>
  (await s.su.query("select * from app.automations where id = $1", [id])).rows[0] as Json;

/** Run now → the queued manual run's id. */
const runNow = async (automationId: string) =>
  (await ok(s.victor.request("POST", `/api/v1/automations/${automationId}/run`) as Promise<Res>, 202))
    .runId as string;

const runRow = async (runId: string) =>
  (await s.su.query("select * from app.automation_runs where id = $1", [runId])).rows[0] as Json;

const runEvents = async (runId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.automation_run.v1' and payload->'automationRun'->>'runId' = $2 order by seq",
      [`cell:${s.orgA}`, runId],
    )
  ).rows.map((r) => r.payload as Json);

/** The run card(s) posted for a run (the anchor's key, or its card's). */
const anchorsOf = async (runId: string) =>
  (
    await s.su.query(
      "select id, conversation_id, thread_id from app.messages where author_kind = 'agent' and client_message_id in ($1, $2)",
      [`run:${runId}`, `card:run:${runId}`],
    )
  ).rows as Json[];

/** The agent chats an automation opened, oldest first. */
const chatsOf = async (automationId: string) =>
  (
    await s.su.query(
      `select ac.*, c.kind from app.agent_chats ac join app.conversations c on c.id = ac.conversation_id
       where ac.origin_kind = 'automation' and ac.origin_ref = $1 order by ac.created_at, ac.conversation_id`,
      [automationId],
    )
  ).rows as Json[];

/** The conversation's first message (lowest seq). */
const firstMessageOf = async (conversationId: string) =>
  (
    await s.su.query(
      "select id from app.messages where conversation_id = $1 and thread_id is null order by seq limit 1",
      [conversationId],
    )
  ).rows[0]?.id as string | undefined;

const messageRow = async (id: string) =>
  (await s.su.query("select id, conversation_id, thread_id from app.messages where id = $1", [id]))
    .rows[0] as Json;

const messageCount = async (conversationId: string) =>
  Number(
    (
      await s.su.query("select count(*)::int as n from app.messages where conversation_id = $1", [
        conversationId,
      ])
    ).rows[0].n,
  );

/** The cell's reply to a delivered run, like the real plugin: flat in a private bot chat, on the anchor. */
const replyTo = (ev: Json, text = "Here is your morning summary.") =>
  s.cell("/messages", {
    agentId: ev.agent.id,
    conversationId: ev.conversation.id,
    threadRootMessageId: ev.conversation.kind === "channel" ? ev.thread.rootMessageId : null,
    inReplyToMessageId: ev.message.id,
    eventId: ev.eventId,
    text,
    idempotencyKey: `evt:${ev.eventId}:${randomUUID().slice(0, 6)}`,
  });

/** A job retry of a run that already went through: back to `queued` and fired again (what pg-boss redelivers). */
async function refire(runId: string): Promise<void> {
  await s.su.query(
    "update app.automation_runs set status = 'queued', agent_event_id = null, delivered_at = null, reason = null where id = $1",
    [runId],
  );
  await core().db.withTenant({ organizationId: s.orgA }, (tx) =>
    core().jobs.sendInTx(tx, "automation.fire", { organizationId: s.orgA, runId }),
  );
}

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query(
    `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
     on conflict (organization_id) do update set max_automations_per_user = 1000`,
    [s.orgA],
  );
  const personal = await ok(s.victor.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  personalId = personal.agent.id as string;
  personalName = personal.agent.name as string;
  victorDm = personal.dmId as string;
  salesId = (
    await ok(
      s.victor.request("POST", "/api/v1/channels", { name: "sales", visibility: "private" }) as Promise<Res>,
    )
  ).id as string;
  await ok(
    s.victor.request("POST", `/api/v1/channels/${salesId}/members`, {
      kind: "agent",
      id: s.scoutId,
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

// ---------------------------------------------------------------- Task 1: a new chat each run

describe("a personal agent's scheduled task opens its own chat each run (D-03, D-15)", () => {
  let automationId: string;
  let first: { runId: string; chatId: string; anchorId: string };

  it("created without a delivery choice, a personal agent's DM automation stores and shows `new_chat`", async () => {
    const res = await ok(create(), 201);
    automationId = res.automation.id as string;
    expect(res.automation.dmDelivery).toBe("new_chat");
    expect(res.automation.target).toMatchObject({ kind: "dm", label: `Your chats with ${personalName}` });
    expect((await automationRow(automationId)).dm_delivery).toBe("new_chat");
    const got = await ok(s.victor.request("GET", `/api/v1/automations/${automationId}`) as Promise<Res>);
    expect(got.dmDelivery).toBe("new_chat");
  });

  it("a run opens a chat titled after the automation, its run card first, and the turn runs there", async () => {
    const dmBefore = await messageCount(victorDm);
    const runId = await runNow(automationId);
    expect(await drain()).toBe(1);
    expect((await runRow(runId)).status).toBe("delivered");
    const chats = await chatsOf(automationId);
    expect(chats).toHaveLength(1);
    const [chat] = chats as [Json];
    expect(chat).toMatchObject({
      kind: "agent_chat",
      agent_id: personalId,
      owner_user_id: s.victorId,
      title: "Morning summary",
      title_source: "agent",
      emoji: "calendar",
      origin_kind: "automation",
      origin_ref: automationId,
      open_key: runId,
      tainted: false,
    });
    const [anchor] = (await anchorsOf(runId)) as [Json];
    expect(anchor).toMatchObject({ conversation_id: chat.conversation_id, thread_id: null });
    expect(await firstMessageOf(chat.conversation_id)).toBe(anchor.id);
    expect((await runRow(runId)).anchor_message_id).toBe(anchor.id);

    const [ev] = (await runEvents(runId)) as [Json];
    expect(ev.agent.id).toBe(personalId);
    expect(ev.conversation).toMatchObject({ id: chat.conversation_id, kind: "agent_chat" });
    expect(ev.message.id).toBe(anchor.id);
    expect(ev.automationRun).toMatchObject({ automationId, runId, trigger: "manual", inbound: null });
    // The DM is untouched: nothing of this run lands there.
    expect(await messageCount(victorDm)).toBe(dmBefore);
    first = { runId, chatId: chat.conversation_id, anchorId: anchor.id };
  });

  it("a retried run finds its chat and its card again: no second chat (open_key = run id)", async () => {
    await refire(first.runId);
    expect(await drain()).toBe(1);
    expect(await chatsOf(automationId)).toHaveLength(1);
    expect(await anchorsOf(first.runId)).toEqual([
      { id: first.anchorId, conversation_id: first.chatId, thread_id: null },
    ]);
    expect((await runRow(first.runId)).status).toBe("delivered");
  });

  it("the agent's reply lands flat in the run's chat and marks the run Done", async () => {
    const events = await runEvents(first.runId);
    const ev = events[events.length - 1] as Json;
    const res = await replyTo(ev);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await messageRow(res.body?.messageId as string)).toMatchObject({
      conversation_id: first.chatId,
      thread_id: null,
    });
    expect((await runRow(first.runId)).status).toBe("answered");
  });

  it("the next run opens another chat: two runs, two chats, each with its own card and turn", async () => {
    const runId = await runNow(automationId);
    expect(await drain()).toBe(1);
    const chats = await chatsOf(automationId);
    expect(chats).toHaveLength(2);
    const second = chats.find((c) => c.open_key === runId) as Json;
    expect(second.conversation_id).not.toBe(first.chatId);
    expect(second).toMatchObject({ title: "Morning summary", emoji: "calendar", title_source: "agent" });
    const [anchor] = (await anchorsOf(runId)) as [Json];
    expect(anchor.conversation_id).toBe(second.conversation_id);
    expect(await firstMessageOf(second.conversation_id)).toBe(anchor.id);
    const [ev] = (await runEvents(runId)) as [Json];
    expect(ev.conversation).toMatchObject({ id: second.conversation_id, kind: "agent_chat" });
    const res = await replyTo(ev);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await messageRow(res.body?.messageId as string)).conversation_id).toBe(second.conversation_id);
  });

  it("only Víctor reads the run's chat: Sam and an admin of another organization get 404", async () => {
    expect((await s.victor.request("GET", `/api/v1/conversations/${first.chatId}/messages`)).status).toBe(
      200,
    );
    expect((await s.sam.request("GET", `/api/v1/conversations/${first.chatId}/messages`)).status).toBe(404);
    expect((await s.eve.request("GET", `/api/v1/conversations/${first.chatId}/messages`)).status).toBe(404);
  });
});

describe("`same` keeps the DM exactly as before (D-03)", () => {
  it("an explicit `same` anchors every run in Víctor's DM with the agent, no chat opened", async () => {
    const res = await ok(create({ name: "Evening wrap-up", dmDelivery: "same" }), 201);
    const id = res.automation.id as string;
    expect(res.automation.dmDelivery).toBe("same");
    expect(res.automation.target.label).toBe(`Your first chat with ${personalName}`);
    const runId = await runNow(id);
    expect(await drain()).toBe(1);
    const [anchor] = (await anchorsOf(runId)) as [Json];
    expect(anchor).toMatchObject({ conversation_id: victorDm, thread_id: null });
    expect(await chatsOf(id)).toEqual([]);
    const [ev] = (await runEvents(runId)) as [Json];
    expect(ev.conversation).toMatchObject({ id: victorDm, kind: "dm" });
  });

  it("an automation stored before 07.23 reads `same` and keeps its DM", async () => {
    const id = (
      await s.su.query(
        `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, instructions,
           trigger_kind, schedule_cron, time_zone, target_kind, max_runs_per_day)
         values ($1, 'Old digest', $2, $3, $3, 'Tell me what changed.', 'schedule', '0 9 * * 1', 'UTC', 'dm', 24)
         returning id`,
        [s.orgA, personalId, s.victorId],
      )
    ).rows[0].id as string;
    const view = await ok(s.victor.request("GET", `/api/v1/automations/${id}`) as Promise<Res>);
    expect(view.dmDelivery).toBe("same");
    const runId = await runNow(id);
    expect(await drain()).toBe(1);
    expect(((await anchorsOf(runId)) as [Json])[0].conversation_id).toBe(victorDm);
  });

  it("switching `same` → `new_chat` applies from the next run", async () => {
    const res = await ok(create({ name: "Weekly plan", dmDelivery: "same" }), 201);
    const id = res.automation.id as string;
    const before = await runNow(id);
    expect(await drain()).toBe(1);
    expect(((await anchorsOf(before)) as [Json])[0].conversation_id).toBe(victorDm);
    const changed = await ok(update(id, { expectedVersion: res.automation.version, dmDelivery: "new_chat" }));
    expect(changed.automation.dmDelivery).toBe("new_chat");
    const after = await runNow(id);
    expect(await drain()).toBe(1);
    const [chat] = (await chatsOf(id)) as [Json];
    expect(chat.open_key).toBe(after);
    expect(((await anchorsOf(after)) as [Json])[0].conversation_id).toBe(chat.conversation_id);
    // The earlier run stays where it ran.
    expect(((await anchorsOf(before)) as [Json])[0].conversation_id).toBe(victorDm);
  });
});

describe("the delivery choice exists only for a personal agent's DM target (D-15, T-07.23-13-04)", () => {
  it("`new_chat` with a channel target is 400; with a team bot's DM it is 400 delivery_needs_dm", async () => {
    const channel = await create({
      agentId: s.scoutId,
      target: { kind: "channel", conversationId: salesId },
      dmDelivery: "new_chat",
    });
    expect(channel.status).toBe(400);
    const teamDm = await create({ agentId: s.scoutId, dmDelivery: "new_chat" });
    expect(teamDm.status).toBe(400);
    expect(codeOf(teamDm)).toBe("delivery_needs_dm");
  });

  it("a team bot's automations are unchanged: its DM target defaults to `same`, its channel target too", async () => {
    const dm = await ok(create({ name: "Scout DM", agentId: s.scoutId }), 201);
    expect(dm.automation.dmDelivery).toBe("same");
    expect(dm.automation.target.label).toBe("Your DM with Scout");
    const channel = await ok(
      create({
        name: "Scout sales",
        agentId: s.scoutId,
        target: { kind: "channel", conversationId: salesId },
      }),
      201,
    );
    expect(channel.automation.dmDelivery).toBe("same");
    expect((await automationRow(channel.automation.id)).dm_delivery).toBe("same");
  });

  it("an update asking for `new_chat` off a personal agent's DM is 400 delivery_needs_dm and changes nothing", async () => {
    const channel = await ok(
      create({
        name: "Scout weekly",
        agentId: s.scoutId,
        target: { kind: "channel", conversationId: salesId },
      }),
      201,
    );
    const onChannel = await update(channel.automation.id, {
      expectedVersion: channel.automation.version,
      dmDelivery: "new_chat",
    });
    expect(onChannel.status).toBe(400);
    expect(codeOf(onChannel)).toBe("delivery_needs_dm");
    const teamDm = await ok(create({ name: "Scout DM 2", agentId: s.scoutId }), 201);
    const onTeamDm = await update(teamDm.automation.id, {
      expectedVersion: teamDm.automation.version,
      dmDelivery: "new_chat",
    });
    expect(codeOf(onTeamDm)).toBe("delivery_needs_dm");
    expect((await automationRow(teamDm.automation.id)).dm_delivery).toBe("same");
  });
});
