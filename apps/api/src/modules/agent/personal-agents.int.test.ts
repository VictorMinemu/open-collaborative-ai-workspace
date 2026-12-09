import { randomUUID } from "node:crypto";
import { defaultAgentColor } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeCellPlugin } from "../../../../../e2e/support/fake-cell-plugin";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * 07.23-11 (D-01, D-08, R1, R2, R11; Pitfall 2, Pitfall 4; T-07.23-11-01..04): the data behind the Agent section's
 * navigation entry and switcher. `GET /api/v1/agents/personal` lists the caller's own personal agents (colour, DM,
 * chats with something unread) with the organization's cap and whether one more fits; `/api/v1/me` carries the summary
 * that decides the entry on first paint; the owner picks the agent's colour; and no bot lifecycle action (delete,
 * switch off) damages a person's agent chats. Real PostgreSQL + Redis, the bot's replies through the Agent Channel API.
 *
 * Cast: Víctor (admin), Sam (developer, owns Nova and Atlas), Val (developer, owns Vega), Mo (standard, no agent),
 * Eve (admin of another organization).
 */

const CELL_TOKEN = "ocw-test-cell-token-personal-agents-0123456789ab";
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
let val: TestClient;
let mo: TestClient;
let eve: TestClient;
let orgId: string;
let samId: string;
let novaId: string;
let novaDm: string;
let atlasId: string;
let atlasDm: string;
let valBotId: string;
let teamBotId: string;
/** Nova's two agent chats (each with one unread bot reply) and Atlas's one. */
let novaChats: string[] = [];
let atlasChat: string;
let plugin: FakeCellPlugin;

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

/** The `agent.mention.v1` events delivered to the bots for `messageId`. */
const mentionsFor = async (messageId: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${orgId}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);

/** The bot answers its delivered mention of `messageId` through the Agent Channel API, as OpenClaw does. */
async function reply(agentId: string, messageId: string, text: string): Promise<string> {
  const [mention] = await mentionsFor(messageId);
  if (!mention) throw new Error(`no mention delivered for ${messageId}`);
  const res = await plugin.request<Json>("POST", "/messages", {
    agentId,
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

/** Sam starts a chat with `agentId` and the agent answers it: one chat with one unread bot message. */
async function chatWithReply(agentId: string, first: string): Promise<string> {
  await su.query("delete from app.agent_usage_daily");
  const res = await ok(sam.request("POST", `/api/v1/agents/${agentId}/chats`, { body: first }));
  await reply(agentId, res.message.id, `Answer to ${first}`);
  return res.chat.id as string;
}

const personalOf = async (c: TestClient) => ok(c.request("GET", "/api/v1/agents/personal"));

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN }));
  orgId = setup.organization.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee", "developer");
  [val] = await joinAs("val@example.test", "Val Ortiz", "developer");
  [mo] = await joinAs("mo@example.test", "Mo Diaz", "standard");
  plugin = new FakeCellPlugin({ apiUrl: stack.baseUrl, token: CELL_TOKEN });

  const nova = await ok(sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
  novaId = nova.agent.id;
  novaDm = nova.dmId;
  const atlas = await ok(sam.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
  atlasId = atlas.agent.id;
  atlasDm = atlas.dmId;
  valBotId = (await ok(val.request("POST", "/api/v1/agents/personal", { name: "Vega" }))).agent.id;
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

  novaChats = [await chatWithReply(novaId, "Plan the launch"), await chatWithReply(novaId, "Draft the memo")];
  atlasChat = (await ok(sam.request("POST", `/api/v1/agents/${atlasId}/chats`, { body: "Hello Atlas" }))).chat
    .id;
  // An admin switches Atlas off (governance).
  await ok(admin.request("PATCH", `/api/v1/agents/${atlasId}`, { enabled: false }));

  // Eve: an admin of another organization with a real session there (as in dm-privacy.int.test.ts).
  const [, eveId] = await joinAs("eve@example.test", "Eve Other", "developer");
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
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("GET /api/v1/agents/personal: the caller's agents, colours, unread chats and the cap (D-01, D-08, R2)", () => {
  it("lists Sam's agents by name with colour, DM, status and chats with something unread; max 3, canCreate", async () => {
    const res = await personalOf(sam);
    expect(res).toEqual({
      bots: [
        {
          id: atlasId,
          name: "Atlas",
          avatarUrl: null,
          color: defaultAgentColor(atlasId),
          status: "disabled",
          dmId: atlasDm,
          unreadChats: 0,
        },
        {
          id: novaId,
          name: "Nova",
          avatarUrl: null,
          color: defaultAgentColor(novaId),
          status: expect.any(String),
          dmId: novaDm,
          unreadChats: 2,
        },
      ],
      max: 3,
      canCreate: true,
    });
    expect(res.bots[1].status).not.toBe("disabled");
  });

  it("a chat read up to its newest message stops counting; marked unread again, it counts", async () => {
    const [first] = novaChats;
    const seq = Number(
      (await su.query("select max(seq) as s from app.messages where conversation_id = $1", [first])).rows[0]
        .s,
    );
    await ok(sam.request("POST", `/api/v1/conversations/${first}/read`, { seq }));
    expect((await personalOf(sam)).bots.find((b: Json) => b.id === novaId).unreadChats).toBe(1);
    const [latest] = (
      await su.query("select id from app.messages where conversation_id = $1 and seq = $2", [first, seq])
    ).rows;
    await ok(sam.request("POST", `/api/v1/conversations/${first}/unread`, { messageId: latest.id }));
    expect((await personalOf(sam)).bots.find((b: Json) => b.id === novaId).unreadChats).toBe(2);
  });

  it("the organization's cap decides canCreate: max 2 with two agents → false; max 0 with none → empty (T-07.23-11-02)", async () => {
    await su.query(
      `insert into app.bot_policies (organization_id, max_personal_bots_per_user) values ($1, 2)
       on conflict (organization_id) do update set max_personal_bots_per_user = 2`,
      [orgId],
    );
    try {
      expect(await personalOf(sam)).toMatchObject({ max: 2, canCreate: false });
      await su.query(
        "update app.bot_policies set max_personal_bots_per_user = 0 where organization_id = $1",
        [orgId],
      );
      expect(await personalOf(mo)).toEqual({ bots: [], max: 0, canCreate: false });
      // Agents made before the cap went to 0 stay listed.
      const samAtZero = await personalOf(sam);
      expect(samAtZero).toMatchObject({ max: 0, canCreate: false });
      expect(samAtZero.bots).toHaveLength(2);
    } finally {
      await su.query("delete from app.bot_policies where organization_id = $1", [orgId]);
    }
    expect(await personalOf(mo)).toEqual({ bots: [], max: 3, canCreate: true });
  });

  it("a rule denying bot.create_personal to Sam → canCreate false, max unchanged (T-07.23-11-02)", async () => {
    const ruleId = randomUUID();
    await su.query(
      `insert into app.permission_rules (id, organization_id, subject_kind, subject_id, permission, effect)
       values ($1, $2, 'user', $3, 'bot.create_personal', 'deny')`,
      [ruleId, orgId, samId],
    );
    try {
      expect(await personalOf(sam)).toMatchObject({ max: 3, canCreate: false });
      expect(await personalOf(val)).toMatchObject({ max: 3, canCreate: true });
    } finally {
      await su.query("delete from app.permission_rules where id = $1", [ruleId]);
    }
    expect(await personalOf(sam)).toMatchObject({ canCreate: true });
  });

  it("never lists a team bot, someone else's agent, a deleted agent or another organization's (T-07.23-11-01)", async () => {
    const zed = await ok(sam.request("POST", "/api/v1/agents/personal", { name: "Zed" }));
    const three = await personalOf(sam);
    expect(three.bots.map((b: Json) => b.name)).toEqual(["Atlas", "Nova", "Zed"]);
    expect(three).toMatchObject({ max: 3, canCreate: false });
    await ok(sam.request("DELETE", `/api/v1/agents/${zed.agent.id}`));
    const ids = (await personalOf(sam)).bots.map((b: Json) => b.id);
    expect(ids).toEqual([atlasId, novaId]);
    expect(ids).not.toContain(teamBotId);
    expect(ids).not.toContain(valBotId);
    expect((await personalOf(val)).bots.map((b: Json) => b.id)).toEqual([valBotId]);
    // An admin governs personal agents but never has them listed as their own.
    expect((await personalOf(admin)).bots).toEqual([]);
    const other = await personalOf(eve);
    expect(other.bots).toEqual([]);
    expect(JSON.stringify(other)).not.toContain(novaId);
  });

  it("every Agent DTO (detail and the gallery) carries its colour", async () => {
    const detail = await ok(sam.request("GET", `/api/v1/agents/${novaId}`));
    expect(detail.color).toBe(defaultAgentColor(novaId));
    const gallery = await ok(sam.request("GET", "/api/v1/agents"));
    expect(gallery.agents.length).toBeGreaterThanOrEqual(3);
    for (const a of gallery.agents as Json[]) expect(a.color).toBe(defaultAgentColor(a.id));
  });
});

describe("/api/v1/me tells the navigation whether to show Agent (D-01, R1)", () => {
  it("Sam: two agents, the default cap, may create, two chats with something unread; every other field intact", async () => {
    const me = await ok(sam.request("GET", "/api/v1/me"));
    expect(me.personalAgents).toEqual({ count: 2, max: 3, canCreate: true, unreadChats: 2 });
    expect(me.user).toMatchObject({ id: samId, email: "sam@example.test" });
    expect(me.organization).toMatchObject({ id: orgId });
    // Nobody else's agents count: the admin and Mo have none.
    expect((await ok(admin.request("GET", "/api/v1/me"))).personalAgents).toEqual({
      count: 0,
      max: 3,
      canCreate: true,
      unreadChats: 0,
    });
  });

  it("a cap of 0 and no agent → the entry is hidden ({ count 0, max 0 }); Sam keeps his agents", async () => {
    await su.query(
      `insert into app.bot_policies (organization_id, max_personal_bots_per_user) values ($1, 0)
       on conflict (organization_id) do update set max_personal_bots_per_user = 0`,
      [orgId],
    );
    try {
      expect((await ok(mo.request("GET", "/api/v1/me"))).personalAgents).toEqual({
        count: 0,
        max: 0,
        canCreate: false,
        unreadChats: 0,
      });
      expect((await ok(sam.request("GET", "/api/v1/me"))).personalAgents).toMatchObject({
        count: 2,
        max: 0,
        canCreate: false,
      });
    } finally {
      await su.query("delete from app.bot_policies where organization_id = $1", [orgId]);
    }
  });
});

describe("the owner picks the agent's colour (D-08, R11; T-07.23-11-03)", () => {
  const storedColor = async (id: string) =>
    (await su.query("select color from app.agents where id = $1", [id])).rows[0].color as string | null;

  it("Sam sets Nova's colour: the DTO, the switcher and the row carry the key; the audit names the field", async () => {
    const picked = defaultAgentColor(novaId) === "rose" ? "sky" : "rose";
    const dto = await ok(sam.request("PATCH", `/api/v1/agents/${novaId}`, { color: picked }));
    expect(dto.color).toBe(picked);
    expect(await storedColor(novaId)).toBe(picked);
    expect((await personalOf(sam)).bots.find((b: Json) => b.id === novaId).color).toBe(picked);
    expect((await ok(sam.request("GET", `/api/v1/agents/${novaId}`))).color).toBe(picked);
    const [audit] = (
      await su.query(
        "select metadata from app.audit_events where action = 'agent.updated' and resource_id = $1 order by occurred_at desc limit 1",
        [novaId],
      )
    ).rows;
    expect(audit.metadata.changed).toEqual(["color"]);
  });

  it("an unknown key or null is 400 and changes nothing", async () => {
    const before = await storedColor(novaId);
    expect((await sam.request("PATCH", `/api/v1/agents/${novaId}`, { color: "pink" })).status).toBe(400);
    expect((await sam.request("PATCH", `/api/v1/agents/${novaId}`, { color: null })).status).toBe(400);
    expect(await storedColor(novaId)).toBe(before);
  });

  it("someone else never changes it: another member 404, an admin (governance) 403", async () => {
    const before = await storedColor(novaId);
    const other = before === "amber" ? "emerald" : "amber";
    expect((await val.request("PATCH", `/api/v1/agents/${novaId}`, { color: other })).status).toBe(404);
    expect((await admin.request("PATCH", `/api/v1/agents/${novaId}`, { color: other })).status).toBe(403);
    expect(await storedColor(novaId)).toBe(before);
    // A team bot's colour follows bot.configure: the admin may, a developer may not.
    expect((await ok(admin.request("PATCH", `/api/v1/agents/${teamBotId}`, { color: other }))).color).toBe(
      other,
    );
    expect((await val.request("PATCH", `/api/v1/agents/${teamBotId}`, { color: "slate" })).status).toBe(403);
    expect(await storedColor(teamBotId)).toBe(other);
  });
});

describe("deleting or switching off a personal agent keeps its chats intact (Pitfall 2, Pitfall 4; T-07.23-11-04)", () => {
  const archivedAt = async (conversationId: string) =>
    (
      await su.query(
        `select c.archived_at as conv, ac.archived_at as chat
           from app.conversations c left join app.agent_chats ac on ac.conversation_id = c.id
          where c.id = $1`,
        [conversationId],
      )
    ).rows[0] as { conv: Date | null; chat: Date | null };
  const botMember = async (conversationId: string, agentId: string) =>
    (
      await su.query(
        "select 1 from app.conversation_members where conversation_id = $1 and member_kind = 'agent' and member_id = $2",
        [conversationId, agentId],
      )
    ).rowCount;

  it("Atlas switched off by an admin: its DM is archived, its agent chat is not; Sam's post there is kept but never delivered", async () => {
    expect((await archivedAt(atlasDm)).conv).not.toBeNull();
    expect(await archivedAt(atlasChat)).toEqual({ conv: null, chat: null });
    const posted = await ok(
      sam.request("POST", `/api/v1/conversations/${atlasChat}/messages`, { body: "Are you there?" }),
    );
    expect(await mentionsFor(posted.id)).toEqual([]);
  });

  it("Sam deletes Nova: the bot stays in both chats, their history lists it as author, the DM is archived, Nova leaves the list", async () => {
    await ok(sam.request("DELETE", `/api/v1/agents/${novaId}`));
    for (const chat of novaChats) {
      expect(await botMember(chat, novaId)).toBe(1);
      expect(await archivedAt(chat)).toEqual({ conv: null, chat: null });
      const page = await ok(sam.request("GET", `/api/v1/conversations/${chat}/messages`));
      const fromBot = (page.messages as Json[]).filter((m) => m.authorKind === "agent");
      expect(fromBot).toHaveLength(1);
      expect(fromBot[0]).toMatchObject({ authorId: novaId, body: expect.stringContaining("Answer to") });
    }
    expect((await archivedAt(novaDm)).conv).not.toBeNull();
    expect((await personalOf(sam)).bots.map((b: Json) => b.id)).toEqual([atlasId]);
    expect((await ok(sam.request("GET", "/api/v1/me"))).personalAgents).toMatchObject({
      count: 1,
      unreadChats: 0,
    });
  });

  it("an admin deletes Atlas (governance): its agent chat keeps it as a member too", async () => {
    await ok(admin.request("DELETE", `/api/v1/agents/${atlasId}`));
    expect(await botMember(atlasChat, atlasId)).toBe(1);
    expect(await archivedAt(atlasChat)).toEqual({ conv: null, chat: null });
    expect((await personalOf(sam)).bots).toEqual([]);
  });

  it("deleting a team bot still removes it from its channels", async () => {
    const channel = await ok(admin.request("POST", "/api/v1/channels", { name: "launch-room" }));
    await ok(
      admin.request("POST", `/api/v1/channels/${channel.id}/members`, { kind: "agent", id: teamBotId }),
    );
    expect(await botMember(channel.id, teamBotId)).toBe(1);
    await ok(admin.request("DELETE", `/api/v1/agents/${teamBotId}`));
    expect(await botMember(channel.id, teamBotId)).toBe(0);
  });
});
