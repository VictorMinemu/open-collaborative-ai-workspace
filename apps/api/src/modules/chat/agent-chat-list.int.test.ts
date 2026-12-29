import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeCellPlugin } from "../../../../../e2e/support/fake-cell-plugin";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "../../testing";

/**
 * 07.23-10 (D-02, D-04, D-05, R3, R6, R9, R16; AGS-03, AGS-04): the API behind a person's chat list with one of their
 * personal agents. The list (the DM as the first chat, pinned first, newest activity next, keyset pages of 50, archived
 * apart), one chat, rename / emoji / pin / archive, mark every chat read, and the running state from the cell's done
 * reports. Every route is the owner's alone. Real PostgreSQL + Redis.
 *
 * Cast: Víctor (admin), Sam (owner of the personal agents B, C and D), Alex (another member, with a personal agent of
 * her own), Eve (admin of another organization).
 */

const CELL_TOKEN = "ocw-test-cell-token-agent-chat-list-0123456789";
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
let plugin: FakeCellPlugin;
let admin: TestClient;
let sam: TestClient;
let alex: TestClient;
let eve: TestClient;
let orgId: string;
let samId: string;
let botB: string;
let dmB: string;
let botC: string;
let botD: string;
let alexBotId: string;
let teamBotId: string;

/** Sam's three agent chats with B (oldest first) and his chat with C. */
let c1: string;
let c2: string;
let c3: string;
let chatC: string;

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

/** Sam posts `body` in `conversationId` (the daily usage is cleared first: the suite delivers many turns). */
async function post(conversationId: string, body: string): Promise<string> {
  await su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(stack, su, conversationId);
  const msg = await ok(sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body }));
  return msg.id as string;
}

/** Sam starts a chat with `agentId` by its first message. */
async function newChat(agentId: string, body: string): Promise<string> {
  await su.query("delete from app.agent_usage_daily");
  return (await ok(sam.request("POST", `/api/v1/agents/${agentId}/chats`, { body }))).chat.id as string;
}

/** The one `agent.mention.v1` delivered for `messageId`. */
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

/** The bot answers the mention of `messageId` through the Agent Channel API, as OpenClaw does. */
async function botReplies(messageId: string, text: string): Promise<string> {
  const mention = await deliveredFor(messageId);
  const res = await plugin.request<Json>("POST", "/messages", {
    agentId: mention.agent.id,
    conversationId: mention.conversation.id,
    threadRootMessageId: mention.thread.rootMessageId,
    text,
    eventId: mention.eventId,
    inReplyToMessageId: mention.message.id,
    idempotencyKey: `bot-${randomUUID()}`,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body as Json).messageId as string;
}

/** The first top-level message of `conversationId`. */
const firstMessageOf = async (conversationId: string) =>
  (
    await su.query(
      "select id from app.messages where conversation_id = $1 and thread_id is null order by seq limit 1",
      [conversationId],
    )
  ).rows[0].id as string;

/** Sam reads `conversationId` up to its newest message (the single-chat read route). */
async function readUp(conversationId: string) {
  const seq = Number(
    (
      await su.query(
        "select coalesce(max(seq), 0) as s from app.messages where conversation_id = $1 and thread_id is null",
        [conversationId],
      )
    ).rows[0].s,
  );
  await ok(sam.request("POST", `/api/v1/conversations/${conversationId}/read`, { seq }));
}

const list = (client: TestClient, agentId: string, query = "") =>
  client.request("GET", `/api/v1/agents/${agentId}/chats${query}`);

/** Every row Sam sees for `agentId` (pinned and the first page). */
async function rowsOf(agentId: string, query = ""): Promise<Json[]> {
  const res = await ok(list(sam, agentId, query));
  return [...(res.pinned as Json[]), ...(res.chats as Json[])];
}

const rowOf = async (agentId: string, id: string, query = "") =>
  (await rowsOf(agentId, query)).find((r) => r.id === id);

const updatesOf = async (userId: string) =>
  (
    await su.query("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `user:${userId}`,
      "agent_chat.updated",
    ])
  ).rows.map((r) => r.payload as Json);

/**
 * `n` agent chats of Sam's with `agentId`, written by the superuser (the guards still run): two chats share each
 * activity time, so the keyset's tie-break on the id is exercised.
 */
async function seedChats(agentId: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = randomUUID();
    ids.push(id);
    await su.query(
      `insert into app.conversations (id, organization_id, kind, visibility, layout, created_by)
       values ($1, $2, 'agent_chat', 'private', 'text', $3)`,
      [id, orgId, samId],
    );
    await su.query(
      `insert into app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source,
         emoji, origin_kind, last_activity_at)
       values ($1, $2, $3, $4, $5, 'auto', 'chat', 'human',
         date_trunc('second', now()) - interval '1 hour' - make_interval(secs => $6))`,
      [id, orgId, agentId, samId, `Seeded ${i}`, Math.floor(i / 2)],
    );
    await su.query(
      `insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role, created_at)
       values ($1, $2, 'user', $3, 'owner', now()), ($1, $2, 'agent', $4, 'member', now() + interval '1 microsecond')`,
      [id, orgId, samId, agentId],
    );
  }
  return ids;
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  plugin = new FakeCellPlugin({ apiUrl: stack.baseUrl, token: CELL_TOKEN });
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN }));
  orgId = setup.organization.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee");
  [alex] = await joinAs("alex@example.test", "Alex Kim");
  const created = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  botB = created.agent.id;
  dmB = created.dmId;
  botC = (await ok(sam.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  botD = (await ok(sam.request("POST", "/api/v1/agents/personal", {}))).agent.id;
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

  // Eve: an admin of another organization with a real session there, as in agent-chats.int.test.ts.
  const [, eveId] = await joinAs("eve@example.test", "Eve Other");
  const orgB = randomUUID();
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

  // Sam's chats with B: two chats, two messages in the DM, a third chat (activity: c3 > DM > c2 > c1).
  c1 = await newChat(botB, "Supplier contract review");
  c2 = await newChat(botB, "Weekend ideas");
  await post(dmB, "a note in the first chat");
  await post(dmB, "and another one");
  c3 = await newChat(botB, "Plan the Q1 launch");
  chatC = await newChat(botC, "Something for C");
  // The owner's first message names each chat they wrote in (07.23-17, D-04): let those runs settle so counts stay exact.
  const written = [c1, c2, c3, dmB, chatC];
  const until = Date.now() + 30_000;
  while (
    Number(
      (
        await su.query(
          "select count(*) from app.agent_chats where title_source = 'pending' and conversation_id = any($1::uuid[])",
          [written],
        )
      ).rows[0].count,
    ) > 0
  ) {
    if (Date.now() > until) throw new Error("agent chat titles did not settle");
    await new Promise((r) => setTimeout(r, 50));
  }
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("Task 1: the owner lists their chats with one agent, the DM first chat included (D-02, D-05, R3, R6)", () => {
  it("lists the DM and the three chats, newest activity first; the DM is the first chat; nothing pinned; one page", async () => {
    const res = await ok(list(sam, botB));
    expect(res.pinned).toEqual([]);
    expect(res.nextCursor).toBeNull();
    const chats = res.chats as Json[];
    expect(chats.map((c) => c.id)).toEqual([c3, dmB, c2, c1]);
    const times = chats.map((c) => Date.parse(c.lastActivityAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect(chats.find((c) => c.id === dmB)).toMatchObject({
      agentId: botB,
      title: "A note in the first",
      emoji: "chat",
      isFirstChat: true,
      openedByAgent: false,
      archived: false,
      pinnedAt: null,
    });
    expect(chats.find((c) => c.id === c1)).toMatchObject({
      agentId: botB,
      titleSource: "auto",
      isFirstChat: false,
      openedByAgent: false,
    });
    // Only B's chats: C's chat is in C's list.
    expect(chats.some((c) => c.id === chatC)).toBe(false);
    expect((await rowsOf(botC)).map((c) => c.id)).toContain(chatC);
  });

  it("a bot message after the owner's read cursor is unread; reading the chat clears it", async () => {
    await botReplies(await firstMessageOf(c1), "Here is the contract summary");
    expect((await rowOf(botB, c1))?.unread).toBe(true);
    // Sam's own messages never count.
    expect((await rowOf(botB, c3))?.unread).toBe(false);
    await readUp(c1);
    expect((await rowOf(botB, c1))?.unread).toBe(false);
  });

  it("archived chats are listed only with ?archived=true, and only they are", async () => {
    await su.query("update app.agent_chats set archived_at = now() where conversation_id = $1", [c2]);
    try {
      expect((await rowsOf(botB)).map((c) => c.id)).not.toContain(c2);
      const archived = await ok(list(sam, botB, "?archived=true"));
      expect(archived.pinned).toEqual([]);
      expect((archived.chats as Json[]).map((c) => c.id)).toEqual([c2]);
      expect((archived.chats as Json[])[0]?.archived).toBe(true);
    } finally {
      await su.query("update app.agent_chats set archived_at = null where conversation_id = $1", [c2]);
    }
  });

  it("pages of 50 by (last activity, id): no duplicate, no gap, a bad cursor is 400", async () => {
    const seeded = await seedChats(botD, 55);
    const page1 = await ok(list(sam, botD));
    expect(page1.chats).toHaveLength(50);
    expect(typeof page1.nextCursor).toBe("string");
    const page2 = await ok(list(sam, botD, `?cursor=${encodeURIComponent(page1.nextCursor)}`));
    expect(page2.pinned).toEqual([]);
    expect(page2.nextCursor).toBeNull();
    const all = [...(page1.chats as Json[]), ...(page2.chats as Json[])];
    const ids = all.map((c) => c.id as string);
    // D's DM first chat plus the 55 seeded chats, each exactly once.
    expect(ids).toHaveLength(56);
    expect(new Set(ids).size).toBe(56);
    for (const id of seeded) expect(ids).toContain(id);
    for (let i = 1; i < all.length; i++) {
      const prev = all[i - 1] as Json;
      const cur = all[i] as Json;
      const order = Date.parse(prev.lastActivityAt) - Date.parse(cur.lastActivityAt);
      expect(order > 0 || (order === 0 && String(prev.id) > String(cur.id))).toBe(true);
    }
    const bad = await list(sam, botD, "?cursor=not-a-cursor");
    expect(bad.status).toBe(400);
    expect(codeOf(bad)).toBe("invalid_cursor");
  });

  it("GET /agent-chats/:id answers one row with its agent (the /agent/c/<id> route), the DM included", async () => {
    expect(await ok(sam.request("GET", `/api/v1/agent-chats/${c3}`))).toMatchObject({
      id: c3,
      agentId: botB,
      isFirstChat: false,
      archived: false,
    });
    expect(await ok(sam.request("GET", `/api/v1/agent-chats/${dmB}`))).toMatchObject({
      id: dmB,
      agentId: botB,
      isFirstChat: true,
      title: "A note in the first",
    });
    // A channel and a missing id are not agent chats of Sam's.
    const channel = (
      await su.query(
        "select id from app.conversations where kind = 'channel' and organization_id = $1 limit 1",
        [orgId],
      )
    ).rows[0]?.id as string | undefined;
    for (const id of [randomUUID(), ...(channel ? [channel] : [])]) {
      expect((await sam.request("GET", `/api/v1/agent-chats/${id}`)).status).toBe(404);
    }
  });

  it("another member, an admin and another organization get 404; someone else's agent 404; a team bot 400 agent_not_personal", async () => {
    for (const [who, client] of [
      ["another member", alex],
      ["admin", admin],
      ["another organization", eve],
    ] as const) {
      const l = await list(client, botB);
      expect(l.status, who).toBe(404);
      expect(codeOf(l), who).toBe("agent_not_found");
      for (const id of [c1, dmB]) {
        const one = await client.request("GET", `/api/v1/agent-chats/${id}`);
        expect(one.status, `${who}: ${id}`).toBe(404);
        expect(JSON.stringify(one.body)).not.toContain("Supplier");
      }
    }
    expect((await list(sam, alexBotId)).status).toBe(404);
    expect((await list(sam, randomUUID())).status).toBe(404);
    const team = await list(sam, teamBotId);
    expect(team.status).toBe(400);
    expect(codeOf(team)).toBe("agent_not_personal");
  });
});

describe("Task 2: the owner renames, picks an emoji, pins, archives and marks every chat read (D-04, D-05, R16)", () => {
  const patch = (client: TestClient, id: string, body: Json) =>
    client.request("PATCH", `/api/v1/agent-chats/${id}`, body);

  it("a rename sets the title with source user, and a later automatic title changes nothing; one agent_chat.updated", async () => {
    const before = (await updatesOf(samId)).length;
    const res = await ok(patch(sam, c2, { title: "  Supplier contract  " }));
    expect(res).toMatchObject({ id: c2, title: "Supplier contract", titleSource: "user" });
    const updates = await updatesOf(samId);
    expect(updates.length).toBe(before + 1);
    expect(updates.at(-1)).toEqual({ conversationId: c2, agentId: botB });
    // The titler's conditional write (plan 17) never overwrites the owner's title.
    const auto = await su.query(
      "update app.agent_chats set title = 'Automatic', title_source = 'auto' where conversation_id = $1 and title_source = 'pending'",
      [c2],
    );
    expect(auto.rowCount).toBe(0);
    expect(await rowOf(botB, c2)).toMatchObject({ title: "Supplier contract", titleSource: "user" });
    // Too long, empty or nothing to change: 400, nothing changes.
    expect((await patch(sam, c2, { title: "x".repeat(81) })).status).toBe(400);
    expect((await patch(sam, c2, { title: "   " })).status).toBe(400);
    expect((await patch(sam, c2, {})).status).toBe(400);
    expect((await rowOf(botB, c2))?.title).toBe("Supplier contract");
  });

  it("a rename waits for the titler or a post on the same chat instead of deadlocking with it", async () => {
    let rename: ReturnType<typeof patch> | undefined;
    await stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, async (tx) => {
      await stack.built.core.realtime.lockStreams(tx, [`conv:${c2}`, `user:${samId}`]);
      rename = patch(sam, c2, { title: "Renamed meanwhile" });
      await expect
        .poll(async () => {
          const { rows } = await su.query(
            "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
          );
          return rows.length;
        })
        .toBeGreaterThan(0);
      await tx.execute(sql`update app.agent_chats set emoji = emoji where conversation_id = ${c2}`);
    });
    expect((await rename)?.status).toBe(200);
  });

  it("an emoji from the closed list is stored and leaves the title source alone; any other is 400", async () => {
    // c1 has had its first exchange, so the titler (07.23-17) may already have settled its title: compare, not assume.
    const before = (await rowOf(botB, c1))?.titleSource;
    const res = await ok(patch(sam, c1, { emoji: "money" }));
    expect(res).toMatchObject({ id: c1, emoji: "money", titleSource: before });
    expect((await patch(sam, c1, { emoji: "pig" })).status).toBe(400);
    expect((await patch(sam, c1, { emoji: "💰" })).status).toBe(400);
    expect((await rowOf(botB, c1))?.emoji).toBe("money");
  });

  it("pinning sets the owner's member row only and moves the chat to pinned, newest pin first; unpinning clears it", async () => {
    const pinned1 = await ok(patch(sam, c1, { pinned: true }));
    expect(pinned1.pinnedAt).not.toBeNull();
    await ok(patch(sam, c3, { pinned: true }));
    const res = await ok(list(sam, botB));
    expect((res.pinned as Json[]).map((c) => c.id)).toEqual([c3, c1]);
    expect((res.chats as Json[]).map((c) => c.id)).not.toContain(c1);
    const rows = (
      await su.query(
        "select member_kind, pinned_at is not null as pinned from app.conversation_members where conversation_id = $1 order by member_kind desc",
        [c1],
      )
    ).rows;
    expect(rows).toEqual([
      { member_kind: "user", pinned: true },
      { member_kind: "agent", pinned: false },
    ]);
    // Pinning again keeps the first pin's time.
    expect((await ok(patch(sam, c1, { pinned: true }))).pinnedAt).toBe(pinned1.pinnedAt);
    await ok(patch(sam, c3, { pinned: false }));
    await ok(patch(sam, c1, { pinned: false }));
    const after = await ok(list(sam, botB));
    expect(after.pinned).toEqual([]);
    expect((after.chats as Json[]).map((c) => c.id)).toEqual(expect.arrayContaining([c1, c3]));
  });

  it("archiving hides the chat from the default list, never locks the conversation, and a new post brings it back", async () => {
    const res = await ok(patch(sam, c3, { archived: true }));
    expect(res.archived).toBe(true);
    expect((await rowsOf(botB)).map((c) => c.id)).not.toContain(c3);
    expect((await rowsOf(botB, "?archived=true")).map((c) => c.id)).toContain(c3);
    const conv = (await su.query("select archived_at from app.conversations where id = $1", [c3])).rows[0];
    expect(conv.archived_at).toBeNull();
    // Unarchive, archive again, then a post brings it back (touchAgentChat).
    expect((await ok(patch(sam, c3, { archived: false }))).archived).toBe(false);
    await ok(patch(sam, c3, { archived: true }));
    await post(c3, "One more thing");
    expect((await rowOf(botB, c3))?.archived).toBe(false);
  });

  it("the DM first chat takes the same changes but is never archived: every notice lands there (ADR-0156)", async () => {
    expect(await ok(patch(sam, dmB, { title: "Inbox" }))).toMatchObject({
      title: "Inbox",
      titleSource: "user",
      isFirstChat: true,
    });
    expect((await ok(patch(sam, dmB, { emoji: "brain" }))).emoji).toBe("brain");
    expect((await ok(patch(sam, dmB, { pinned: true }))).pinnedAt).not.toBeNull();
    expect((await ok(patch(sam, dmB, { pinned: false }))).pinnedAt).toBeNull();
    const refused = await patch(sam, dmB, { title: "Not saved either", archived: true });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { code: "first_chat" } });
    expect(await rowOf(botB, dmB)).toMatchObject({ archived: false, title: "Inbox" });
    const conv = (await su.query("select archived_at from app.conversations where id = $1", [dmB])).rows[0];
    expect(conv.archived_at).toBeNull();
    expect((await ok(patch(sam, dmB, { archived: false }))).archived).toBe(false);
  });

  it("read-all clears every chat of that agent, the DM included, one agent_chat.updated per chat that changed; another agent's chats are untouched", async () => {
    await botReplies(await firstMessageOf(c2), "About the supplier");
    await botReplies(await firstMessageOf(dmB), "About your note");
    await botReplies(await firstMessageOf(chatC), "About C");
    expect((await rowOf(botB, c2))?.unread).toBe(true);
    expect((await rowOf(botB, dmB))?.unread).toBe(true);
    expect((await rowOf(botC, chatC))?.unread).toBe(true);
    const unreadBefore = (await rowsOf(botB)).filter((c) => c.unread).map((c) => c.id as string);

    const before = (await updatesOf(samId)).length;
    expect(await ok(sam.request("POST", `/api/v1/agents/${botB}/chats/read-all`))).toEqual({ ok: true });
    expect((await rowsOf(botB)).filter((c) => c.unread)).toEqual([]);
    expect((await rowOf(botC, chatC))?.unread).toBe(true);
    const updates = (await updatesOf(samId)).slice(before);
    expect(updates.map((u) => u.conversationId).sort()).toEqual([...unreadBefore].sort());
    for (const u of updates) expect(u.agentId).toBe(botB);
    // The same events as reading one chat: conversation.read tells the owner's other tabs.
    const reads = (
      await su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'conversation.read' and payload->>'conversationId' = $2",
        [`user:${samId}`, dmB],
      )
    ).rows;
    expect(reads.length).toBeGreaterThan(0);
    // Nothing left to read: a second call announces nothing.
    const again = (await updatesOf(samId)).length;
    await ok(sam.request("POST", `/api/v1/agents/${botB}/chats/read-all`));
    expect((await updatesOf(samId)).length).toBe(again);
  });

  it("another member, an admin and another organization get 404 on every change; Sam on someone else's agent 404, a team bot 400", async () => {
    for (const [who, client] of [
      ["another member", alex],
      ["admin", admin],
      ["another organization", eve],
    ] as const) {
      for (const id of [c1, dmB]) {
        for (const body of [{ title: "Mine now" }, { emoji: "bug" }, { pinned: true }, { archived: true }]) {
          const res = await patch(client, id, body);
          expect(res.status, `${who}: ${JSON.stringify(body)}`).toBe(404);
        }
      }
      expect((await client.request("POST", `/api/v1/agents/${botB}/chats/read-all`)).status, who).toBe(404);
    }
    const row = (
      await su.query("select title, emoji, archived_at from app.agent_chats where conversation_id = $1", [c1])
    ).rows[0];
    expect(row).toMatchObject({ emoji: "money", archived_at: null });
    expect(row.title).not.toBe("Mine now");
    expect((await sam.request("POST", `/api/v1/agents/${alexBotId}/chats/read-all`)).status).toBe(404);
    const team = await sam.request("POST", `/api/v1/agents/${teamBotId}/chats/read-all`);
    expect(team.status).toBe(400);
    expect(codeOf(team)).toBe("agent_not_personal");
    expect((await patch(sam, randomUUID(), { pinned: true })).status).toBe(404);
  });
});

describe("Task 3: the list knows which chats are working because every turn's end is recorded (D-05, D-09, R3)", () => {
  /** Every earlier turn of `agentId` taken as finished, so each case starts from a quiet list. */
  const settleTurns = (agentId: string) =>
    su.query("update app.agent_turns set done_at = now() where agent_id = $1 and done_at is null", [agentId]);

  const turnOf = async (messageId: string) =>
    (await su.query("select event_id, done_at from app.agent_turns where message_id = $1", [messageId]))
      .rows[0] as { event_id: string; done_at: Date | null } | undefined;

  const reportDone = (eventId: string, outcome: "replied" | "failed" | "stopped" = "replied") =>
    plugin.request<Json>("POST", `/turns/${eventId}/done`, { agentId: botB, outcome });

  it("a post starts a running turn; the cell's done report (outside any chain or task) ends it and tells the owner once", async () => {
    await settleTurns(botB);
    expect((await rowsOf(botB)).filter((c) => c.running)).toEqual([]);
    const messageId = await post(c3, "Draft the launch email");
    const turn = await turnOf(messageId);
    expect(turn?.done_at).toBeNull();
    expect((await rowOf(botB, c3))?.running).toBe(true);
    expect((await ok(sam.request("GET", `/api/v1/agent-chats/${c3}`))).running).toBe(true);
    // Only that chat is working.
    expect((await rowsOf(botB)).filter((c) => c.running).map((c) => c.id)).toEqual([c3]);

    const before = (await updatesOf(samId)).length;
    const done = await reportDone(turn?.event_id as string);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const after = await turnOf(messageId);
    expect(after?.done_at).not.toBeNull();
    expect((await rowOf(botB, c3))?.running).toBe(false);
    const updates = (await updatesOf(samId)).slice(before);
    expect(updates).toEqual([{ conversationId: c3, agentId: botB }]);

    // A second report changes nothing and announces nothing (idempotent).
    expect((await reportDone(turn?.event_id as string)).status).toBe(200);
    expect((await turnOf(messageId))?.done_at).toEqual(after?.done_at);
    expect((await updatesOf(samId)).length).toBe(before + 1);
  });

  it("a DM turn is marked done too; a stopped report ends it like any other", async () => {
    await settleTurns(botB);
    const messageId = await post(dmB, "Remind me tomorrow");
    expect((await rowOf(botB, dmB))?.running).toBe(true);
    const before = (await updatesOf(samId)).length;
    expect((await reportDone((await turnOf(messageId))?.event_id as string, "stopped")).status).toBe(200);
    expect((await turnOf(messageId))?.done_at).not.toBeNull();
    expect((await rowOf(botB, dmB))?.running).toBe(false);
    expect((await updatesOf(samId)).slice(before)).toEqual([{ conversationId: dmB, agentId: botB }]);
  });

  it("a turn older than 30 minutes without a done is lost, not running; a stopped turn is not running", async () => {
    await settleTurns(botB);
    const lost = await post(c2, "Are you there?");
    await su.query(
      "update app.agent_turns set created_at = now() - interval '31 minutes' where message_id = $1",
      [lost],
    );
    expect((await rowOf(botB, c2))?.running).toBe(false);
    const stopped = await post(c1, "Never mind");
    expect((await rowOf(botB, c1))?.running).toBe(true);
    await su.query("update app.agent_turns set stopped_at = now() where message_id = $1", [stopped]);
    expect((await rowOf(botB, c1))?.running).toBe(false);
  });

  it("a done report for another bot's turn or an unknown turn is refused and marks nothing", async () => {
    await settleTurns(botB);
    const messageId = await post(c3, "One more");
    const eventId = (await turnOf(messageId))?.event_id as string;
    const foreign = await plugin.request<Json>("POST", `/turns/${eventId}/done`, {
      agentId: botC,
      outcome: "replied",
    });
    expect(foreign.status).toBe(404);
    expect(
      (
        await plugin.request<Json>("POST", `/turns/${randomUUID()}/done`, {
          agentId: botB,
          outcome: "replied",
        })
      ).status,
    ).toBe(404);
    expect((await turnOf(messageId))?.done_at).toBeNull();
    expect((await rowOf(botB, c3))?.running).toBe(true);
    await reportDone(eventId);
  });
});
