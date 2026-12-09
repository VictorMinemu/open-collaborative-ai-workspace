import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, CHAT_OPEN_FLAGS } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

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
async function turnIn(who: TestClient, conversationId: string, agentId: string, body?: string): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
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
  (await s.su.query("select * from app.agent_chats where conversation_id = $1", [conversationId]))
    .rows[0] as Json | undefined;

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
