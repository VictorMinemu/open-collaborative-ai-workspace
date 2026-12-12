import { randomUUID } from "node:crypto";
import type { Tx } from "@ocw/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthContext } from "../../core";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { createAgentChat } from "./agent-chats";

/**
 * 07.23-05 Task 3 (D-02, AGS-02, Pitfall 11; T-07.23-05-01/-02/-05): an agent chat is its owner's alone on every chat
 * route. Only the owner creates one, with their own personal agent; another member, an admin of the same organization
 * and another organization get the same bare 404 on every route that can touch it and are refused its `conv:` topic;
 * its membership stays exactly the owner and the agent; and the Chat section's lists (DMs, threads, saves, inbox) never
 * show it. Real PostgreSQL + Redis.
 *
 * Cast: Víctor (admin), Sam (owner of the personal agent), Alex (another member, with a personal agent of her own),
 * Eve (admin of another organization).
 */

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
let alex: TestClient;
let eve: TestClient;
let orgId: string;
let orgB: string;
let adminId: string;
let samId: string;
let alexId: string;
let eveId: string;
let botId: string;
let dmId: string;
let alexBotId: string;
let teamBotId: string;

let chatId: string;
let messageId: string;
/** A unique word in the chat's first message: no outsider response may ever carry it. */
const WORD = `zq${randomUUID()
  .slice(0, 8)
  .replace(/[0-9-]/g, "x")}`;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const codeOf = (r: { body: Record<string, unknown> | null }) =>
  (r.body as { error?: { code?: string } } | null)?.error?.code;

async function joinAs(email: string, name: string) {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role: "developer" }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

const agentChatCount = async () =>
  Number(
    (await su.query("select count(*)::int as n from app.conversations where kind = 'agent_chat'")).rows[0].n,
  );

/** Every chat route that can touch one conversation, as an outsider would try it. */
function routesFor(c: string, m: string): Array<{ name: string; method: string; path: string; body?: Json }> {
  return [
    { name: "GET messages (latest)", method: "GET", path: `/api/v1/conversations/${c}/messages` },
    { name: "GET messages (around)", method: "GET", path: `/api/v1/conversations/${c}/messages?around=${m}` },
    { name: "GET messages (after)", method: "GET", path: `/api/v1/conversations/${c}/messages?after=0` },
    { name: "GET thread", method: "GET", path: `/api/v1/messages/${m}/thread` },
    {
      name: "POST message",
      method: "POST",
      path: `/api/v1/conversations/${c}/messages`,
      body: { body: "hi" },
    },
    { name: "PATCH message", method: "PATCH", path: `/api/v1/messages/${m}`, body: { body: "edited" } },
    { name: "DELETE message", method: "DELETE", path: `/api/v1/messages/${m}` },
    {
      name: "PUT reaction",
      method: "PUT",
      path: `/api/v1/messages/${m}/reactions/${encodeURIComponent("👀")}`,
    },
    { name: "GET pins", method: "GET", path: `/api/v1/conversations/${c}/pins` },
    { name: "PUT pin", method: "PUT", path: `/api/v1/conversations/${c}/pins/${m}` },
    { name: "PUT save", method: "PUT", path: `/api/v1/messages/${m}/save` },
    { name: "POST read marker", method: "POST", path: `/api/v1/conversations/${c}/read`, body: { seq: 1 } },
    {
      name: "POST mark unread",
      method: "POST",
      path: `/api/v1/conversations/${c}/unread`,
      body: { messageId: m },
    },
    { name: "GET channel", method: "GET", path: `/api/v1/channels/${c}` },
    { name: "GET members", method: "GET", path: `/api/v1/channels/${c}/members` },
    {
      name: "POST member",
      method: "POST",
      path: `/api/v1/channels/${c}/members`,
      body: { kind: "user", id: alexId },
    },
    { name: "POST join", method: "POST", path: `/api/v1/channels/${c}/join` },
    {
      name: "GET notification settings",
      method: "GET",
      path: `/api/v1/conversations/${c}/notification-settings`,
    },
  ];
}

/** A bare 404 on every route, with nothing of the chat in the body. */
async function expectHidden(client: TestClient, who: string) {
  for (const r of routesFor(chatId, messageId)) {
    const res = await client.request(r.method, r.path, r.body);
    expect(res.status, `${who}: ${r.name}`).toBe(404);
    const text = JSON.stringify(res.body);
    expect(text, `${who}: ${r.name}`).not.toContain(WORD);
    expect(text, `${who}: ${r.name}`).not.toContain('"details"');
    expect(text, `${who}: ${r.name}`).not.toMatch(/Sam Lee/);
  }
}

const authorize = (userId: string, organizationId: string) =>
  stack.built.core.realtime.authorizeTopic({ userId, organizationId } as AuthContext, `conv:${chatId}`);

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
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
  alexBotId = (await ok(alex.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  teamBotId = (
    await ok(
      admin.request("POST", "/api/v1/agents", {
        name: "Helper",
        username: "helper",
        instructions: "You are Helper.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id;

  // Eve: an admin of another organization with a real session there (joined org A, moved by the superuser, signed in
  // again so her active organization is org B), as in dm-privacy.int.test.ts.
  [, eveId] = await joinAs("eve@example.test", "Eve Other");
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  await su.query("update auth.member set organization_id = $1, role = 'admin' where user_id = $2", [
    orgB,
    eveId,
  ]);
  await su.query("update app.org_members set organization_id = $1, role = 'admin' where user_id = $2", [
    orgB,
    eveId,
  ]);
  await su.query("delete from auth.session where user_id = $1", [eveId]);
  eve = new TestClient(stack.baseUrl);
  await ok(
    eve.request("POST", "/api/auth/sign-in/email", {
      email: "eve@example.test",
      password: "another-long-password",
    }),
  );
  expect((await ok(eve.request("GET", "/api/v1/me"))).organization.id).toBe(orgB);

  const res = await ok(sam.request("POST", `/api/v1/agents/${botId}/chats`, { body: `the ${WORD} plan` }));
  chatId = res.chat.id;
  messageId = res.message.id;
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("only the owner creates a chat, with their own personal agent (T-07.23-05-02)", () => {
  it("a team bot is 400 agent_not_personal, someone else's personal agent and a missing one 404, a switched-off one 409 agent_off; nothing is written", async () => {
    const before = await agentChatCount();
    const members = Number(
      (await su.query("select count(*)::int as n from app.conversation_members")).rows[0].n,
    );
    const team = await sam.request("POST", `/api/v1/agents/${teamBotId}/chats`, { body: "hello" });
    expect(team.status).toBe(400);
    expect(codeOf(team)).toBe("agent_not_personal");

    for (const id of [alexBotId, randomUUID()]) {
      const other = await sam.request("POST", `/api/v1/agents/${id}/chats`, { body: "hello" });
      expect(other.status).toBe(404);
      expect(codeOf(other)).toBe("agent_not_found");
    }
    // The admin cannot start a chat with Sam's agent either.
    expect((await admin.request("POST", `/api/v1/agents/${botId}/chats`, { body: "hello" })).status).toBe(
      404,
    );
    // Another organization's admin finds no such agent.
    expect((await eve.request("POST", `/api/v1/agents/${botId}/chats`, { body: "hello" })).status).toBe(404);

    const second = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
    await su.query("update app.agents set status = 'disabled' where id = $1", [second.agent.id]);
    const off = await sam.request("POST", `/api/v1/agents/${second.agent.id}/chats`, { body: "hello" });
    expect(off.status).toBe(409);
    expect(codeOf(off)).toBe("agent_off");

    const empty = await sam.request("POST", `/api/v1/agents/${botId}/chats`, { body: "   " });
    expect(empty.status).toBe(400);
    const threaded = await sam.request("POST", `/api/v1/agents/${botId}/chats`, {
      body: "in a thread",
      threadRootId: messageId,
    });
    expect(threaded.status).toBe(400);

    expect(await agentChatCount()).toBe(before);
    // The second agent's DM added its two members; no refused create added any.
    expect(
      Number((await su.query("select count(*)::int as n from app.conversation_members")).rows[0].n),
    ).toBe(members + 2);
  });
});

describe("nobody but the owner reads or joins an agent chat (T-07.23-05-01)", () => {
  it("another member and an admin of the organization get a bare 404 on every chat route", async () => {
    await expectHidden(alex, "another member");
    await expectHidden(admin, "admin");
  });

  it("another organization's admin gets the same bare 404s", async () => {
    await expectHidden(eve, "other organization");
  });

  it("the conv: topic is refused to everyone but the owner", async () => {
    expect(await authorize(samId, orgId)).toBe(true);
    expect(await authorize(alexId, orgId)).toBe(false);
    expect(await authorize(adminId, orgId)).toBe(false);
    expect(await authorize(eveId, orgB)).toBe(false);
  });

  it("the attempts changed nothing: no message, member, reaction, pin or save came from them", async () => {
    const msgs = (
      await su.query("select author_id, body from app.messages where conversation_id = $1", [chatId])
    ).rows;
    expect(msgs.every((m) => m.author_id === samId || m.author_id === botId)).toBe(true);
    expect(msgs.some((m) => m.body === "hi" || m.body === "edited")).toBe(false);
    const members = (
      await su.query(
        "select member_kind, member_id from app.conversation_members where conversation_id = $1 order by member_kind desc",
        [chatId],
      )
    ).rows;
    expect(members).toEqual([
      { member_kind: "user", member_id: samId },
      { member_kind: "agent", member_id: botId },
    ]);
    for (const table of ["message_reactions", "message_pins", "message_saves"]) {
      const n = (
        await su.query(`select count(*)::int as n from app.${table} where message_id = $1`, [messageId])
      ).rows[0].n;
      expect(n, table).toBe(0);
    }
  });

  it("its membership is fixed: the owner cannot add anyone, and the database refuses a third member", async () => {
    const add = await sam.request("POST", `/api/v1/channels/${chatId}/members`, { kind: "user", id: alexId });
    expect(add.status).toBe(404);
    await expect(
      su.query(
        "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role) values ($1, $2, 'user', $3, 'member')",
        [chatId, orgId, alexId],
      ),
    ).rejects.toThrow(/agent_chat_members_fixed/);
  });
});

describe("the owner keeps their chat; the Chat section's lists never show it (Pitfall 11, T-07.23-05-05)", () => {
  it("the owner reads the messages, moves the read cursor and marks the chat unread", async () => {
    const page = await ok(sam.request("GET", `/api/v1/conversations/${chatId}/messages`));
    expect(page.messages.map((m: Json) => m.id)).toContain(messageId);
    const seq = Number(
      (await su.query("select seq from app.messages where id = $1", [messageId])).rows[0].seq,
    );
    await ok(sam.request("POST", `/api/v1/conversations/${chatId}/read`, { seq }));
    await ok(sam.request("POST", `/api/v1/conversations/${chatId}/unread`, { messageId }));
    const cursor = (
      await su.query(
        "select last_read_seq from app.conversation_members where conversation_id = $1 and member_kind = 'user'",
        [chatId],
      )
    ).rows[0].last_read_seq;
    expect(Number(cursor)).toBe(seq - 1);
  });

  it("GET /dms, the threads view, saves and the inbox of the owner list no agent chat; the DM stays in /dms", async () => {
    const dms = (await ok(sam.request("GET", "/api/v1/dms"))).dms as Json[];
    expect(dms.map((d) => d.id)).toContain(dmId);
    expect(dms.some((d) => d.id === chatId)).toBe(false);
    for (const path of ["/api/v1/threads", "/api/v1/saved", "/api/v1/notifications?filter=all"]) {
      const body = await ok(sam.request("GET", path));
      expect(JSON.stringify(body), path).not.toContain(chatId);
    }
  });
});

describe("an import's agent chat is tainted by construction (07.26-11, D-52)", () => {
  const asSam = <T>(fn: (tx: Tx) => Promise<T>) =>
    stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, fn);
  const deps = () => ({ audit: stack.built.core.audit, realtime: stack.built.core.realtime });

  it("createAgentChat with origin import and emoji inbox is created tainted, whatever the caller passes", async () => {
    const importId = randomUUID();
    const open = (tainted?: boolean) =>
      asSam((tx) =>
        createAgentChat(tx, deps(), {
          agentId: botId,
          ownerUserId: samId,
          title: "Import from ChatGPT",
          titleSource: "agent",
          emoji: "inbox",
          originKind: "import",
          originRef: importId,
          openKey: `import:${importId}`,
          ...(tainted === undefined ? {} : { tainted }),
        }),
      );
    const first = await open();
    expect(first.created).toBe(true);
    const row = (
      await su.query(
        "select tainted, origin_kind, origin_ref, emoji, title from app.agent_chats where conversation_id = $1",
        [first.conversationId],
      )
    ).rows[0];
    expect(row).toEqual({
      tainted: true,
      origin_kind: "import",
      origin_ref: importId,
      emoji: "inbox",
      title: "Import from ChatGPT",
    });
    // The same open key returns the same chat; an explicit `tainted: false` changes nothing.
    const again = await open(false);
    expect(again).toEqual({ conversationId: first.conversationId, created: false });

    const other = randomUUID();
    const explicit = await asSam((tx) =>
      createAgentChat(tx, deps(), {
        agentId: botId,
        ownerUserId: samId,
        title: "Import from Claude",
        titleSource: "agent",
        emoji: "inbox",
        originKind: "import",
        originRef: other,
        tainted: false,
      }),
    );
    expect(
      (
        await su.query("select tainted from app.agent_chats where conversation_id = $1", [
          explicit.conversationId,
        ])
      ).rows[0].tainted,
    ).toBe(true);
  });

  it("origin import without its ref is a programming error, and nothing is written", async () => {
    const before = await agentChatCount();
    await expect(
      asSam((tx) =>
        createAgentChat(tx, deps(), {
          agentId: botId,
          ownerUserId: samId,
          title: "Import",
          titleSource: "agent",
          emoji: "inbox",
          originKind: "import",
        }),
      ),
    ).rejects.toThrow(/an import chat needs its import as originRef/);
    expect(await agentChatCount()).toBe(before);
  });
});
