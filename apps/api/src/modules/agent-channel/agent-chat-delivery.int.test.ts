import { randomUUID } from "node:crypto";
import { agentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeCellPlugin } from "../../../../../e2e/support/fake-cell-plugin";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { endInterviewForTest } from "../../testing-onboarding";
import { unreadAgentChatCounts } from "../chat";
import { startTask } from "./tasks";

/**
 * 07.23-05 (TRACER; D-02, AGS-02, T-07.23-05-03/-04): the owner starts a second chat with their personal agent and the
 * agent receives it exactly like a DM message, with its own history. The whole server path on real PostgreSQL + Redis:
 * the create route (chat module) → resolver → `agent_chats`, members and the message in one transaction → the chat ↔
 * agent-channel bridge (flat history, task offer, `turnPolicy` deciding it as the DM, the `agent_turns` row keeping the
 * real kind) → `agent.mention.v1` on `cell:<org>` → the bot's reply through the Agent Channel API → the chat.
 *
 * Cast: Víctor (admin), Sam (developer, owns the personal agent).
 */

const CELL_TOKEN = "ocw-test-cell-token-agent-chat-delivery-0123456";
const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let orgId: string;
let samId: string;
let botId: string;
let dmId: string;
let plugin: FakeCellPlugin;

/** The tracer's chat and its first message (set by the first cases, read by the later ones). */
let chatId: string;
let firstMessageId: string;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function joinAs(email: string, name: string, role: "developer" | "standard") {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

/** The one `agent.mention.v1` delivered to the bot for `messageId`. */
async function deliveredFor(messageId: string): Promise<Json> {
  const rows = (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${orgId}`, messageId],
    )
  ).rows as Array<{ payload: Json }>;
  expect(rows).toHaveLength(1);
  return rows[0]?.payload as Json;
}

/** Sam posts `body` in `conversationId` (the daily usage is cleared first: the suite delivers many turns). */
async function post(conversationId: string, body: string): Promise<string> {
  // Each fixture prompt below is a separate turn. Complete the previous delivery through the cell route.
  const active = await su.query<{ event_id: string }>(
    "select event_id from app.agent_turns where conversation_id=$1 and agent_id=$2 and done_at is null and stopped_at is null",
    [conversationId, botId],
  );
  for (const turn of active.rows) {
    const result = await plugin.request<Json>("POST", `/turns/${turn.event_id}/done`, {
      agentId: botId,
      outcome: "replied",
    });
    expect(result.status).toBe(200);
  }
  await su.query("delete from app.agent_usage_daily");
  const msg = await ok(sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body }));
  return msg.id as string;
}

/** The bot answers a delivered mention through the Agent Channel API, as OpenClaw does. */
async function reply(mention: Json, text: string): Promise<string> {
  const res = await plugin.request<Json>("POST", "/messages", {
    agentId: botId,
    conversationId: mention.conversation.id,
    threadRootMessageId: mention.thread.rootMessageId,
    text,
    eventId: mention.eventId,
    inReplyToMessageId: mention.message.id,
    idempotencyKey: `bot-${randomUUID()}`,
  });
  expect(res.status).toBe(200);
  return (res.body as Json).messageId as string;
}

/** Sam reads `conversationId` up to its newest message. */
async function readAll(conversationId: string) {
  const seq = Number(
    (
      await su.query("select coalesce(max(seq), 0) as s from app.messages where conversation_id = $1", [
        conversationId,
      ])
    ).rows[0].s,
  );
  await ok(sam.request("POST", `/api/v1/conversations/${conversationId}/read`, { seq }));
}

const historyTexts = (mention: Json) => (mention.threadHistory as Json[]).map((h) => h.text as string);

const lastActivity = async (conversationId: string) =>
  (
    await su.query("select last_activity_at from app.agent_chats where conversation_id = $1", [
      conversationId,
    ])
  ).rows[0]?.last_activity_at as Date;

const userEvents = async (type: string) =>
  (
    await su.query("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `user:${samId}`,
      type,
    ])
  ).rows.map((r) => r.payload as Json);

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN }));
  orgId = setup.organization.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee", "developer");
  const created = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  botId = created.agent.id;
  dmId = created.dmId;
  plugin = new FakeCellPlugin({ apiUrl: stack.baseUrl, token: CELL_TOKEN });
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("tracer: a second chat with the personal agent is delivered like the DM, with its own history (D-02)", () => {
  it("a new personal agent's DM gets its first-chat row in the same transaction", async () => {
    const rows = (
      await su.query(
        "select agent_id, owner_user_id, title, title_source, emoji, origin_kind from app.agent_chats where conversation_id = $1",
        [dmId],
      )
    ).rows;
    expect(rows).toEqual([
      {
        agent_id: botId,
        owner_user_id: samId,
        title: "First chat",
        // Named by the owner's first post there (D-04), like a chat they start.
        title_source: "pending",
        emoji: "chat",
        origin_kind: "dm",
      },
    ]);
  });

  it("POST /agents/:id/chats creates the agent chat, its row, its two members and the first message; the bot gets one DM-like mention", async () => {
    await su.query("delete from app.agent_usage_daily");
    const res = await ok(
      sam.request("POST", `/api/v1/agents/${botId}/chats`, { body: "Plan the Q1 launch" }),
    );
    chatId = res.chat.id;
    firstMessageId = res.message.id;
    expect(res.chat).toMatchObject({
      id: chatId,
      agentId: botId,
      titleSource: "pending",
      emoji: "chat",
      isFirstChat: false,
      openedByAgent: false,
      archived: false,
      pinnedAt: null,
      unread: false,
    });
    expect(res.chat.title.length).toBeGreaterThan(0);
    expect(res.message).toMatchObject({ conversationId: chatId, body: "Plan the Q1 launch" });

    const conv = (
      await su.query(
        "select kind, visibility, layout, created_by, dm_key from app.conversations where id = $1",
        [chatId],
      )
    ).rows[0];
    expect(conv).toEqual({
      kind: "agent_chat",
      visibility: "private",
      layout: "text",
      created_by: samId,
      dm_key: null,
    });
    const chatRow = (
      await su.query(
        "select agent_id, owner_user_id, title_source, emoji, origin_kind, archived_at from app.agent_chats where conversation_id = $1",
        [chatId],
      )
    ).rows[0];
    expect(chatRow).toEqual({
      agent_id: botId,
      owner_user_id: samId,
      title_source: "pending",
      emoji: "chat",
      origin_kind: "human",
      archived_at: null,
    });
    const members = (
      await su.query(
        "select member_kind, member_id, role from app.conversation_members where conversation_id = $1 order by member_kind desc",
        [chatId],
      )
    ).rows;
    expect(members).toEqual([
      { member_kind: "user", member_id: samId, role: "owner" },
      { member_kind: "agent", member_id: botId, role: "member" },
    ]);

    const mention = await deliveredFor(firstMessageId);
    expect(mention.agent.id).toBe(botId);
    expect(mention.conversation).toMatchObject({ id: chatId, kind: "agent_chat" });
    expect(mention.thread.rootMessageId).toBe(firstMessageId);
    expect(mention.message.author).toMatchObject({ kind: "user", id: samId });
    expect(mention.threadHistory).toEqual([]);
    // The agent chat is the bot's and its owner's alone, like the DM.
    expect((mention.roster as Json[]).map((r) => `${r.kind}:${r.id}`).sort()).toEqual(
      [`agent:${botId}`, `user:${samId}`].sort(),
    );
  });

  it("the bot's reply through the Agent Channel API lands flat in the agent chat and reaches conv:<chat>", async () => {
    const mention = await deliveredFor(firstMessageId);
    // The owner's first message named the chat (07.23-17, D-04): let that run settle so the count below is the reply's.
    for (const until = Date.now() + 15_000; ; ) {
      const [r] = (
        await su.query("select title_source from app.agent_chats where conversation_id = $1", [chatId])
      ).rows;
      if (r?.title_source !== "pending") break;
      if (Date.now() > until) throw new Error("the chat's title did not settle");
      await new Promise((res) => setTimeout(res, 50));
    }
    const before = await lastActivity(chatId);
    const updatesBefore = (await userEvents("agent_chat.updated")).length;
    const replyId = await reply(mention, "Here is a plan for Q1");
    const row = (
      await su.query(
        "select conversation_id, thread_id, author_kind, author_id from app.messages where id = $1",
        [replyId],
      )
    ).rows[0];
    expect(row).toEqual({ conversation_id: chatId, thread_id: null, author_kind: "agent", author_id: botId });
    const convEvents = (
      await su.query("select type from app.stream_events where stream_id = $1 order by seq", [
        `conv:${chatId}`,
      ])
    ).rows as Array<{ type: string }>;
    expect(convEvents.filter((e) => e.type === "message.created")).toHaveLength(2);
    // The bot's post moves the chat's activity forward and tells its owner (ids only).
    expect((await lastActivity(chatId)).getTime()).toBeGreaterThanOrEqual(before.getTime());
    const updates = await userEvents("agent_chat.updated");
    expect(updates.length).toBe(updatesBefore + 1);
    expect(updates.at(-1)).toEqual({ conversationId: chatId, agentId: botId });
  });

  it("the owner's second message carries the first message and the reply as history; the DM and other chats hold none of it", async () => {
    const before = await lastActivity(chatId);
    const second = await post(chatId, "Add a launch checklist");
    const mention = await deliveredFor(second);
    expect(mention.conversation).toMatchObject({ id: chatId, kind: "agent_chat" });
    expect(historyTexts(mention)).toEqual(["Plan the Q1 launch", "Here is a plan for Q1"]);
    expect((await lastActivity(chatId)).getTime()).toBeGreaterThan(before.getTime());

    // Another agent chat of Sam's: its own history only.
    const other = await ok(sam.request("POST", `/api/v1/agents/${botId}/chats`, { body: "Weekend ideas" }));
    const otherSecond = await post(other.chat.id, "Something outdoors");
    expect(historyTexts(await deliveredFor(otherSecond))).toEqual(["Weekend ideas"]);

    // The DM still delivers as a DM, with its own history (regression).
    const dmFirst = await post(dmId, "my private note");
    const dmMention = await deliveredFor(dmFirst);
    expect(dmMention.conversation).toMatchObject({ id: dmId, kind: "dm" });
    expect(dmMention.turn.tools).not.toContain("ocw_mission_propose");
    expect(dmMention.thread.rootMessageId).toBe(dmFirst);
    const dmSecond = await post(dmId, "and another");
    const dmHistory = historyTexts(await deliveredFor(dmSecond));
    expect(dmHistory).toContain("my private note");
    for (const text of [
      "Plan the Q1 launch",
      "Here is a plan for Q1",
      "Weekend ideas",
      "Something outdoors",
    ]) {
      expect(dmHistory).not.toContain(text);
    }
  });

  it("agent_turns keeps the real kind and the agent chat turn gets exactly the DM turn's tools", async () => {
    // Compare two ordinary turns. The first DM remains an interview until the owner ends it.
    await endInterviewForTest(su, botId);
    const chatMsg = await post(chatId, "What is next?");
    const dmMsg = await post(dmId, "What is next?");
    const turns = (
      await su.query(
        "select message_id, conversation_kind, user_id, tools, tool_flags from app.agent_turns where message_id = any($1::uuid[])",
        [[chatMsg, dmMsg]],
      )
    ).rows as Json[];
    const chatTurn = turns.find((t) => t.message_id === chatMsg);
    const dmTurn = turns.find((t) => t.message_id === dmMsg);
    expect(chatTurn).toMatchObject({ conversation_kind: "agent_chat", user_id: samId });
    expect(dmTurn).toMatchObject({ conversation_kind: "dm", user_id: samId });
    expect(chatTurn?.tools).toContain("ocw_mission_propose");
    expect(chatTurn?.tools).toEqual(dmTurn?.tools);
    expect(chatTurn?.tool_flags).toEqual(dmTurn?.tool_flags);
  });

  it("a long task is keyed per chat: one in the agent chat and one in the DM are active at once (thread null)", async () => {
    const start = async (messageId: string) => {
      const mention = await deliveredFor(messageId);
      return stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, async (tx) => {
        const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, mention.eventId));
        if (!turn) throw new Error("no turn");
        return startTask(tx, stack.built.core, {
          turn,
          goal: "Track the launch",
          auditBase: { clientKind: "agent", sessionId: "cell:test" },
        });
      });
    };
    const inChat = await start(await post(chatId, "Keep working on the launch"));
    const inDm = await start(await post(dmId, "Keep working on my notes"));
    expect(inChat.ok).toBe(true);
    expect(inDm.ok).toBe(true);
    const tasks = (
      await su.query(
        "select conversation_id, thread_root_id from app.bot_tasks where agent_id = $1 and status in ('running','waiting')",
        [botId],
      )
    ).rows;
    expect(tasks).toHaveLength(2);
    expect(new Set(tasks.map((t) => t.conversation_id))).toEqual(new Set([chatId, dmId]));
    for (const t of tasks) expect(t.thread_root_id).toBeNull();
    // Another message of the same agent chat finds the chat's task (one task per chat, not per message).
    const again = await start(await post(chatId, "And one more thing"));
    expect(again).toMatchObject({ ok: false, code: "task_active" });
  });

  it("unreadAgentChatCounts counts the owner's chats with an unread bot message, per agent", async () => {
    const counts = async () =>
      Object.fromEntries(
        await stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, (tx) =>
          unreadAgentChatCounts(tx, samId),
        ),
      );
    // Read everything first: only what the bot says after this counts.
    const all = (
      await su.query("select conversation_id from app.agent_chats where agent_id = $1", [botId])
    ).rows.map((r) => r.conversation_id as string);
    for (const id of all) await readAll(id);
    expect(await counts()).toEqual({ [botId]: 0 });

    const asked = await post(chatId, "Anything else?");
    await readAll(chatId);
    const answer = await reply(await deliveredFor(asked), "One more idea");
    expect(await counts()).toEqual({ [botId]: 1 });

    const seq = Number((await su.query("select seq from app.messages where id = $1", [answer])).rows[0].seq);
    await ok(sam.request("POST", `/api/v1/conversations/${chatId}/read`, { seq }));
    expect(await counts()).toEqual({ [botId]: 0 });
  });
});
