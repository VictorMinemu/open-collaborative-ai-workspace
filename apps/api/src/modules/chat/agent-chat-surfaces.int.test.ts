import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
  WEB_ORIGIN,
} from "../../testing";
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

/** Sam posts in `conversationId` (the daily usage is cleared first: the suite delivers many turns). */
async function samSays(conversationId: string, body: Json): Promise<Json> {
  await su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(stack, su, conversationId);
  return ok(sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, body));
}

/** A 1×1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** presign + PUT + complete as `client` in `conversationId`; returns the attachment id. */
async function upload(client: TestClient, conversationId: string): Promise<string> {
  const p = await ok(
    client.request("POST", `/api/v1/conversations/${conversationId}/attachments`, {
      filename: "plan.png",
      contentType: "image/png",
      size: PNG.length,
    }),
  );
  const put = await fetch(p.upload.url, { method: "PUT", headers: p.upload.headers, body: PNG });
  expect(put.status).toBe(200);
  await ok(client.request("POST", `/api/v1/attachments/${p.attachment.id}/complete`));
  return p.attachment.id as string;
}

/** A request that does not follow redirects (attachment routes answer 302). */
const raw = (client: TestClient, path: string) =>
  fetch(`${stack.baseUrl}${path}`, {
    redirect: "manual",
    headers: { origin: WEB_ORIGIN, cookie: client.cookieHeader },
  });

/** The one `agent.mention.v1` delivered to the agent for `messageId`. */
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

describe("files: the owner attaches and downloads them; the agent's turn lists them (D-02; T-07.23-08-02)", () => {
  let fileId: string;

  it("the owner uploads a file into the chat, posts it, and downloads it", async () => {
    fileId = await upload(sam, chatId);
    const msg = await samSays(chatId, { body: "the plan as a picture", attachmentIds: [fileId] });
    expect(msg.attachments.map((a: Json) => a.id)).toEqual([fileId]);
    const page = await ok(sam.request("GET", `/api/v1/conversations/${chatId}/messages`));
    expect(page.messages.find((m: Json) => m.id === msg.id).attachments[0]).toMatchObject({
      id: fileId,
      conversationId: chatId,
      status: "ready",
    });
    expect((await raw(sam, `/api/v1/attachments/${fileId}/download`)).status).toBe(302);
    expect((await raw(sam, `/api/v1/attachments/${fileId}/preview`)).status).toBe(302);

    // The agent's turn for that message lists the file (the chat's own files, the DM's rule).
    const mention = await deliveredFor(msg.id);
    expect(mention.conversation).toMatchObject({ id: chatId, kind: "agent_chat" });
    expect((mention.turn.attachments as Json[]).map((a) => a.id)).toContain(fileId);
  });

  it("another member and the admin get 404 on the file and cannot upload into the chat", async () => {
    for (const as of [alex, admin]) {
      for (const part of ["download", "preview", "large"]) {
        expect((await raw(as, `/api/v1/attachments/${fileId}/${part}`)).status).toBe(404);
      }
      const presign = await as.request("POST", `/api/v1/conversations/${chatId}/attachments`, {
        filename: "x.png",
        contentType: "image/png",
        size: PNG.length,
      });
      expect(presign.status).toBe(404);
    }
  });
});

describe("files on a new chat: staged in the agent's DM, copied in by the chat's first message (quick 261228-grd)", () => {
  const chatCount = async () =>
    Number(
      (await su.query("select count(*)::int as n from app.agent_chats where agent_id = $1", [botId])).rows[0]
        .n,
    );
  const create = (attachmentIds: string[], body = "what is in these?") =>
    sam.request("POST", `/api/v1/agents/${botId}/chats`, { body, attachmentIds });

  it("the owner's unsent DM uploads become the new chat's own files; the staged originals are gone", async () => {
    const staged = [await upload(sam, dmId), await upload(sam, dmId)];
    await su.query("delete from app.agent_usage_daily");
    const res = await ok(create(staged));
    const newChat = res.chat.id as string;
    const files = res.message.attachments as Json[];
    expect(files).toHaveLength(2);
    for (const f of files) {
      expect(f).toMatchObject({
        conversationId: newChat,
        filename: "plan.png",
        status: "ready",
        isImage: true,
      });
      expect(staged).not.toContain(f.id);
      expect((await raw(sam, `/api/v1/attachments/${f.id}/download`)).status).toBe(302);
      expect((await raw(sam, `/api/v1/attachments/${f.id}/preview`)).status).toBe(302);
    }
    // The staged uploads are spent: unreadable, and never a second chat's files.
    for (const id of staged) expect((await raw(sam, `/api/v1/attachments/${id}/download`)).status).toBe(404);
    const again = await create([staged[0] as string]);
    expect(again.status).toBe(409);
    // The agent's turn lists the chat's copies.
    const mention = await deliveredFor(res.message.id);
    expect(mention.conversation).toMatchObject({ id: newChat, kind: "agent_chat" });
    expect((mention.turn.attachments as Json[]).map((a) => a.id)).toEqual(
      expect.arrayContaining(files.map((f) => f.id)),
    );
    // Nobody else reads the copies.
    for (const as of [alex, admin])
      for (const f of files) expect((await raw(as, `/api/v1/attachments/${f.id}/download`)).status).toBe(404);
  });

  it("the same first message sent again, its answer lost while the API restarted, is the same chat and one turn", async () => {
    const file = await upload(sam, dmId);
    const send = () =>
      sam.request("POST", `/api/v1/agents/${botId}/chats`, {
        body: "sent twice",
        attachmentIds: [file],
        clientMessageId: "0199a6f0-0000-7000-8000-00000000c1d1",
      });
    const before = await chatCount();
    const first = await ok(send());
    const second = await ok(send());
    expect(second.chat.id).toBe(first.chat.id);
    expect(second.message.id).toBe(first.message.id);
    expect(second.message.attachments).toHaveLength(1);
    expect(await chatCount()).toBe(before + 1);
    // `deliveredFor` finds exactly the one turn of that message.
    expect((await deliveredFor(first.message.id)).conversation.id).toBe(first.chat.id);
  });

  it("only the owner's own unsent uploads in this agent's DM: anything else is 409 and no chat is created", async () => {
    const before = await chatCount();
    // A file in another chat of the agent, a file already sent in the DM, another member's upload in their own DM.
    const elsewhere = await upload(sam, chatId);
    const sentInDm = await upload(sam, dmId);
    await samSays(dmId, { body: "sent with a file", attachmentIds: [sentInDm] });
    const alexBot = await ok(alex.request("POST", "/api/v1/agents/personal", {}));
    const alexFile = await upload(alex, alexBot.dmId);
    for (const id of [elsewhere, sentInDm, alexFile, randomUUID()]) {
      const res = await create([id]);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "attachment_not_linkable" } });
    }
    // One good file with one bad one: nothing is copied, nothing is spent.
    const good = await upload(sam, dmId);
    expect((await create([good, elsewhere])).status).toBe(409);
    expect(await chatCount()).toBe(before);
    expect((await raw(sam, `/api/v1/attachments/${good}/download`)).status).toBe(302);
  });
});

describe("message actions, pins and saves work in an agent chat as in the DM (D-02; T-07.23-08-03)", () => {
  let mine: string;
  let theirs: string;

  beforeAll(async () => {
    mine = (await samSays(chatId, { body: "draft one" })).id as string;
    theirs = await botSays(chatId, "Here is draft two.");
  });

  it("the owner edits their own message and reacts to the agent's", async () => {
    const edited = await ok(sam.request("PATCH", `/api/v1/messages/${mine}`, { body: "draft one, revised" }));
    expect(edited).toMatchObject({ id: mine, body: "draft one, revised" });
    await ok(sam.request("PUT", `/api/v1/messages/${theirs}/reactions/${encodeURIComponent("👀")}`));
    const page = await ok(sam.request("GET", `/api/v1/conversations/${chatId}/messages`));
    expect(page.messages.find((m: Json) => m.id === theirs).reactions).toEqual([
      expect.objectContaining({ emoji: "👀", count: 1, mine: true }),
    ]);
    await ok(sam.request("DELETE", `/api/v1/messages/${theirs}/reactions/${encodeURIComponent("👀")}`));
  });

  it("the owner pins a message, lists the chat's pins and unpins it", async () => {
    await ok(sam.request("PUT", `/api/v1/conversations/${chatId}/pins/${theirs}`));
    const pins = await ok(sam.request("GET", `/api/v1/conversations/${chatId}/pins`));
    expect(pins.pins.map((p: Json) => p.message.id)).toEqual([theirs]);
    await ok(sam.request("DELETE", `/api/v1/conversations/${chatId}/pins/${theirs}`));
    expect((await ok(sam.request("GET", `/api/v1/conversations/${chatId}/pins`))).pins).toEqual([]);
  });

  it("the owner saves a message and finds it in saved items, named by the chat's title; the Chat section's other lists stay without it", async () => {
    await ok(sam.request("PUT", `/api/v1/messages/${theirs}/save`));
    const saved = await ok(sam.request("GET", "/api/v1/saved"));
    expect(saved.items.find((i: Json) => i.message.id === theirs)).toMatchObject({
      message: { id: theirs, saved: true },
      conversation: { id: chatId, kind: "agent_chat", label: await chatTitle() },
    });
    const dms = (await ok(sam.request("GET", "/api/v1/dms"))).dms as Json[];
    expect(dms.some((d) => d.id === chatId)).toBe(false);
    expect(JSON.stringify(await ok(sam.request("GET", "/api/v1/threads")))).not.toContain(chatId);
    await ok(sam.request("DELETE", `/api/v1/messages/${theirs}/save`));
    expect(JSON.stringify(await ok(sam.request("GET", "/api/v1/saved")))).not.toContain(theirs);
  });

  it("the owner deletes their own message but never the agent's (the DM rule: no moderation in a direct chat)", async () => {
    const refused = await sam.request("DELETE", `/api/v1/messages/${theirs}`);
    expect(refused.status).toBe(403);
    expect(
      (await su.query("select deleted_at from app.messages where id = $1", [theirs])).rows[0].deleted_at,
    ).toBeNull();
    await ok(sam.request("DELETE", `/api/v1/messages/${mine}`));
    expect(
      (await su.query("select deleted_at from app.messages where id = $1", [mine])).rows[0].deleted_at,
    ).not.toBeNull();
  });

  it("another member and the admin get 404 on every one of these actions and change nothing", async () => {
    const eyes = encodeURIComponent("👀");
    for (const as of [alex, admin]) {
      for (const [method, path, body] of [
        ["PATCH", `/api/v1/messages/${theirs}`, { body: "x" }],
        ["DELETE", `/api/v1/messages/${theirs}`, undefined],
        ["PUT", `/api/v1/messages/${theirs}/reactions/${eyes}`, undefined],
        ["GET", `/api/v1/conversations/${chatId}/pins`, undefined],
        ["PUT", `/api/v1/conversations/${chatId}/pins/${theirs}`, undefined],
        ["PUT", `/api/v1/messages/${theirs}/save`, undefined],
      ] as const) {
        const res = await as.request(method, path, body);
        expect(res.status, `${method} ${path}`).toBe(404);
      }
      expect(JSON.stringify(await ok(as.request("GET", "/api/v1/saved")))).not.toContain(chatId);
    }
    for (const table of ["message_reactions", "message_pins", "message_saves"]) {
      const n = (
        await su.query(`select count(*)::int as n from app.${table} where message_id = $1`, [theirs])
      ).rows[0].n;
      expect(n, table).toBe(0);
    }
  });
});

describe("Agent Cards in an agent chat are followed and decided by the owner as in the DM (D-02)", () => {
  let cardId: string;

  beforeAll(async () => {
    const posted = await stack.built.core.chatAgent.postAgentMessage(
      { organizationId: orgId, userId: null },
      {
        agentId: botId,
        conversationId: chatId,
        threadRootId: null,
        body: "Publish the Q1 plan",
        idempotencyKey: `card:${randomUUID()}`,
        card: {
          kind: "deployment",
          title: "Publish the Q1 plan",
          summary: "Publish the Q1 plan",
          status: "pending",
          fields: [],
          actions: [
            { kind: "follow", label: "Follow" },
            { kind: "approve", label: "Approve" },
          ],
        },
      },
    );
    cardId = posted.messageId;
  });

  it("another member and the admin get 404 on the card, its follow and its decision", async () => {
    for (const as of [alex, admin]) {
      expect((await as.request("GET", `/api/v1/cards/${cardId}`)).status).toBe(404);
      expect((await as.request("POST", `/api/v1/cards/${cardId}/follow`)).status).toBe(404);
      const decision = await as.request("POST", `/api/v1/cards/${cardId}/decision`, { outcome: "approved" });
      expect(decision.status).toBe(404);
    }
    const card = (await su.query("select decision from app.message_cards where message_id = $1", [cardId]))
      .rows[0];
    expect(card.decision).toBeNull();
  });

  it("the owner reads the card, follows it and decides it once", async () => {
    expect(await ok(sam.request("GET", `/api/v1/cards/${cardId}`))).toMatchObject({
      title: "Publish the Q1 plan",
      viewerCan: expect.arrayContaining(["decide"]),
    });
    expect((await sam.request("POST", `/api/v1/cards/${cardId}/follow`)).status).toBe(204);
    const decided = await ok(
      sam.request("POST", `/api/v1/cards/${cardId}/decision`, { outcome: "approved" }),
    );
    expect(decided).toMatchObject({ decision: { outcome: "approved" } });
    const again = await sam.request("POST", `/api/v1/cards/${cardId}/decision`, { outcome: "denied" });
    expect(again.status).toBe(409);
    const row = (
      await su.query("select decision, decided_by from app.message_cards where message_id = $1", [cardId])
    ).rows[0];
    expect(row).toEqual({ decision: "approved", decided_by: samId });
  });
});
