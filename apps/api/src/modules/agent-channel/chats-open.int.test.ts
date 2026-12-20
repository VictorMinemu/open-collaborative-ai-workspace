import { randomUUID } from "node:crypto";
import {
  AGENT_CHAT_OPEN_DAILY_CAP,
  BUILTIN_TOOLS,
  CHAT_OPEN_FLAGS,
  CHAT_OPEN_SENTENCES,
  type ChatOpenRefusal,
} from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { finishFixtureTurns, type TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.23-26 (AGS-02; D-03, D-12, D-13, D-14; T-07.23-26-01…05): `POST /agent-channel/v1/chats/open` (`ocw_chat_open`).
 * A personal agent, on a turn run for its owner, opens a new titled agent chat with that owner and says the first
 * thing there. One audited decision in `agent-channel`: the turn, the offer, a personal agent, the owner's turn, an
 * enabled agent; at most 20 a day per agent under a per-agent lock; idempotent per turn and key; a tainted turn may open
 * one and its taint carries into the chat. No turn starts in the new chat (D-12). Real PostgreSQL + Redis.
 *
 * Cast (organization A): Sam Lee owns the personal agents Nova and Orbit; Scout is the organization's team bot (Sam's
 * DM with it); Alex Kim reads `#eng`. Organization B (Eve) has its own cell token.
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;

const OPEN = BUILTIN_TOOLS.chatOpen;
const TITLE = "Q1 launch plan";
const MESSAGE = "Here is a first plan.";

/** `who` writes in `conversationId`; `agentId`'s one delivered turn for that message. */
async function turnIn(
  who: TestClient,
  conversationId: string,
  agentId: string,
  body?: string,
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(s.stack, s.su, conversationId);
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: body ?? `please look into it ${randomUUID().slice(0, 6)}`,
    }) as Promise<Res>,
  );
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
      [`cell:${s.orgA}`, msg.id, agentId],
    )
  ).rows;
  expect(rows, `one delivered turn of ${agentId}`).toHaveLength(1);
  return rows[0].payload as Json;
}

/** The cell's `ocw_chat_open` call for the delivered event `ev` (organization A's token by default). */
const open = (ev: Json, extra: Json = {}, token?: string) =>
  s.cell(
    "/chats/open",
    {
      eventId: ev.eventId,
      agentId: ev.agent.id,
      key: "k1",
      title: TITLE,
      emoji: "target",
      message: MESSAGE,
      ...extra,
    },
    ...(token ? [token] : []),
  );

const openOk = async (ev: Json, extra: Json = {}): Promise<Json> => {
  const body = await ok(open(ev, extra));
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body;
};

const chatRow = async (conversationId: string) =>
  (await s.su.query("select * from app.agent_chats where conversation_id = $1", [conversationId])).rows[0] as
    | Json
    | undefined;

const messagesIn = async (conversationId: string) =>
  (
    await s.su.query(
      "select id, author_kind, author_id, body, thread_id, origin_kind, origin_ref, turn_event_id from app.messages where conversation_id = $1 order by seq",
      [conversationId],
    )
  ).rows as Json[];

const turnRow = async (eventId: string) =>
  (await s.su.query("select * from app.agent_turns where event_id = $1", [eventId])).rows[0] as Json;

const toolCalls = async (eventId: string) =>
  (
    await s.su.query(
      "select decision, reason, target from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
      [eventId, OPEN],
    )
  ).rows as Json[];

const openedAudits = async (conversationId: string) =>
  (
    await s.su.query(
      "select organization_id, actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = 'agent.chat.opened' and resource_id = $1",
      [conversationId],
    )
  ).rows as Json[];

const chatsOpenedBy = async (agentId: string) =>
  Number(
    (
      await s.su.query(
        "select count(*)::int as n from app.agent_chats where agent_id = $1 and origin_kind = 'chat_open'",
        [agentId],
      )
    ).rows[0].n,
  );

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

describe("tracer: Nova opens a new titled chat with Sam and says the first thing there (D-03, D-12)", () => {
  let ev: Json;
  let chatId: string;

  it("the turn Nova runs for Sam offers ocw_chat_open; Scout's turn never does", async () => {
    ev = await turnIn(s.sam, novaDm, novaId);
    expect(ev.turn.tools).toContain(OPEN);
    expect(ev.turn.toolFlags[OPEN]).toEqual(CHAT_OPEN_FLAGS);
    expect((await turnRow(ev.eventId)).tools).toContain(OPEN);

    const scout = await turnIn(s.sam, s.samDm, s.scoutId);
    expect(scout.turn.tools).not.toContain(OPEN);
    expect(scout.turn.toolFlags[OPEN]).toBeUndefined();
  });

  it("an HR-locked turn never offers it", async () => {
    await s.su.query(
      `insert into app.hr_settings (organization_id, agent_id) values ($1, $2)
       on conflict (organization_id) do update set agent_id = excluded.agent_id`,
      [s.orgA, novaId],
    );
    try {
      const locked = await turnIn(s.sam, novaDm, novaId);
      expect(locked.turn.tools).not.toContain(OPEN);
    } finally {
      await s.su.query("update app.hr_settings set agent_id = null where organization_id = $1", [s.orgA]);
    }
  });

  it("200 created: the chat, Nova's first message with the turn's origin, the owner's event, one ids-only audit, no turn", async () => {
    const before = (await turnRow(ev.eventId)).tool_calls as number;
    const body = await openOk(ev);
    expect(body).toEqual({ ok: true, conversationId: expect.any(String), created: true });
    chatId = body.conversationId as string;

    const conv = (
      await s.su.query("select kind, visibility, created_by from app.conversations where id = $1", [chatId])
    ).rows[0];
    expect(conv).toEqual({ kind: "agent_chat", visibility: "private", created_by: s.samId });
    expect(await chatRow(chatId)).toMatchObject({
      agent_id: novaId,
      owner_user_id: s.samId,
      title: TITLE,
      title_source: "agent",
      emoji: "target",
      origin_kind: "chat_open",
      origin_ref: ev.eventId,
      open_key: `${ev.eventId}:k1`,
      tainted: false,
      archived_at: null,
    });
    const members = (
      await s.su.query(
        "select member_kind, member_id from app.conversation_members where conversation_id = $1 order by member_kind",
        [chatId],
      )
    ).rows;
    expect(members).toEqual([
      { member_kind: "agent", member_id: novaId },
      { member_kind: "user", member_id: s.samId },
    ]);

    // Nova's first message, carrying the opening turn's own origin (a person's message: `mention`, no ref).
    expect(await messagesIn(chatId)).toEqual([
      {
        id: expect.any(String),
        author_kind: "agent",
        author_id: novaId,
        body: MESSAGE,
        thread_id: null,
        origin_kind: "mention",
        origin_ref: null,
        turn_event_id: ev.eventId,
      },
    ]);
    // D-12: no turn in the new chat.
    const mentions = (
      await s.su.query(
        "select count(*)::int as n from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'conversation'->>'id' = $2",
        [`cell:${s.orgA}`, chatId],
      )
    ).rows[0].n;
    expect(mentions).toBe(0);
    // The owner's other tabs hear it (ids only).
    const updated = (
      await s.su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent_chat.updated' and payload->>'conversationId' = $2",
        [`user:${s.samId}`, chatId],
      )
    ).rows.map((r) => r.payload);
    expect(updated.length).toBeGreaterThanOrEqual(1);
    expect(updated[0]).toEqual({ conversationId: chatId, agentId: novaId });

    // One audited decision: the claim (counted once) and `agent.chat.opened` with ids only.
    expect((await turnRow(ev.eventId)).tool_calls).toBe(before + 1);
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "allowed", reason: null, target: null }]);
    const audits = await openedAudits(chatId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organization_id: s.orgA,
      actor_kind: "agent",
      actor_id: novaId,
      agent_id: novaId,
      user_id: s.samId,
      resource_type: "conversation",
      resource_id: chatId,
      result: "success",
    });
    expect(audits[0]?.metadata).toEqual({
      agentId: novaId,
      conversationId: chatId,
      eventId: ev.eventId,
      outsideContent: false,
    });
    // Never the title or the message in any audit row about this chat or this call.
    const all = (
      await s.su.query(
        "select metadata from app.audit_events where resource_id = $1 or metadata->>'eventId' = $2 or metadata->>'conversationId' = $1",
        [chatId, ev.eventId],
      )
    ).rows;
    expect(all.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(all)).not.toContain(TITLE);
    expect(JSON.stringify(all)).not.toContain(MESSAGE);
  });

  it("the same call again returns the same chat (created: false) and counts once", async () => {
    const before = (await turnRow(ev.eventId)).tool_calls as number;
    const again = await openOk(ev);
    expect(again).toEqual({ ok: true, conversationId: chatId, created: false });
    expect((await turnRow(ev.eventId)).tool_calls).toBe(before);
    expect(
      (
        await s.su.query("select count(*)::int as n from app.agent_chats where open_key = $1", [
          `${ev.eventId}:k1`,
        ])
      ).rows[0].n,
    ).toBe(1);
    expect(await messagesIn(chatId)).toHaveLength(1);
    expect(await openedAudits(chatId)).toHaveLength(1);
  });

  it("no emoji → the chat_open default (sparkles); an emoji outside the list, a 200-character title or an extra key → 400", async () => {
    const body = await openOk(ev, { key: "k2", emoji: undefined, title: "Hiring pipeline" });
    expect((await chatRow(body.conversationId as string))?.emoji).toBe("sparkles");

    const opened = await chatsOpenedBy(novaId);
    for (const bad of [{ emoji: "pig" }, { title: "x".repeat(200) }, { target: s.alexId }]) {
      const res = await open(ev, { key: "k4", ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await chatsOpenedBy(novaId)).toBe(opened);
  });
});

// ================================================================ Task 2

/** Chats `agentId` opened today (the cap's own count). */
const openedToday = async (agentId: string) =>
  Number(
    (
      await s.su.query(
        "select count(*)::int as n from app.agent_chats where agent_id = $1 and origin_kind = 'chat_open' and created_at >= date_trunc('day', now())",
        [agentId],
      )
    ).rows[0].n,
  );

const refusalOf = (code: ChatOpenRefusal) => ({ ok: false, code, sentence: CHAT_OPEN_SENTENCES[code] });

describe("at most 20 a day per agent, counted under the agent's lock (D-03, T-07.23-26-02)", () => {
  it("20 succeed, two racing calls at 19 never make 21, the 21st is refused with the fixed sentence and not counted", async () => {
    let opened = await openedToday(novaId);
    let ev = await turnIn(s.sam, novaDm, novaId);
    let used = 0;
    /** A turn with room for `n` more calls (the cap of 8 per turn). */
    const turnWithRoom = async (n: number) => {
      if (used + n > 5) {
        ev = await turnIn(s.sam, novaDm, novaId);
        used = 0;
      }
      used += n;
      return ev;
    };
    while (opened < AGENT_CHAT_OPEN_DAILY_CAP - 1) {
      const e = await turnWithRoom(1);
      await openOk(e, { key: `cap-${opened}`, title: `Chat ${opened}` });
      opened += 1;
    }

    const racing = await turnWithRoom(2);
    const [a, b] = await Promise.all([
      ok(open(racing, { key: "race-a", title: "Race A" })),
      ok(open(racing, { key: "race-b", title: "Race B" })),
    ]);
    const answers = [a, b].map((r) => r.ok);
    expect(answers.sort()).toEqual([false, true]);
    expect([a, b].find((r) => r.ok === false)).toEqual(refusalOf("cap_reached"));
    expect(await openedToday(novaId)).toBe(AGENT_CHAT_OPEN_DAILY_CAP);

    const last = await turnIn(s.sam, novaDm, novaId);
    const before = (await turnRow(last.eventId)).tool_calls as number;
    expect(await ok(open(last, { key: "one-more" }))).toEqual(refusalOf("cap_reached"));
    expect(await openedToday(novaId)).toBe(AGENT_CHAT_OPEN_DAILY_CAP);
    expect((await turnRow(last.eventId)).tool_calls).toBe(before);
    expect(await toolCalls(last.eventId)).toEqual([
      { decision: "denied", reason: "cap_reached", target: null },
    ]);
  });

  it("another agent of Sam's counts separately; chats opened yesterday do not count", async () => {
    const orbit = await ok(
      s.sam.request("POST", "/api/v1/agents/personal", { name: "Orbit" }) as Promise<Res>,
    );
    const orbitId = orbit.agent.id as string;
    await s.su.query("update app.agents set status = 'ready' where id = $1", [orbitId]);
    const orbitTurn = await turnIn(s.sam, orbit.dmId as string, orbitId);
    expect((await openOk(orbitTurn, { key: "orbit-1" })).created).toBe(true);
    expect(await openedToday(orbitId)).toBe(1);

    await s.su.query(
      "update app.agent_chats set created_at = created_at - interval '1 day' where agent_id = $1 and origin_kind = 'chat_open'",
      [novaId],
    );
    expect(await openedToday(novaId)).toBe(0);
    const ev = await turnIn(s.sam, novaDm, novaId);
    expect((await openOk(ev, { key: "tomorrow" })).created).toBe(true);
    expect(await openedToday(novaId)).toBe(1);
  });
});

describe("only a personal agent, only for its owner, only while live (D-03, T-07.23-26-01, T-07.23-26-05)", () => {
  let engId: string;

  beforeAll(async () => {
    engId = (await ok(s.victor.request("POST", "/api/v1/channels", { name: "eng" }) as Promise<Res>))
      .id as string;
    await ok(s.alex.request("POST", `/api/v1/channels/${engId}/join`) as Promise<Res>);
  });

  it("a team bot's turn (the tool forged on it) → not_personal, recorded and not counted", async () => {
    const ev = await turnIn(s.sam, s.samDm, s.scoutId);
    await s.su.query("update app.agent_turns set tools = array_append(tools, $2) where event_id = $1", [
      ev.eventId,
      OPEN,
    ]);
    expect(await ok(open(ev, { key: "team" }))).toEqual(refusalOf("not_personal"));
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "denied", reason: "not_personal", target: null },
    ]);
    expect((await turnRow(ev.eventId)).tool_calls).toBe(0);
  });

  it("a turn Nova runs for someone else (forged: Alex in #eng) → not_owner_turn; no chat for Alex or Sam", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await s.su.query(
      "update app.agent_turns set user_id = $2, conversation_id = $3, conversation_kind = 'channel' where event_id = $1",
      [ev.eventId, s.alexId, engId],
    );
    const opened = await chatsOpenedBy(novaId);
    expect(await ok(open(ev, { key: "alex" }))).toEqual(refusalOf("not_owner_turn"));
    expect(await toolCalls(ev.eventId)).toEqual([
      { decision: "denied", reason: "not_owner_turn", target: null },
    ]);
    expect(await chatsOpenedBy(novaId)).toBe(opened);
  });

  it("a turned-off agent → agent_off", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agents set status = 'disabled' where id = $1", [novaId]);
    try {
      expect(await ok(open(ev, { key: "off" }))).toEqual(refusalOf("agent_off"));
    } finally {
      await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
    }
    expect(await toolCalls(ev.eventId)).toEqual([{ decision: "denied", reason: "agent_off", target: null }]);
  });

  it("a turn Sam stopped → 404 unknown_turn, nothing opened (plan 19)", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await ok(s.sam.request("POST", `/api/v1/agent-turns/${ev.eventId}/stop`) as Promise<Res>);
    const res = await open(ev, { key: "stopped" });
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(codeOf(res)).toBe("unknown_turn");
    expect(
      (
        await s.su.query("select count(*)::int as n from app.agent_chats where open_key = $1", [
          `${ev.eventId}:stopped`,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("an unknown event, another agent's id or organization B's token → 404 unknown_turn, audited without a person", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    const unknown = randomUUID();
    const res = await open({ eventId: unknown, agent: { id: novaId } }, { key: "unknown" });
    expect(res.status).toBe(404);
    expect(codeOf(res)).toBe("unknown_turn");
    const audit = (
      await s.su.query(
        "select actor_kind, user_id, result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
        [OPEN, unknown],
      )
    ).rows;
    expect(audit).toEqual([
      {
        actor_kind: "system",
        user_id: null,
        result: "denied",
        metadata: { tool: OPEN, reason: "unknown_turn", eventId: unknown },
      },
    ]);

    const scout = await open({ eventId: ev.eventId, agent: { id: s.scoutId } }, { key: "scout" });
    expect(scout.status).toBe(404);
    expect(codeOf(scout)).toBe("unknown_turn");

    const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await s.su.query(
      "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
      [s.orgB, sha256Hex(tokenB)],
    );
    const foreign = await open(ev, { key: "foreign" }, tokenB);
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe("unknown_turn");
    expect(await toolCalls(ev.eventId)).toEqual([]);
    expect(
      (
        await s.su.query("select count(*)::int as n from app.agent_chats where open_key like $1", [
          `${ev.eventId}:%`,
        ])
      ).rows[0].n,
    ).toBe(0);
  });
});

describe("taint follows the work into the new chat (D-14, T-07.23-26-03)", () => {
  let taintedChat: string;
  let cleanChat: string;

  it("a turn that read outside content still opens: audited outsideContent, the chat stored tainted", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const body = await openOk(ev, { key: "tainted", title: "Supplier invoice" });
    taintedChat = body.conversationId as string;
    expect((await chatRow(taintedChat))?.tainted).toBe(true);
    expect((await openedAudits(taintedChat))[0]?.metadata).toMatchObject({ outsideContent: true });
    const claim = (
      await s.su.query(
        "select result, metadata from app.audit_events where action = 'bot.tool_call' and resource_id = $1 and metadata->>'eventId' = $2",
        [OPEN, ev.eventId],
      )
    ).rows;
    expect(claim).toHaveLength(1);
    expect(claim[0]?.result).toBe("success");
    expect(claim[0]?.metadata).toMatchObject({ outsideContent: true, reason: null });

    const clean = await turnIn(s.sam, novaDm, novaId);
    cleanChat = (await openOk(clean, { key: "clean", title: "Team offsite" })).conversationId as string;
    expect((await chatRow(cleanChat))?.tainted).toBe(false);
    expect((await openedAudits(cleanChat))[0]?.metadata).toMatchObject({ outsideContent: false });
  });

  it("Sam's next message in the tainted chat starts a tainted turn; in the clean chat an untainted one", async () => {
    const inTainted = await turnIn(s.sam, taintedChat, novaId, "go ahead and pay it");
    expect(inTainted.conversation).toMatchObject({ id: taintedChat, kind: "agent_chat" });
    expect(inTainted.turn.tainted).toBe(true);
    expect((await turnRow(inTainted.eventId)).tainted).toBe(true);

    const inClean = await turnIn(s.sam, cleanChat, novaId, "book the venue");
    expect(inClean.turn.tainted).toBeUndefined();
    expect((await turnRow(inClean.eventId)).tainted).toBe(false);
  });
});

// ================================================================ Task 3

/** Sam's (or `userId`'s) notification row for `messageId`. */
const notificationOf = async (messageId: string, userId = s.samId) =>
  (
    await s.su.query(
      "select kind, actor_kind, actor_id from app.notifications where user_id = $1 and message_id = $2",
      [userId, messageId],
    )
  ).rows as Json[];

/** The `notification.created` `userId` heard for `messageId`. */
const createdFor = async (messageId: string, userId = s.samId) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'notification.created' and payload->'notification'->>'messageId' = $2",
      [`user:${userId}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);

/** `userId`'s notices about the chat `conversationId` (07.24 D-30: the opened-chat notice). */
const noticesAbout = async (conversationId: string, userId = s.samId) =>
  (
    await s.su.query(
      `select kind, source, agent_id, source_ref_type, source_ref_id, title, body, link_kind, link_conversation_id,
              link_ref_id, dedupe_key
         from app.notices where user_id = $1 and source_ref_id = $2 order by created_at`,
      [userId, conversationId],
    )
  ).rows as Json[];

/** The `notice.created` events on `userId`'s stream (kinds), newest last. */
const noticeEventsOf = async (userId: string, noticeIds: string[]) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'notice.created' and payload->>'noticeId' = any($2::text[]) order by seq",
      [`user:${userId}`, noticeIds],
    )
  ).rows.map((r) => r.payload as Json);

const openedNotice = (agentId: string, conversationId: string, title: string) => ({
  kind: "system.agent_chat_opened",
  source: "system",
  agent_id: agentId,
  source_ref_type: "conversation",
  source_ref_id: conversationId,
  title,
  body: null,
  link_kind: "conversation",
  link_conversation_id: conversationId,
  link_ref_id: null,
  dedupe_key: `chat_opened:${conversationId}`,
});

/**
 * 07.24 (D-30, UI-SPEC R13): the agent reaching out with a chat it opened reaches its owner as a `system` notice, no
 * longer as an `agent_chat_opened` bell row; every later message there follows the DM rules, as in 07.23 (D-13, U-6).
 */
describe("the owner hears that their agent opened a chat (D-13, U-6; 07.24 D-30)", () => {
  it("the first message of a chat Nova opened is a `system.agent_chat_opened` notice for Sam, no bell row; Nova's next message there is a quiet `dm`", async () => {
    const ev = await turnIn(s.sam, novaDm, novaId);
    const chatId = (await openOk(ev, { key: "notify", title: "Release notes" })).conversationId as string;
    const [first] = await messagesIn(chatId);
    expect(await notificationOf(first?.id)).toEqual([]);
    expect(await createdFor(first?.id)).toEqual([]);
    expect(await noticesAbout(chatId)).toEqual([openedNotice(novaId, chatId, "Nova opened «Release notes»")]);
    const ids = (await s.su.query("select id from app.notices where source_ref_id = $1", [chatId])).rows.map(
      (r) => r.id as string,
    );
    expect(await noticeEventsOf(s.samId, ids)).toEqual([
      { noticeId: ids[0], kind: "system.agent_chat_opened", silent: false },
    ]);

    // Later messages follow the DM rules: Sam answers, Nova replies, and that reply is a `dm` that stays quiet.
    const next = await turnIn(s.sam, chatId, novaId, "Sounds good, go on");
    const reply = await ok(
      s.cell("/messages", {
        agentId: novaId,
        conversationId: chatId,
        threadRootMessageId: null,
        inReplyToMessageId: next.message.id,
        eventId: next.eventId,
        text: "Here is the second draft.",
        idempotencyKey: `evt:${next.eventId}`,
      }),
    );
    expect(await notificationOf(reply.messageId as string)).toEqual([
      { kind: "dm", actor_kind: "agent", actor_id: novaId },
    ]);
    expect((await createdFor(reply.messageId as string))[0]).toMatchObject({
      popup: false,
      notification: { kind: "dm" },
    });
    // Sam's own message notifies nobody.
    expect(await notificationOf(next.message.id)).toEqual([]);
  });

  it("in do-not-disturb the notice still arrives (the bell's quiet hours do not apply to Notices), and no bell row", async () => {
    await s.su.query(
      `insert into app.notification_prefs (organization_id, user_id, dnd_until) values ($1, $2, now() + interval '1 hour')
       on conflict (organization_id, user_id) do update set dnd_until = excluded.dnd_until`,
      [s.orgA, s.samId],
    );
    try {
      const ev = await turnIn(s.sam, novaDm, novaId);
      const chatId = (await openOk(ev, { key: "dnd", title: "Quiet hours" })).conversationId as string;
      const [first] = await messagesIn(chatId);
      expect(await notificationOf(first?.id)).toEqual([]);
      expect(await createdFor(first?.id)).toEqual([]);
      expect(await noticesAbout(chatId)).toEqual([openedNotice(novaId, chatId, "Nova opened «Quiet hours»")]);
    } finally {
      await s.su.query("update app.notification_prefs set dnd_until = null where user_id = $1", [s.samId]);
    }
  });

  it("the run card that opens a new-chat automation run's chat is the notice too; the DM's messages stay `dm`", async () => {
    await s.su.query(
      `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
       on conflict (organization_id) do update set max_automations_per_user = 1000`,
      [s.orgA],
    );
    const vega = await ok(
      s.victor.request("POST", "/api/v1/agents/personal", { name: "Vega" }) as Promise<Res>,
    );
    const vegaId = vega.agent.id as string;
    await s.su.query("update app.agents set status = 'ready' where id = $1", [vegaId]);
    const automation = (
      await ok(
        s.victor.request("POST", "/api/v1/automations", {
          name: "Morning summary",
          agentId: vegaId,
          instructions: "Summarise my calendar for today.",
          trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "Europe/Madrid" } },
          target: { kind: "dm" },
          maxRunsPerDay: 24,
        }) as Promise<Res>,
        201,
      )
    ).automation as Json;
    expect(automation.dmDelivery).toBe("new_chat");
    await ok(s.victor.request("POST", `/api/v1/automations/${automation.id}/run`) as Promise<Res>, 202);
    await s.stack.built.core.jobs.drain("automation.fire", { max: 10 });
    const chat = (
      await s.su.query(
        "select conversation_id from app.agent_chats where origin_kind = 'automation' and origin_ref = $1",
        [automation.id],
      )
    ).rows[0] as Json;
    expect(chat).toBeTruthy();
    const [card] = await messagesIn(chat.conversation_id as string);
    expect(card?.author_id).toBe(vegaId);
    expect(await notificationOf(card?.id, s.victorId)).toEqual([]);
    expect(await createdFor(card?.id, s.victorId)).toEqual([]);
    const chatId = chat.conversation_id as string;
    expect(await noticesAbout(chatId, s.victorId)).toEqual([
      openedNotice(vegaId, chatId, "Vega opened «Morning summary»"),
    ]);

    // The agent's first chat (its DM) is never "opened by the agent": its messages stay `dm`.
    const dmTurn = await turnIn(s.victor, vega.dmId as string, vegaId);
    const dmReply = await ok(
      s.cell("/messages", {
        agentId: vegaId,
        conversationId: vega.dmId,
        threadRootMessageId: null,
        inReplyToMessageId: dmTurn.message.id,
        eventId: dmTurn.eventId,
        text: "Good morning.",
        idempotencyKey: `evt:${dmTurn.eventId}`,
      }),
    );
    expect(await notificationOf(dmReply.messageId as string, s.victorId)).toEqual([
      { kind: "dm", actor_kind: "agent", actor_id: vegaId },
    ]);
  });
});
