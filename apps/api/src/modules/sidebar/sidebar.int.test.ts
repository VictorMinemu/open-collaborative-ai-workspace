import { randomUUID } from "node:crypto";
import { SIDEBAR_GROUP_ITEMS_MAX, SIDEBAR_GROUPS_MAX, SIDEBAR_SECTIONS_MAX } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * ADR-0159: a person's open sections and groups of chats, over the API with real PostgreSQL and Redis. Everything is
 * the caller's own: another member, an admin and another organization neither see nor touch it, and a chat the person
 * can no longer read leaves its group without a trace.
 *
 * Cast: Víctor (admin), Sam (the owner of what is arranged), Alex (another member), Eve (admin elsewhere).
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let alex: TestClient;
let alexId: string;
let eve: TestClient;
let orgId: string;
let open: string;
let secret: string;
let samAlexDm: string;
let samBot: string;
let samBotDm: string;
let samBot2: string;
let alexBot: string;
let aiChat: string;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}
const codeOf = (r: { body: Record<string, unknown> | null }) => (r.body as Json | null)?.error?.code;

async function joinAs(email: string, name: string) {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role: "developer" }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

const state = (as: TestClient) => ok(as.request("GET", "/api/v1/me/sidebar"));
const setOpen = (as: TestClient, sections: Json, onlyMissing?: boolean) =>
  as.request("PATCH", "/api/v1/me/sidebar/sections", {
    open: sections,
    ...(onlyMissing === undefined ? {} : { onlyMissing }),
  });
const create = (as: TestClient, body: Json) => as.request("POST", "/api/v1/me/sidebar/groups", body);
const change = (as: TestClient, id: string, body: Json) =>
  as.request("PATCH", `/api/v1/me/sidebar/groups/${id}`, body);
const place = (as: TestClient, chat: string, groupId: string | null) =>
  as.request("PUT", `/api/v1/me/sidebar/placements/${chat}`, { groupId });
const group = async (as: TestClient, name: string, more: Json = {}) =>
  (await ok(create(as, { area: "chats", name, ...more }), 201)).id as string;
const chatsIn = async (as: TestClient, id: string) =>
  ((await state(as)).groups as Json[]).find((g) => g.id === id)?.conversationIds;
const events = async (userId: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'sidebar.updated' order by seq",
      [`user:${userId}`],
    )
  ).rows.map((r) => r.payload);

const channel = async (name: string, visibility: string) =>
  (await ok(admin.request("POST", "/api/v1/channels", { name, visibility }))).id as string;

beforeAll(async () => {
  stack = await startTestStack({
    env: { OCW_CELL_TOKEN: "ocw-test-cell-token-sidebar-0123456789abcdef", OCW_MODEL_PROVIDER: "mock" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgId = setup.organization.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee");
  [alex, alexId] = await joinAs("alex@example.test", "Alex Kim");
  open = await channel("launch", "public");
  secret = await channel("takeover-plans", "private");
  await ok(
    admin.request("POST", `/api/v1/channels/${secret}/members`, { kind: "user", id: samId }),
  );
  samAlexDm = (await ok(sam.request("POST", "/api/v1/dms", { participants: [{ kind: "user", id: alexId }] }))).id;
  const personal = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  samBot = personal.agent.id;
  samBotDm = personal.dmId;
  samBot2 = (await ok(sam.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  alexBot = (await ok(alex.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  aiChat = randomUUID();
  await su.query(
    "insert into app.conversations (id, organization_id, kind, name, visibility, created_by) values ($1, $2, 'ai_chat', 'Budget', 'private', $3)",
    [aiChat, orgId, samId],
  );
  await su.query(
    "insert into app.ai_chats (conversation_id, organization_id, owner_user_id) values ($1, $2, $3)",
    [aiChat, orgId, samId],
  );
  await su.query(
    "insert into app.messages (organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, 1, 'user', $3, 'Hi')",
    [orgId, aiChat, samId],
  );

  // Eve: an admin of another organization with a real session there.
  let eveId: string;
  [eve, eveId] = await joinAs("eve@example.test", "Eve Other");
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  for (const table of ["auth.member", "app.org_members"]) {
    await su.query(`update ${table} set organization_id = $1, role = 'admin' where user_id = $2`, [
      orgB,
      eveId,
    ]);
  }
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, eveId]);
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

beforeEach(async () => {
  await su.query("delete from app.sidebar_groups");
  await su.query("delete from app.sidebar_sections");
  await su.query("delete from app.stream_events where type = 'sidebar.updated'");
});

describe("open sections", () => {
  it("a new person has none; a choice is kept per person and read on every device", async () => {
    expect(await state(sam)).toEqual({ sections: {}, groups: [] });
    const project = `wz:project:${randomUUID()}`;
    const saved = await ok(setOpen(sam, { "wz:personal": true, [project]: true, "chat:org": false }));
    expect(saved.sections).toEqual({ "wz:personal": true, [project]: true, "chat:org": false });
    await ok(setOpen(sam, { "wz:personal": false }));
    expect((await state(sam)).sections).toEqual({
      "wz:personal": false,
      [project]: true,
      "chat:org": false,
    });
    for (const other of [alex, admin, eve]) expect((await state(other)).sections).toEqual({});
  });

  it("the import of a browser's old state never overwrites a choice made since", async () => {
    await ok(setOpen(sam, { "wz:personal": true }));
    const after = await ok(setOpen(sam, { "wz:personal": false, "wz:settled": true }, true));
    expect(after.sections).toEqual({ "wz:personal": true, "wz:settled": true });
  });

  it("only a change is announced, to the person alone", async () => {
    await ok(setOpen(sam, { "wz:personal": true }));
    await ok(setOpen(sam, { "wz:personal": true }));
    expect(await events(samId)).toEqual([{ part: "sections" }]);
    expect(await events(alexId)).toEqual([]);
  });

  it("refuses a name in place of an id, and keeps the newest choices", async () => {
    expect((await setOpen(sam, { "wz:unit:Finance": true })).status).toBe(400);
    const many = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, () => [`wz:project:${randomUUID()}`, true]));
    await ok(setOpen(sam, many(SIDEBAR_SECTIONS_MAX)));
    const after = await ok(setOpen(sam, { "wz:needs": false }));
    expect(Object.keys(after.sections)).toHaveLength(SIDEBAR_SECTIONS_MAX);
    expect(after.sections["wz:needs"]).toBe(false);
  });

  it("needs a session", async () => {
    expect((await new TestClient(stack.baseUrl).request("GET", "/api/v1/me/sidebar")).status).toBe(401);
  });
});

describe("groups of chats", () => {
  it("creates, renames, orders and deletes; the chats stay", async () => {
    const a = await group(sam, "  Clients \n north ");
    const b = await group(sam, "Ideas");
    const c = await group(sam, "Later");
    const names = async () => ((await state(sam)).groups as Json[]).map((g) => g.name);
    expect(await names()).toEqual(["Clients north", "Ideas", "Later"]);
    await ok(change(sam, c, { beforeId: a }));
    expect(await names()).toEqual(["Later", "Clients north", "Ideas"]);
    await ok(change(sam, c, { beforeId: null }));
    await ok(change(sam, b, { name: "Plans", beforeId: a }));
    expect(await names()).toEqual(["Plans", "Clients north", "Later"]);

    await ok(place(sam, open, a));
    await ok(setOpen(sam, { [`group:${a}`]: false }));
    const left = await ok(sam.request("DELETE", `/api/v1/me/sidebar/groups/${a}`));
    expect((left.groups as Json[]).map((g) => g.name)).toEqual(["Plans", "Later"]);
    expect((await state(sam)).sections).toEqual({});
    const channels = (await ok(sam.request("GET", "/api/v1/channels"))).channels as Json[];
    expect(channels.some((x) => x.id === open)).toBe(true);
  });

  it("holds channels, people and AI chats, each in one group, in the order they were added", async () => {
    const a = await group(sam, "A", { conversationId: samAlexDm });
    const b = await group(sam, "B");
    await ok(place(sam, open, a));
    await ok(place(sam, aiChat, a));
    await ok(place(sam, open, a)); // already there: it keeps its place
    expect(await chatsIn(sam, a)).toEqual([samAlexDm, open, aiChat]);
    await ok(place(sam, open, b));
    expect(await chatsIn(sam, a)).toEqual([samAlexDm, aiChat]);
    expect(await chatsIn(sam, b)).toEqual([open]);
    await ok(place(sam, open, null));
    expect(await chatsIn(sam, b)).toEqual([]);
    expect(new Set((await events(samId)).map((e) => e.part))).toEqual(new Set(["groups"]));
  });

  it("an agent's chats are grouped in that agent's list and nowhere else", async () => {
    const mine = await group(sam, "Work", { area: "agent", agentId: samBot });
    const other = await group(sam, "Work", { area: "agent", agentId: samBot2 });
    const chats = await group(sam, "Chats");
    await ok(place(sam, samBotDm, mine));
    expect(await chatsIn(sam, mine)).toEqual([samBotDm]);
    for (const wrong of [other, chats]) {
      const r = await place(sam, samBotDm, wrong);
      expect([r.status, codeOf(r)]).toEqual([400, "wrong_group"]);
    }
    expect(codeOf(await place(sam, open, mine))).toBe("wrong_group");
    // The order of one list says nothing about another's.
    expect((await change(sam, mine, { beforeId: other })).status).toBe(404);
    expect(codeOf(await create(sam, { area: "agent", agentId: alexBot, name: "X" }))).toBe("agent_not_found");
  });

  it("a chat the person can no longer read leaves the group without a trace, and returns with access", async () => {
    const g = await group(sam, "Quiet", { conversationId: secret });
    await ok(place(sam, open, g));
    expect(await chatsIn(sam, g)).toEqual([secret, open]);
    await ok(admin.request("DELETE", `/api/v1/channels/${secret}/members/user/${samId}`));
    const after = await sam.request("GET", "/api/v1/me/sidebar");
    expect(await chatsIn(sam, g)).toEqual([open]);
    expect(JSON.stringify(after.body)).not.toMatch(new RegExp(`${secret}|takeover`));
    // Placing it answers as if it did not exist.
    const hidden = await place(sam, secret, g);
    const missing = await place(sam, randomUUID(), g);
    expect([hidden.status, hidden.body]).toEqual([404, missing.body]);
    await ok(
      admin.request("POST", `/api/v1/channels/${secret}/members`, { kind: "user", id: samId }),
    );
    expect(await chatsIn(sam, g)).toEqual([secret, open]);
  });

  it("another member, an admin and another organization can neither see nor change a group", async () => {
    const g = await group(sam, "Mine", { conversationId: open });
    for (const other of [alex, admin, eve]) {
      expect((await state(other)).groups).toEqual([]);
      expect((await change(other, g, { name: "Taken" })).status).toBe(404);
      expect((await other.request("DELETE", `/api/v1/me/sidebar/groups/${g}`)).status).toBe(404);
      expect((await place(other, open, g)).status).toBe(404);
      await ok(place(other, open, null)); // clears only their own place
    }
    expect((await state(sam)).groups).toMatchObject([{ name: "Mine", conversationIds: [open] }]);
    expect((await place(eve, open, await group(eve, "Theirs"))).status).toBe(404);
  });

  it("stops at the caps, also when two devices write at once", async () => {
    await su.query(
      `insert into app.sidebar_groups (organization_id, user_id, area, name, position)
       select $1, $2, 'chats', 'G' || n, n from generate_series(1, $3) n`,
      [orgId, samId, SIDEBAR_GROUPS_MAX - 1],
    );
    const both = await Promise.all([
      create(sam, { area: "chats", name: "x" }),
      create(sam, { area: "chats", name: "y" }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(codeOf(await create(sam, { area: "chats", name: "z" }))).toBe("too_many_groups");

    const full = (await state(sam)).groups[0].id;
    await su.query(
      `with c as (insert into app.conversations (organization_id, kind, name, slug, visibility)
         select $1, 'channel', 'bulk-' || n, 'bulk-' || n, 'public' from generate_series(1, $4) n returning id)
       insert into app.sidebar_group_items (organization_id, user_id, conversation_id, group_id)
       select $1, $2, id, $3 from c`,
      [orgId, samId, full, SIDEBAR_GROUP_ITEMS_MAX],
    );
    expect(codeOf(await place(sam, open, full))).toBe("group_full");
  });
});

describe("the chats of a group, by id", () => {
  it("the agent list answers only the asked chats of that agent, pinned or not", async () => {
    await ok(sam.request("PATCH", `/api/v1/agent-chats/${samBotDm}`, { pinned: true }));
    const chat = (await ok(sam.request("POST", `/api/v1/agents/${samBot}/chats`, { body: "Hello" }))).chat.id;
    const by = (as: TestClient, agent: string, ids: string[]) =>
      as.request("GET", `/api/v1/agents/${agent}/chats?ids=${ids.join(",")}`);
    const got = await ok(by(sam, samBot, [samBotDm, open]));
    expect(got).toMatchObject({ pinned: [], chats: [{ id: samBotDm }], nextCursor: null });
    expect(((await ok(by(sam, samBot, [samBotDm, chat]))).chats as Json[]).map((c) => c.id).sort()).toEqual(
      [samBotDm, chat].sort(),
    );
    expect((await ok(by(alex, alexBot, [samBotDm]))).chats).toEqual([]);
    expect((await by(alex, samBot, [samBotDm])).status).toBe(404);
    expect((await by(sam, samBot, ["nope"])).status).toBe(400);
  });

  it("the AI chat list answers only the asked chats the caller can read", async () => {
    const by = (as: TestClient, ids: string[]) =>
      ok(as.request("GET", `/api/v1/ai-chats?scope=all&ids=${ids.join(",")}`));
    expect((await by(sam, [aiChat, open])).chats).toMatchObject([{ id: aiChat }]);
    expect((await by(sam, [open])).chats).toEqual([]);
    for (const other of [alex, admin, eve]) expect((await by(other, [aiChat])).chats).toEqual([]);
  });
});
