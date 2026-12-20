import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeCellPlugin } from "../../../../../e2e/support/fake-cell-plugin";
import type { FakeModelRequest } from "../../../../../infra/fake-model/server.mjs";
import { finishFixtureTurns, TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { type AiStack, startAiStack } from "../../testing-ai";
import { parseAgentChatTitle, titleAgentChat } from "../ai-chat";
import { createModelGateway } from "../model-gateway";

/**
 * 07.23-17 (D-04, AGS-03; ADR-0018): automatic titles and emoji of person-started agent chats. After the first exchange
 * (the agent's first reply lands while `title_source = 'pending'`), one small-model call on the OWNER's model through
 * ai-chat's one-shot door answers `<emoji-key> <title>`; one conditional update (`… where title_source = 'pending'`)
 * stores it, one `agent_chat_title` usage record bills the owner, and `agent_chat.updated` reaches `user:<owner>`. No
 * usable model or a failed call leaves the heuristic title and the origin emoji (`auto`, never stuck in `pending`).
 * Real PostgreSQL + Redis, the in-process fake model as the organization's Anthropic key (never a real provider).
 *
 * Cast: Víctor (admin), Sam (owner of the personal agent B).
 */

const CELL_TOKEN = "ocw-test-cell-token-agent-chat-titles-0123456789";
const SMALL = "claude-haiku-4-5";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: AiStack;
let su: pg.Client;
let plugin: FakeCellPlugin;
let admin: TestClient;
let sam: TestClient;
let orgId: string;
let samId: string;
let botB: string;
let dmB: string;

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

/** Sam starts a chat with B by its first message; answers the chat id. */
async function newChat(body: string): Promise<string> {
  await su.query("delete from app.agent_usage_daily");
  return (await ok(sam.request("POST", `/api/v1/agents/${botB}/chats`, { body }))).chat.id as string;
}

/** Sam posts `body` in `conversationId`. */
async function post(conversationId: string, body: string): Promise<string> {
  await finishFixtureTurns(stack, su, conversationId);
  await su.query("delete from app.agent_usage_daily");
  return (await ok(sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body })))
    .id as string;
}

/** The newest top-level message Sam wrote in `conversationId`. */
const lastOwnMessage = async (conversationId: string) =>
  (
    await su.query(
      `select id from app.messages where conversation_id = $1 and thread_id is null and author_kind = 'user'
       order by seq desc limit 1`,
      [conversationId],
    )
  ).rows[0].id as string;

/** B answers the mention of `messageId` through the Agent Channel API, as OpenClaw does. */
async function botReplies(messageId: string, text: string): Promise<string> {
  const rows = (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${orgId}`, messageId],
    )
  ).rows as Array<{ payload: Json }>;
  expect(rows).toHaveLength(1);
  const mention = rows[0]?.payload as Json;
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

const chatRow = async (id: string) =>
  (
    await su.query(
      "select title, title_source, emoji, origin_kind from app.agent_chats where conversation_id = $1",
      [id],
    )
  ).rows[0] as { title: string; title_source: string; emoji: string; origin_kind: string };

const titleUsage = async (id: string) =>
  (
    await su.query("select * from app.ai_usage_records where subject_id = $1 and kind = 'agent_chat_title'", [
      id,
    ])
  ).rows as Json[];

const chatUpdates = async (id: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent_chat.updated' order by seq",
      [`user:${samId}`],
    )
  ).rows.filter((r) => (r.payload as Json).conversationId === id).length;

/** Model requests of the agent chat titler (its instructions ask for an emoji key) that carry `needle`. */
const isAgentTitle = (r: FakeModelRequest) => JSON.stringify(r.body ?? {}).includes("emoji key");
const titleRequests = (needle: string) =>
  stack.fake.requests().filter((r) => isAgentTitle(r) && JSON.stringify(r.body).includes(needle));

async function waitFor<T>(read: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (pred(v)) return v;
    if (Date.now() > until) throw new Error(`timed out: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  stack = await startAiStack({
    // No mock model: Sam's models are the organization's Anthropic key, served by the fake (so they can be switched off).
    env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "", OCW_AI_TITLE_TIMEOUT_MS: "10000" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  plugin = new FakeCellPlugin({ apiUrl: stack.baseUrl, token: CELL_TOKEN });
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
  await ok(
    admin.request("POST", "/api/v1/model-providers", {
      provider: "anthropic",
      apiKey: "sk-ant-agent-titles-SECRET-0123456789-t1Ab",
      baseUrl: stack.fake.baseUrl,
      allowedModels: ["claude-sonnet-5-5", SMALL],
    }),
  );
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee");
  const created = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  botB = created.agent.id;
  dmB = created.dmId;
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("parseAgentChatTitle (the model's one line)", () => {
  it("a key from the closed list, then the title in the ADR-0014 shape; a glyph or a label is no key", () => {
    expect(parseAgentChatTitle("rocket Q1 launch plan")).toEqual({
      emoji: "rocket",
      title: "Q1 launch plan",
    });
    expect(parseAgentChatTitle("🚀 Q1 launch plan")).toEqual({ emoji: null, title: "Q1 launch plan" });
    expect(parseAgentChatTitle("Title: Supplier contract review")).toEqual({
      emoji: null,
      title: "Supplier contract review",
    });
    expect(parseAgentChatTitle("Money: quarterly budget review")).toEqual({
      emoji: "money",
      title: "Quarterly budget review",
    });
  });

  it("an overlong answer is cut to 5 words / 32 characters; empty or one word is null", () => {
    const long = parseAgentChatTitle(
      "chart one two three four five six seven eight nine ten eleven twelve words here",
    );
    expect(long?.emoji).toBe("chart");
    expect(long?.title.split(" ").length).toBeLessThanOrEqual(5);
    expect(long?.title.length).toBeLessThanOrEqual(32);
    expect(parseAgentChatTitle("")).toBeNull();
    expect(parseAgentChatTitle("   \n ")).toBeNull();
    expect(parseAgentChatTitle("rocket")).toBeNull();
  });
});

describe("Task 1: after the first exchange a person's chat names itself on the owner's model (D-04)", () => {
  it("TRACER: title and emoji from the small model, metered once to the owner, announced on user:<owner>", async () => {
    const chatId = await newChat("Plan the Q1 launch with the team");
    expect(await chatRow(chatId)).toMatchObject({
      title_source: "pending",
      emoji: "chat",
      origin_kind: "human",
    });
    const before = await chatUpdates(chatId);

    await botReplies(await lastOwnMessage(chatId), "Happy to help: here is a first plan for the launch.");
    const row = await waitFor(
      () => chatRow(chatId),
      (r) => r.title_source === "auto",
    );
    expect(row).toMatchObject({ title: "Plan the Q1", emoji: "rocket", title_source: "auto" });

    const usage = await titleUsage(chatId);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      kind: "agent_chat_title",
      subject_id: chatId,
      requester_user_id: samId,
      generation_id: null,
      conversation_id: null,
      backend: "org_key",
      provider: "anthropic",
      model_id: SMALL,
    });
    const [req] = titleRequests("Plan the Q1 launch with the team");
    expect(req?.body?.model).toBe(SMALL);
    // The reply's touch and the title: exactly two list updates after the chat was created.
    await waitFor(
      () => chatUpdates(chatId),
      (n) => n >= before + 2,
    );
    await sleep(300);
    expect(await chatUpdates(chatId)).toBe(before + 2);
    const list = await ok(sam.request("GET", `/api/v1/agents/${botB}/chats`));
    expect([...list.pinned, ...list.chats].find((c: Json) => c.id === chatId)).toMatchObject({
      title: "Plan the Q1",
      emoji: "rocket",
      titleSource: "auto",
    });

    // A second exchange titles nothing again: still one call and one usage record.
    const second = await post(chatId, "And the budget for it?");
    await botReplies(second, "About 20k.");
    await sleep(1_000);
    expect(titleRequests("Plan the Q1 launch with the team")).toHaveLength(1);
    expect(await titleUsage(chatId)).toHaveLength(1);
    expect(await chatRow(chatId)).toMatchObject({ title: "Plan the Q1", emoji: "rocket" });
  }, 60_000);

  it("`[[title-emoji:money]]` picks the money key; an unknown key gets the origin default emoji", async () => {
    const money = await newChat("Budget review [[title-emoji:money]] for marketing");
    await botReplies(await lastOwnMessage(money), "Sure.");
    expect(
      await waitFor(
        () => chatRow(money),
        (r) => r.title_source === "auto",
      ),
    ).toMatchObject({ emoji: "money", title: "Budget review for" });

    const pig = await newChat("Hi [[title:pig Quarterly numbers review]] there");
    await botReplies(await lastOwnMessage(pig), "Sure.");
    expect(
      await waitFor(
        () => chatRow(pig),
        (r) => r.title_source === "auto",
      ),
    ).toMatchObject({ emoji: "chat", title: "Pig Quarterly numbers review" });
    expect(await titleUsage(pig)).toHaveLength(1);
  }, 60_000);

  it("the owner's rename while the title call runs wins; the answered call is still metered once", async () => {
    // `[[slow]]` makes the fake model answer the title after about 4 s.
    const chatId = await newChat("Draft the hiring plan for Q3 [[slow]]");
    await botReplies(await lastOwnMessage(chatId), "On it.");
    await ok(sam.request("PATCH", `/api/v1/agent-chats/${chatId}`, { title: "My own title" }));
    await waitFor(
      () => titleUsage(chatId),
      (u) => u.length === 1,
    );
    await sleep(300);
    expect(await chatRow(chatId)).toMatchObject({
      title: "My own title",
      title_source: "user",
      emoji: "chat",
    });
  }, 60_000);

  it("the agent's DM (its first chat) is never titled", async () => {
    const msg = await post(dmB, "Plan the offsite agenda");
    await botReplies(msg, "Sure.");
    await sleep(1_000);
    expect(titleRequests("Plan the offsite agenda")).toHaveLength(0);
    expect(await chatRow(dmB)).toMatchObject({ title: "First chat", title_source: "auto" });
  }, 30_000);

  it("no usable model: the heuristic title and the origin emoji, `auto`, no usage, a log line with a code and ids only", async () => {
    await ok(
      admin.request("PUT", "/api/v1/ai-chat/policy", { orgKeysEnabled: false, chatgptPlanEnabled: false }),
    );
    try {
      const chatId = await newChat("Summarize the supplier contract terms please");
      const heuristic = (await chatRow(chatId)).title;
      await botReplies(await lastOwnMessage(chatId), "Here is the summary.");
      const row = await waitFor(
        () => chatRow(chatId),
        (r) => r.title_source === "auto",
      );
      expect(row).toMatchObject({ title: heuristic, emoji: "chat" });
      expect(await titleUsage(chatId)).toHaveLength(0);
      expect(titleRequests("Summarize the supplier contract")).toHaveLength(0);
      const lines = stack.logs.filter((l) => l.includes(chatId) && l.includes("agent chat title"));
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.some((l) => l.includes('"code":"no_model"'))).toBe(true);
      expect(lines.join("\n")).not.toContain("supplier contract");
    } finally {
      await ok(
        admin.request("PUT", "/api/v1/ai-chat/policy", { orgKeysEnabled: true, chatgptPlanEnabled: true }),
      );
    }
  }, 60_000);
});

describe("Task 2: titling is private to the chat, bounded, metered once (T-07.23-17-01, -04)", () => {
  it("the prompt holds only this chat's first person message and first reply, each cut to the title limit", async () => {
    // Another chat whose text must never reach this chat's title call.
    const other = await newChat("Zebra secret roadmap for the other chat");
    await botReplies(await lastOwnMessage(other), "Zebra reply text.");
    await waitFor(
      () => chatRow(other),
      (r) => r.title_source === "auto",
    );

    const tail = "TAILMARKER";
    const first = `Prepare the vendor onboarding checklist ${"x".repeat(4_100)} ${tail}`;
    const chatId = await newChat(first);
    await botReplies(await lastOwnMessage(chatId), "First reply from the agent: OKAPI.");
    await waitFor(
      () => chatRow(chatId),
      (r) => r.title_source === "auto",
    );
    const reqs = titleRequests("Prepare the vendor onboarding checklist");
    expect(reqs).toHaveLength(1);
    const body = JSON.stringify(reqs[0]?.body);
    expect(body).toContain("OKAPI");
    expect(body).not.toContain(tail);
    expect(body).not.toContain("Zebra");
    expect(body).not.toContain("Plan the Q1 launch");
    expect(await chatRow(chatId)).toMatchObject({ title: "Prepare the vendor", emoji: "rocket" });
  }, 60_000);

  it("two titling runs racing on one pending chat: one usage record and one final title", async () => {
    const chatId = await newChat("Organize the team retro notes");
    // The agent's reply planted directly, so no titling run was scheduled: the test starts both.
    const bumped = await su.query(
      "update app.streams set last_seq = last_seq + 1 where id = $1 returning last_seq",
      [`conv:${chatId}`],
    );
    await su.query(
      `insert into app.messages (organization_id, conversation_id, seq, author_kind, author_id, body)
       values ($1, $2, $3, 'agent', $4, 'Here are the retro notes.')`,
      [orgId, chatId, Number(bumped.rows[0].last_seq), botB],
    );
    expect((await chatRow(chatId)).title_source).toBe("pending");
    const core = stack.built.core;
    const gateway = createModelGateway(core);
    const ids = { organizationId: orgId, conversationId: chatId };
    const outcomes = await Promise.all([
      titleAgentChat(core, gateway, ids),
      titleAgentChat(core, gateway, ids),
    ]);
    expect(outcomes.sort()).toEqual(["skipped", "titled"]);
    expect(titleRequests("Organize the team retro notes")).toHaveLength(1);
    expect(await titleUsage(chatId)).toHaveLength(1);
    expect(await chatRow(chatId)).toMatchObject({
      title: "Organize the team",
      emoji: "rocket",
      title_source: "auto",
    });
    // A third run finds nothing pending.
    expect(await titleAgentChat(core, gateway, ids)).toBe("skipped");
    expect(await titleUsage(chatId)).toHaveLength(1);
  }, 60_000);

  it("the owner's usage report lists agent chat titles under the small model's titles row", async () => {
    const report = await ok(sam.request("GET", "/api/v1/me/ai-usage/report?days=1"));
    const titles = (report.rows as Json[]).find((r) => r.key === `org_key:anthropic/${SMALL} · titles`);
    expect(titles).toMatchObject({ kind: "title", generations: 0 });
    expect(titles?.inputTokens).toBeGreaterThan(0);
    expect(report.totals.generations).toBe(0);
    const byUser = await ok(admin.request("GET", "/api/v1/ai-usage/report?days=1&groupBy=user"));
    expect((byUser.rows as Json[]).find((r) => r.key === samId)?.inputTokens).toBeGreaterThan(0);
  }, 30_000);
});
