import { randomUUID } from "node:crypto";
import { composeNoticeTitle, NoticeList } from "@ocw/contracts";
import { accountPoolAccounts } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createNoticeWriter } from "../../lib/notices";
import type { TestClient } from "../../testing";
import { eventually } from "../../testing-device";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import {
  botMessagesOf,
  continueAs,
  finishAs,
  setTask,
  startTaskFor,
  TASK_GOAL,
  taskRow,
} from "../../testing-tasks";
import {
  addClaudeToken,
  announcePoolAlert,
  markNeedsSignIn,
  runTokenExpiryPass,
  setCredentialHealth,
} from "../account-pool";
import { finishTask, lockTask } from "../agent-channel/tasks";

/**
 * 07.24-23 (AGS2-02; D-06, D-29, D-30; T-0724-23-*): the task and system producers of notices, each written through the
 * one writer (`core.notices` → `app.insert_notice`) in the transaction of its fact. Real PostgreSQL + Redis.
 *
 * - A long task's end reaches the person who asked: `task.finished` when it is done, `task.stopped` when a moderator or
 *   the platform stopped it (or the bot ended it blocked); never when they stopped it themselves or can no longer read
 *   its conversation. The chat posts of 07.17.1.1.2 are unchanged.
 * - A pool account needing a new sign-in, and a Claude setup token at its 30- and 7-day warnings, reach every pool
 *   admin (`poolAlertRecipients`) once per state change or threshold; members get none; `account_pool.alert` stays.
 *
 * Cast (organization A): Sam Lee asks (a standard member); Alex Kim is another member (made an admin for the pool cases);
 * Víctor is the admin (a moderator of every channel). Scout is the organization's team bot.
 */

let s: SandboxStack;
let engId: string;
let scoutName: string;

const DAY = 86_400_000;

/** Every notice whose source is `refId`, for anyone, oldest first. */
const noticesOf = async (refId: string) =>
  (
    await s.su.query(
      `select user_id, kind, source, agent_id, source_ref_type, source_ref_id, title, body, link_kind,
              link_conversation_id, link_ref_id, state, silent, dedupe_key
         from app.notices where source_ref_id = $1 order by created_at, user_id`,
      [refId],
    )
  ).rows as Json[];

/** The `notice.created` events on `userId`'s stream that name one of `noticeIds`. */
const createdEventsFor = async (userId: string, noticeIds: string[]) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'notice.created' and payload->>'noticeId' = any($2::text[])",
      [`user:${userId}`, noticeIds],
    )
  ).rows.map((r) => r.payload as Json);

const noticeIdsOf = async (refId: string) =>
  (await s.su.query("select id from app.notices where source_ref_id = $1", [refId])).rows.map(
    (r) => r.id as string,
  );

const listOf = async (who: TestClient): Promise<NoticeList> =>
  NoticeList.parse(await ok(who.request("GET", "/api/v1/me/notices?tab=open") as Promise<Res>));

const stop = (who: TestClient, taskId: string) => who.request("POST", `/api/v1/bot-tasks/${taskId}/stop`);

beforeAll(async () => {
  s = await startSandboxStack();
  engId = (
    await ok(
      s.victor.request("POST", "/api/v1/channels", { name: "eng", visibility: "public" }) as Promise<Res>,
    )
  ).id as string;
  for (const member of [
    { kind: "agent", id: s.scoutId },
    { kind: "user", id: s.samId },
    { kind: "user", id: s.alexId },
  ]) {
    await ok(s.victor.request("POST", `/api/v1/channels/${engId}/members`, member) as Promise<Res>);
  }
  await ok(s.victor.request("PUT", "/api/v1/bot-policy", { tasks: { maxRunning: 100 } }) as Promise<Res>);
  scoutName = (await s.su.query("select name from app.agents where id = $1", [s.scoutId])).rows[0]
    .name as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

// ================================================================ Task 1: long tasks

describe("a long task's end reaches the person who asked (D-06)", () => {
  it("finished → one task.finished for Sam, linking to the task card, announced only on Sam's stream", async () => {
    const { taskId, event } = await startTaskFor(s, { who: s.sam, conversationId: engId });
    const res = await finishAs(s, event, { summary: "Three findings", outcome: "done" });
    expect(res.body).toEqual({ ok: true, status: "done" });
    const card = (await taskRow(s, taskId)).card_message_id as string;

    const title = `${scoutName} finished «${TASK_GOAL}»`;
    expect(composeNoticeTitle("task.finished", { agent: scoutName, goal: TASK_GOAL })).toBe(title);
    expect(await noticesOf(taskId)).toEqual([
      {
        user_id: s.samId,
        kind: "task.finished",
        source: "task",
        agent_id: s.scoutId,
        source_ref_type: "bot_task",
        source_ref_id: taskId,
        title,
        body: null,
        link_kind: "message",
        link_conversation_id: engId,
        link_ref_id: card,
        state: "open",
        silent: false,
        dedupe_key: `task:${taskId}:end`,
      },
    ]);
    const [noticeId] = await noticeIdsOf(taskId);
    const listed = (await listOf(s.sam)).items.find((n) => n.id === noticeId);
    expect(listed).toMatchObject({
      kind: "task.finished",
      title,
      link: { kind: "message", conversationId: engId, messageId: card },
    });
    expect(await createdEventsFor(s.samId, [noticeId as string])).toEqual([
      { noticeId, kind: "task.finished", silent: false },
    ]);
    for (const other of [s.alexId, s.victorId]) {
      expect(await createdEventsFor(other, [noticeId as string])).toEqual([]);
    }
  });

  it("written in the transaction of the end: a finish that rolls back leaves no notice and the task running", async () => {
    const { taskId, event } = await startTaskFor(s, { who: s.sam, conversationId: engId });
    const { core } = s.stack.built;
    await expect(
      core.db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
        const task = await lockTask(tx, taskId);
        if (!task) throw new Error("no task");
        const ended = await finishTask(tx, core, task, {
          turn: { eventId: event.eventId as string },
          summary: "Done",
          outcome: "done",
        });
        expect(ended?.status).toBe("done");
        throw new Error("forced rollback");
      }),
    ).rejects.toThrow("forced rollback");
    expect(await noticesOf(taskId)).toEqual([]);
    expect((await taskRow(s, taskId)).status).toBe("running");
  });

  it("a moderator stops it → task.stopped for Sam; the moderator gets none; no chat message", async () => {
    const { taskId } = await startTaskFor(s, { who: s.sam, conversationId: engId });
    expect((await stop(s.victor, taskId)).status).toBe(200);
    const notices = await noticesOf(taskId);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      user_id: s.samId,
      kind: "task.stopped",
      source: "task",
      title: `${scoutName} stopped working on «${TASK_GOAL}»`,
      link_kind: "message",
      dedupe_key: `task:${taskId}:end`,
    });
    // The person Stop posts nothing in the thread (07.17.1.1.2 PD-18), unchanged.
    await new Promise((r) => setTimeout(r, 300));
    expect(await botMessagesOf(s, taskId)).toEqual([]);
  });

  it("Sam stopping his own task writes no notice", async () => {
    const { taskId } = await startTaskFor(s, { who: s.sam, conversationId: engId });
    expect((await stop(s.sam, taskId)).status).toBe(200);
    expect((await taskRow(s, taskId)).status).toBe("stopped");
    expect(await noticesOf(taskId)).toEqual([]);
  });

  it("the platform stops it (all its turns used) → task.stopped; the @sam stop sentence is posted exactly as before", async () => {
    const { taskId, event } = await startTaskFor(s, { who: s.sam, conversationId: engId });
    await setTask(s, taskId, { turns_used: 40 });
    expect((await continueAs(s, event)).body).toMatchObject({ ok: false, code: "budget_turns" });
    const notices = await noticesOf(taskId);
    expect(notices.map((n) => [n.user_id, n.kind, n.title])).toEqual([
      [s.samId, "task.stopped", `${scoutName} stopped working on «${TASK_GOAL}»`],
    ]);
    const posted = await eventually(async () => {
      const m = await botMessagesOf(s, taskId);
      return m.length > 0 ? m : undefined;
    });
    expect(posted.map((m) => m.body)).toEqual([
      "@sam I stopped this task after 40 turns, the limit for one task. The card shows where it got to.",
    ]);
  });

  it("the bot ends it blocked → task.stopped, beside its one message to Sam", async () => {
    const { taskId, event } = await startTaskFor(s, { who: s.sam, conversationId: engId });
    expect((await finishAs(s, event, { summary: "Need the password", outcome: "blocked" })).body).toEqual({
      ok: true,
      status: "failed",
    });
    expect((await noticesOf(taskId)).map((n) => [n.user_id, n.kind])).toEqual([[s.samId, "task.stopped"]]);
    const posted = await eventually(async () => {
      const m = await botMessagesOf(s, taskId);
      return m.length > 0 ? m : undefined;
    });
    expect(posted.map((m) => m.body)).toEqual([
      "@sam I need you to go on with this task. See my reply in this conversation.",
    ]);
  });

  it("no notice when Sam can no longer read the task's conversation", async () => {
    const opsId = (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: `ops-${randomUUID().slice(0, 6)}`,
          visibility: "private",
        }) as Promise<Res>,
      )
    ).id as string;
    for (const member of [
      { kind: "agent", id: s.scoutId },
      { kind: "user", id: s.samId },
    ]) {
      await ok(s.victor.request("POST", `/api/v1/channels/${opsId}/members`, member) as Promise<Res>);
    }
    const { taskId } = await startTaskFor(s, { who: s.sam, conversationId: opsId });
    await s.su.query(
      "delete from app.conversation_members where conversation_id = $1 and member_kind = 'user' and member_id = $2",
      [opsId, s.samId],
    );
    // Víctor, the admin, moderates #ops and stops it: Sam no longer reads it, so nothing reaches him.
    expect((await stop(s.victor, taskId)).status).toBe(200);
    expect((await taskRow(s, taskId)).status).toBe("stopped");
    expect(await noticesOf(taskId)).toEqual([]);
  });

  it("the card gone → the notice links to the conversation", async () => {
    const { taskId } = await startTaskFor(s, { who: s.sam, conversationId: engId });
    const card = (await taskRow(s, taskId)).card_message_id as string;
    await s.su.query("update app.messages set deleted_at = now() where id = $1", [card]);
    expect((await stop(s.victor, taskId)).status).toBe(200);
    expect(await noticesOf(taskId)).toMatchObject([
      { kind: "task.stopped", link_kind: "conversation", link_conversation_id: engId, link_ref_id: null },
    ]);
  });
});

// ================================================================ Task 1: pool accounts

describe("pool accounts reach every pool admin once (D-06, T-0724-23-I, T-0724-23-D)", () => {
  beforeAll(async () => {
    // Two pool admins (Víctor and Alex); Sam stays a member.
    await s.su.query(
      "update app.org_members set role = 'admin' where organization_id = $1 and user_id = $2",
      [s.orgA, s.alexId],
    );
  });

  afterAll(async () => {
    await s.su.query(
      "update app.org_members set role = 'standard' where organization_id = $1 and user_id = $2",
      [s.orgA, s.alexId],
    );
  });

  const setupToken = () => ["sk", "ant", "oat01", randomUUID().replaceAll("-", "").repeat(2)].join("-");

  async function claudeToken(label: string, expiresAt?: Date): Promise<string> {
    const { core } = s.stack.built;
    const added = await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
      addClaudeToken(
        tx,
        { audit: core.audit, secrets: core.secrets, realtime: core.realtime },
        { label, token: setupToken() },
      ),
    );
    if (expiresAt) {
      await s.su.query("update app.account_pool_accounts set credential_expires_at = $2 where id = $1", [
        added.id,
        expiresAt.toISOString(),
      ]);
    }
    return added.id;
  }

  const alertsOf = async (accountId: string) =>
    (
      await s.su.query(
        "select stream_id, payload from app.stream_events where type = 'account_pool.alert' and payload->>'accountId' = $1 order by stream_id, seq",
        [accountId],
      )
    ).rows as Json[];

  const admins = () => [s.victorId, s.alexId].sort();

  it("needs_sign_in → one system.account_needs_sign_in per admin, none for Sam; repeats dedupe; the alerts stay", async () => {
    const { core } = s.stack.built;
    const accountId = await claudeToken("ops@acme");
    const fail = () =>
      core.db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
        const [account] = await tx
          .select()
          .from(accountPoolAccounts)
          .where(eq(accountPoolAccounts.id, accountId));
        if (!account) throw new Error("no account");
        return markNeedsSignIn(tx, core, { account, now: new Date(), deviceId: null, sessionId: null });
      });
    expect((await fail()).changed).toBe(true);
    expect((await fail()).changed).toBe(false);
    // A second announcement of the same state change (a retry) writes nothing new.
    await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
      announcePoolAlert(tx, core.realtime, { accountId, provider: "claude", reason: "needs_sign_in" }),
    );

    const notices = await noticesOf(accountId);
    expect(notices.map((n) => n.user_id).sort()).toEqual(admins());
    const since = (
      await s.su.query(
        "select floor(extract(epoch from updated_at) * 1000)::bigint::text as ms from app.account_pool_accounts where id = $1",
        [accountId],
      )
    ).rows[0].ms as string;
    for (const n of notices) {
      expect(n).toEqual({
        user_id: n.user_id,
        kind: "system.account_needs_sign_in",
        source: "system",
        agent_id: null,
        source_ref_type: "pool_account",
        source_ref_id: accountId,
        title: "A Claude account needs to sign in again",
        body: null,
        link_kind: "account_pool",
        link_conversation_id: null,
        link_ref_id: null,
        state: "open",
        silent: false,
        dedupe_key: `pool:${accountId}:sign_in:${since}`,
      });
      // Never the account's own label.
      expect(n.title).not.toContain("ops@acme");
    }
    const ids = await noticeIdsOf(accountId);
    expect(await createdEventsFor(s.samId, ids)).toEqual([]);
    for (const admin of admins()) expect(await createdEventsFor(admin, ids)).toHaveLength(1);
    // The existing alerts are still emitted to each admin (once per announcement).
    const alerts = await alertsOf(accountId);
    expect(alerts.map((a) => a.stream_id).sort()).toEqual(
      [...admins(), ...admins()].map((id) => `user:${id}`).sort(),
    );
    expect(alerts.every((a) => a.payload.reason === "needs_sign_in")).toBe(true);
    expect((await listOf(s.sam)).items.some((n) => n.kind === "system.account_needs_sign_in")).toBe(false);
    expect((await listOf(s.alex)).items.find((n) => ids.includes(n.id))?.link).toEqual({
      kind: "account_pool",
    });
  });

  it("a new state change after a resolution is told again", async () => {
    const { core } = s.stack.built;
    const accountId = await claudeToken("again@acme");
    const flip = (state: "ok" | "needs_sign_in") =>
      core.db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
        const [account] = await tx
          .select()
          .from(accountPoolAccounts)
          .where(eq(accountPoolAccounts.id, accountId));
        if (!account) throw new Error("no account");
        if (state === "needs_sign_in") {
          return markNeedsSignIn(tx, core, { account, now: new Date(), deviceId: null, sessionId: null });
        }
        return setCredentialHealth(tx, core, account, { state: "ok", source: "device" });
      });
    await flip("needs_sign_in");
    await flip("ok");
    await flip("needs_sign_in");
    const notices = await noticesOf(accountId);
    expect(notices.filter((n) => n.user_id === s.victorId)).toHaveLength(2);
    expect(notices.filter((n) => n.user_id === s.alexId)).toHaveLength(2);
    expect(notices.filter((n) => n.user_id === s.samId)).toHaveLength(0);
  });

  it("a Claude setup token at 30 and 7 days → one system.setup_token_expiring per admin per threshold", async () => {
    const { core } = s.stack.built;
    const now = new Date();
    const accountId = await claudeToken("expiring@acme", new Date(now.getTime() + 29 * DAY));

    expect((await runTokenExpiryPass(core, now)).warned).toBeGreaterThanOrEqual(1);
    const first = await noticesOf(accountId);
    expect(first.map((n) => n.user_id).sort()).toEqual(admins());
    for (const n of first) {
      expect(n).toMatchObject({
        kind: "system.setup_token_expiring",
        source: "system",
        agent_id: null,
        source_ref_type: "pool_account",
        title: "A Claude setup token expires in 30 days",
        body: null,
        link_kind: "account_pool",
      });
      expect(n.dedupe_key).toMatch(new RegExp(`^pool:${accountId}:expiry:30(:|$)`));
    }

    // The same day again: nothing new.
    await runTokenExpiryPass(core, now);
    expect(await noticesOf(accountId)).toHaveLength(2);

    // Six days before the end: the 7-day warning, once per admin.
    await runTokenExpiryPass(core, new Date(now.getTime() + 23 * DAY));
    const all = await noticesOf(accountId);
    expect(all).toHaveLength(4);
    const week = all.filter((n) => n.title === "A Claude setup token expires in 7 days");
    expect(week.map((n) => n.user_id).sort()).toEqual(admins());
    expect(all.some((n) => n.user_id === s.samId)).toBe(false);
    expect((await alertsOf(accountId)).filter((a) => a.payload.reason === "expires_soon")).toHaveLength(4);
  });
});

// ================================================================ Task 2: an agent opened a chat

describe("an agent opening a chat reaches its owner as a notice, not a bell row (D-30, UI-SPEC R13)", () => {
  let novaId: string;
  let novaDm: string;

  beforeAll(async () => {
    const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
    novaId = nova.agent.id as string;
    novaDm = nova.dmId as string;
    await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
  });

  /** Sam writes in `conversationId`; Nova's one delivered turn for that message. */
  const novaTurnIn = (conversationId: string, body?: string) =>
    s.turnOf(s.sam, conversationId, novaId, body ? { body } : undefined);

  const bellRowsOf = async (messageId: string) =>
    (await s.su.query("select user_id, kind from app.notifications where message_id = $1", [messageId]))
      .rows as Json[];

  const bellEventsOf = async (messageId: string) =>
    (
      await s.su.query(
        "select stream_id from app.stream_events where type = 'notification.created' and payload->'notification'->>'messageId' = $1",
        [messageId],
      )
    ).rows as Json[];

  const messagesIn = async (conversationId: string) =>
    (
      await s.su.query("select id from app.messages where conversation_id = $1 order by seq", [
        conversationId,
      ])
    ).rows.map((r) => r.id as string);

  let chatId: string;

  it("Nova's ocw_chat_open → one system.agent_chat_opened for Sam linking to the chat; no bell row, no bell event", async () => {
    const ev = await novaTurnIn(novaDm);
    const opened = await ok(
      s.cell("/chats/open", {
        eventId: ev.eventId,
        agentId: novaId,
        key: "notice",
        title: "Release notes",
        emoji: "target",
        message: "Here are the release notes so far.",
      }),
    );
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    chatId = opened.conversationId as string;
    const [first] = await messagesIn(chatId);

    expect(await bellRowsOf(first as string)).toEqual([]);
    expect(await bellEventsOf(first as string)).toEqual([]);
    expect(await noticesOf(chatId)).toEqual([
      {
        user_id: s.samId,
        kind: "system.agent_chat_opened",
        source: "system",
        agent_id: novaId,
        source_ref_type: "conversation",
        source_ref_id: chatId,
        title: "Nova opened «Release notes»",
        body: null,
        link_kind: "conversation",
        link_conversation_id: chatId,
        link_ref_id: null,
        state: "open",
        silent: false,
        dedupe_key: `chat_opened:${chatId}`,
      },
    ]);
    const ids = await noticeIdsOf(chatId);
    expect(await createdEventsFor(s.samId, ids)).toEqual([
      { noticeId: ids[0], kind: "system.agent_chat_opened", silent: false },
    ]);
    expect((await listOf(s.sam)).items.find((n) => n.id === ids[0])?.link).toEqual({
      kind: "conversation",
      conversationId: chatId,
    });

    // The same key again writes nothing (the dedupe is per chat).
    const { core } = s.stack.built;
    const again = await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
      createNoticeWriter(core).write(tx, {
        userId: s.samId,
        kind: "system.agent_chat_opened",
        agentId: novaId,
        sourceRef: { type: "conversation", id: chatId },
        title: "Nova opened «Release notes»",
        link: { kind: "conversation", conversationId: chatId },
        dedupeKey: `chat_opened:${chatId}`,
      }),
    );
    expect(again).toBeNull();
    expect(await noticesOf(chatId)).toHaveLength(1);
  });

  it("Nova's next message there stays a quiet `dm` bell row, and writes no notice", async () => {
    const next = await novaTurnIn(chatId, "Sounds good, go on");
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
    expect(await bellRowsOf(reply.messageId as string)).toEqual([{ user_id: s.samId, kind: "dm" }]);
    expect(await noticesOf(chatId)).toHaveLength(1);
  });

  it("an `agent_chat_opened` bell row written before this change still lists, with its chat's label", async () => {
    const [first] = await messagesIn(chatId);
    await s.su.query(
      `insert into app.notifications (organization_id, user_id, kind, conversation_id, message_id, actor_kind, actor_id)
       values ($1, $2, 'agent_chat_opened', $3, $4, 'agent', $5)`,
      [s.orgA, s.samId, chatId, first, novaId],
    );
    const inbox = await ok(s.sam.request("GET", "/api/v1/notifications?filter=all") as Promise<Res>);
    const old = (inbox.items as Json[]).find((n) => n.messageId === first);
    expect(old).toMatchObject({
      kind: "agent_chat_opened",
      conversation: { id: chatId, kind: "agent_chat", label: "Release notes" },
      actor: { kind: "agent", id: novaId },
    });
  });
});
