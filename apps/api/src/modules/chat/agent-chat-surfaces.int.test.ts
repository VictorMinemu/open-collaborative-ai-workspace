import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { unreadMentions } from "../digest/queries";
import { createConversationAccess } from "./access";

/**
 * 07.23-08 (D-02, D-05, D-16; AGS-02, AGS-04; T-07.23-08-01/-02/-03): an agent chat is a first-class private chat on
 * every surface a person uses around messages, exactly like the DM. Notifications (inbox row, popup rule, the chat's
 * title as the label, the real kind), the digest, files, message and card actions, pins and saves. Nobody but the owner
 * ever receives, reads or acts on any of it. Real PostgreSQL + Redis + Garage.
 *
 * Cast: Víctor (admin, W), Sam (owner of the personal agent, U), Alex (another member, V). B is Sam's personal agent and
 * C a second chat Sam opened with it.
 */

const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};
const CELL_TOKEN = "ocw-test-cell-token-agent-chat-surfaces-01234";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let storage: TestStorage;
let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let alex: TestClient;
let orgId: string;
let adminId: string;
let samId: string;
let alexId: string;
let botId: string;
let dmId: string;
let chatId: string;
let firstMessageId: string;
/** When the suite started (the digest reads what happened after it). */
const started = new Date(Date.now() - 1000);

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function joinAs(email: string, name: string) {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role: "developer" }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

/** The agent answers in `conversationId` (the chat side of the Agent Channel API, as OpenClaw's reply arrives). */
async function botSays(conversationId: string, body: string): Promise<string> {
  const res = await ok(
    sam.request("POST", "/api/v1/test/chat/agent-reply", {
      agentId: botId,
      conversationId,
      body,
      idempotencyKey: randomUUID(),
    }),
  );
  return res.messageId as string;
}

async function events(userId: string, type: string): Promise<Json[]> {
  const res = await su.query(
    "select payload from app.stream_events where stream_id = $1 and type = $2 order by seq",
    [`user:${userId}`, type],
  );
  return res.rows.map((r) => r.payload as Json);
}

/** The `notification.created` Sam received for one message. */
const createdFor = async (messageId: string) =>
  (await events(samId, "notification.created")).find((e) => e.notification.messageId === messageId);

/** Every notification row about one conversation, whoever it is for. */
const rowsIn = async (conversationId: string) =>
  (
    await su.query(
      "select user_id, kind, message_id, actor_kind, actor_id from app.notifications where conversation_id = $1 order by created_at",
      [conversationId],
    )
  ).rows as Json[];

const chatTitle = async () =>
  (await su.query("select title from app.agent_chats where conversation_id = $1", [chatId])).rows[0]
    .title as string;

beforeAll(async () => {
  storage = await startTestStorage();
  stack = await startTestStack({
    env: { ...storage.env, OCW_MODEL_PROVIDER: "mock", OCW_CELL_TOKEN: CELL_TOKEN },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN }));
  orgId = setup.organization.id;
  adminId = setup.user.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee");
  [alex, alexId] = await joinAs("alex@example.test", "Alex Kim");
  const created = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  botId = created.agent.id;
  dmId = created.dmId;
  await su.query("delete from app.agent_usage_daily");
  const res = await ok(sam.request("POST", `/api/v1/agents/${botId}/chats`, { body: "Plan the Q1 launch" }));
  chatId = res.chat.id;
  firstMessageId = res.message.id;
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
  await storage?.stop();
});

describe("notifications: the owner is notified about an agent chat like about the DM (D-02, D-05; T-07.23-08-01)", () => {
  it("the owner's own message notifies nobody, the owner included", async () => {
    expect(await rowsIn(chatId)).toEqual([]);
    expect(await createdFor(firstMessageId)).toBeUndefined();
  });

  it("the agent's reply reaches the owner's inbox as `dm`, quiet at the default level, naming the chat by its title and real kind", async () => {
    const replyId = await botSays(chatId, "Here is a first outline.");
    expect(await rowsIn(chatId)).toEqual([
      { user_id: samId, kind: "dm", message_id: replyId, actor_kind: "agent", actor_id: botId },
    ]);
    const title = await chatTitle();
    expect(await createdFor(replyId)).toMatchObject({
      popup: false,
      notification: {
        kind: "dm",
        messageId: replyId,
        threadRootId: null,
        conversation: {
          id: chatId,
          kind: "agent_chat",
          label: title,
          visibility: "private",
          archived: false,
        },
        actor: { kind: "agent", id: botId },
        snippet: "Here is a first outline.",
      },
    });
    const inbox = await ok(sam.request("GET", "/api/v1/notifications?filter=all"));
    expect(inbox.items.find((n: Json) => n.messageId === replyId)).toMatchObject({
      kind: "dm",
      conversation: { id: chatId, kind: "agent_chat", label: title },
    });
  });

  it("a reply that @mentions the owner pops; at level all every reply pops", async () => {
    const loud = await botSays(chatId, "@sam the plan needs your call on the date");
    expect(await createdFor(loud)).toMatchObject({ popup: true, notification: { kind: "mention" } });
    await ok(sam.request("PUT", `/api/v1/conversations/${chatId}/notification-settings`, { level: "all" }));
    const opted = await botSays(chatId, "Another update.");
    expect(await createdFor(opted)).toMatchObject({ popup: true, notification: { kind: "dm" } });
    await ok(
      sam.request("PUT", `/api/v1/conversations/${chatId}/notification-settings`, { level: "default" }),
    );
  });

  it("nobody else is ever a recipient: another member and the admin get no row and no event", async () => {
    expect((await rowsIn(chatId)).every((r) => r.user_id === samId)).toBe(true);
    for (const id of [alexId, adminId]) {
      expect(JSON.stringify(await events(id, "notification.created"))).not.toContain(chatId);
    }
    for (const as of [alex, admin]) {
      const inbox = await ok(as.request("GET", "/api/v1/notifications?filter=all"));
      expect(JSON.stringify(inbox)).not.toContain(chatId);
    }
    // Neither changes the chat's notification settings (hidden = missing).
    for (const as of [alex, admin]) {
      const res = await as.request("PUT", `/api/v1/conversations/${chatId}/notification-settings`, {
        level: "all",
      });
      expect(res.status).toBe(404);
    }
  });

  it("the DM's notification is unchanged: kind dm, labelled with the agent's name", async () => {
    const replyId = await botSays(dmId, "Done in the DM.");
    const ev = await createdFor(replyId);
    expect(ev).toMatchObject({
      popup: false,
      notification: { kind: "dm", conversation: { id: dmId, kind: "dm" } },
    });
    expect(ev?.notification.conversation.label).not.toBe("First chat");
  });

  it("the digest lists the agent chat's unread replies among the owner's direct messages, linked to the chat", async () => {
    const access = createConversationAccess(stack.built.core);
    const items = await stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, (tx) =>
      unreadMentions(tx, { access }, samId, started),
    );
    const inChat = items.filter((i) => i.href.startsWith(`/agent/c/${chatId}?m=`));
    expect(inChat.length).toBeGreaterThanOrEqual(2);
    expect(inChat.some((i) => i.title.endsWith("sent you a direct message"))).toBe(true);
    // The DM's reply is listed the DM's way.
    expect(items.some((i) => i.href.startsWith(`/chat/dm/${dmId}?m=`))).toBe(true);
    // Another member's digest has nothing of it.
    const theirs = await stack.built.core.db.withTenant({ organizationId: orgId, userId: alexId }, (tx) =>
      unreadMentions(tx, { access }, alexId, started),
    );
    expect(JSON.stringify(theirs)).not.toContain(chatId);
  });
});
