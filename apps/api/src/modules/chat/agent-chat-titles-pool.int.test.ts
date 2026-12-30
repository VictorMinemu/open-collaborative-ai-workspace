import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FakeModelRequest } from "../../../../../infra/fake-model/server.mjs";
import { clearCellCaps, recordCellCaps } from "../../lib/cell-caps";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { type ModelProxyStack, startModelProxyStack } from "../../testing-model-proxy";
import { serverChatgptAccessToken } from "../account-pool";
import { judgeStart, titleAgentChat } from "../ai-chat";
import { createModelGateway } from "../model-gateway";
import { FIRST_CHAT_TITLE, heuristicChatTitle } from "./agent-chats";

/**
 * ADR-0114: an agent chat's title and emoji on the organization's subscription account pool when the owner has no
 * usable model of their own (no organization key, no ChatGPT plan). Real PostgreSQL + Redis, the fake Sign in with
 * ChatGPT issuer (server-held `server_chatgpt` accounts) and the fake OpenAI upstream the model proxy uses (never a
 * real provider).
 *
 * Cast: Víctor (admin, signs the pool accounts in), Sam (owner of the personal agent B, no model of his own).
 */

const CELL_TOKEN = "ocw-test-cell-token-agent-chat-titles-pool-0123";
const LUNA = "gpt-5.6-luna";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: ModelProxyStack;
let su: pg.Client;
let victor: TestClient;
let sam: TestClient;
let orgA = "";
let orgB = "";
let samId = "";
let botB = "";
/** Every access token this file saw (scanned against the logs at the end). */
const SEEN: string[] = [];

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

/** Víctor signs a ChatGPT account in for the pool through the server, end to end; its pool account id. */
async function signIn(label: string): Promise<string> {
  const started = await ok(victor.request("POST", "/api/v1/account-pool/chatgpt/server-sign-ins", {}));
  const res = await fetch(started.authorizeUrl as string, { redirect: "manual" });
  const account = await ok(
    victor.request("POST", "/api/v1/account-pool/chatgpt/server-sign-ins/complete", {
      flowId: started.flowId,
      redirectUrl: res.headers.get("location") ?? "",
      label,
    }),
  );
  return account.id as string;
}

async function accessTokenOf(id: string): Promise<string> {
  const token = await serverChatgptAccessToken(stack.built.core, { organizationId: orgA, accountId: id });
  SEEN.push(token);
  return token;
}

const accountRow = async (id: string) =>
  (
    await su.query(
      "select cooldown_until, limit_reason, credential_state, last_used_at from app.account_pool_accounts where id = $1",
      [id],
    )
  ).rows[0] as Json;

/** The next message seq of a conversation's stream (created on first use), as chat's writers take it. */
async function nextSeq(conversationId: string): Promise<number> {
  const bumped = await su.query(
    `insert into app.streams (id, organization_id, last_seq) values ($1, $2, 1)
     on conflict (id) do update set last_seq = app.streams.last_seq + 1 returning last_seq`,
    [`conv:${conversationId}`, orgA],
  );
  return Number(bumped.rows[0].last_seq);
}

/** A pending person-started chat of Sam with B, planted directly, so the test drives `titleAgentChat` itself. */
async function plantPendingChat(body: string, title = "Planted"): Promise<string> {
  const id = randomUUID();
  await su.query(
    `insert into app.conversations (id, organization_id, kind, visibility, layout, created_by)
     values ($1, $2, 'agent_chat', 'private', 'text', $3)`,
    [id, orgA, samId],
  );
  await su.query(
    `insert into app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source, emoji, origin_kind)
     values ($1, $2, $3, $4, $5, 'pending', 'chat', 'human')`,
    [id, orgA, botB, samId, title],
  );
  await su.query(
    `insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role)
     values ($1, $2, 'user', $3, 'owner'), ($1, $2, 'agent', $4, 'member')`,
    [id, orgA, samId, botB],
  );
  await su.query(
    `insert into app.messages (organization_id, conversation_id, seq, author_kind, author_id, body)
     values ($1, $2, $3, 'user', $4, $5)`,
    [orgA, id, await nextSeq(id), samId, body],
  );
  return id;
}

const chatRow = async (id: string) =>
  (await su.query("select title, title_source, emoji from app.agent_chats where conversation_id = $1", [id]))
    .rows[0] as { title: string; title_source: string; emoji: string };

const titleUsage = async (id: string) =>
  (
    await su.query("select * from app.ai_usage_records where subject_id = $1 and kind = 'agent_chat_title'", [
      id,
    ])
  ).rows as Json[];

const isAgentTitle = (r: FakeModelRequest) =>
  r.kind === "responses" && JSON.stringify(r.body ?? {}).includes("emoji key");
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

const run = (conversationId: string, organizationId = orgA) =>
  titleAgentChat(stack.built.core, createModelGateway(stack.built.core), { organizationId, conversationId });

let poolA = "";
/** A chat that could not be named before the pool had an account. */
let later = "";
let poolB = "";

beforeAll(async () => {
  stack = await startModelProxyStack({
    // No mock model and no organization key: Sam has no model of his own.
    env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "", OCW_AI_TITLE_TIMEOUT_MS: "10000" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  const setup = await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgA = setup.organization.id;
  const inv = await ok(
    victor.request("POST", "/api/v1/invitations", { email: "sam@example.test", role: "developer" }),
  );
  sam = new TestClient(stack.baseUrl);
  const acc = await ok(
    sam.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
      name: "Sam Lee",
      password: "another-long-password",
    }),
  );
  samId = acc.user.id as string;
  // The bots' provider (a personal agent needs one), never usable by Sam's AI chats or titles: organization keys are
  // off for them, and Sam connects no ChatGPT plan. Only the pool is left.
  await ok(
    victor.request("POST", "/api/v1/model-providers", {
      provider: "anthropic",
      apiKey: "sk-ant-pool-titles-SECRET-0123456789-t1Ab",
      baseUrl: stack.fake.baseUrl,
      allowedModels: ["claude-sonnet-5-5"],
    }),
  );
  await ok(victor.request("PUT", "/api/v1/ai-chat/policy", { orgKeysEnabled: false }));
  botB = (await ok(sam.request("POST", "/api/v1/agents/personal", {}))).agent.id as string;
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
}, 180_000);

beforeEach(async () => {
  await stack.upstream.reset();
  await su.query("update app.account_pool_accounts set cooldown_until = null, limit_reason = null");
});

afterAll(async () => {
  const logs = stack?.logs.join("\n") ?? "";
  for (const secret of SEEN) expect(logs).not.toContain(secret);
  await su?.end();
  await stack?.stop();
});

/** ADR-0181: the separate model that reads a person's words, on the same models as titles. */
const judge = (text: string, messageId = randomUUID()) =>
  judgeStart(stack.built.core, createModelGateway(stack.built.core), {
    organizationId: orgA,
    userId: samId,
    messageId,
    actionHash: "a".repeat(64),
    input: {
      person: [{ how: "wrote", text }],
      card: "none",
      untrusted: {
        shown_to_person: [],
        proposed: { project: "billing", device: "Mac", runtime: "Codex", order: "Fix the total" },
        other_projects: [],
      },
    },
  });

it("ADR-0181: no model at all checks nothing, so the card decides", async () => {
  expect(await judge("lánzala [[check:clear]]")).toEqual(["unchecked"]);
  expect(await su.query("select 1 from app.usage_attempts where producer = 'start_check'")).toMatchObject({
    rowCount: 0,
  });
});

describe("ADR-0114: agent chat titles on the subscription pool", () => {
  it("(d) no pool account: the heuristic title and the origin emoji, `auto`, no usage, no model request", async () => {
    const chatId = await plantPendingChat("Summarize the supplier contract terms please");
    expect(await run(chatId)).toBe("fallback");
    expect(await chatRow(chatId)).toMatchObject({ title: "Planted", title_source: "auto", emoji: "chat" });
    expect(await titleUsage(chatId)).toHaveLength(0);
    expect(titleRequests("Summarize the supplier contract")).toHaveLength(0);
  }, 30_000);

  describe("ADR-0156: with neither, the agent's own cell; and a title is owed until a model answers", () => {
    const caps = () => stack.built.core.bus.pub;
    const online = () => recordCellCaps(caps(), orgA, "cell-1", { titles: 1 });
    const offline = () => clearCellCaps(caps(), orgA, "cell-1");
    const again = (conversationId: string) =>
      titleAgentChat(
        stack.built.core,
        createModelGateway(stack.built.core),
        { organizationId: orgA, conversationId },
        { sweep: true },
      );
    const owed = async (id: string) =>
      (
        await su.query(
          `select title_attempts as attempts, title_retry_at is not null as owed,
             title_retry_at > now() + interval '5 minutes' as later,
             title_retry_at > now() + interval '30 minutes' as patient from app.agent_chats where conversation_id = $1`,
          [id],
        )
      ).rows[0] as Json;
    const due = async () => {
      const app = await stack.built.core.db.pool.query("select * from app.owed_agent_chat_titles(200)");
      return app.rows.map((r: Json) => r.conversation_id as string);
    };
    const makeDue = (id: string) =>
      su.query("update app.agent_chats set title_retry_at = now() where conversation_id = $1", [id]);
    const requests = async (id: string) =>
      (
        await su.query(
          `select payload from app.stream_events where type = 'agent.chat_title.v1'
             and payload->>'conversationId' = $1 order by seq`,
          [id],
        )
      ).rows.map((r) => r.payload as Json);
    const answer = async (requestId: string, body: Json, token = CELL_TOKEN) => {
      const res = await fetch(`${stack.baseUrl}/agent-channel/v1/chat-titles/${requestId}/result`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.status;
    };
    beforeAll(async () => {
      await su.query("update app.agents set status = 'ready' where id = $1", [botB]);
    });
    afterAll(offline);

    it("the bot's own model names the chat, metered as the bot's, and only the open request is taken", async () => {
      await online();
      const id = await plantPendingChat("Compare the supplier contracts", FIRST_CHAT_TITLE);
      expect(await run(id)).toBe("asked");
      // Meanwhile the chat already has a decent name.
      expect(await chatRow(id)).toMatchObject({
        title: heuristicChatTitle("Compare the supplier contracts"),
        title_source: "auto",
      });
      // The cell may have others to name first.
      expect(await owed(id)).toMatchObject({ attempts: 1, owed: true, patient: true });
      const [asked, ...more] = await requests(id);
      expect(more).toEqual([]);
      expect(asked).toMatchObject({ conversationId: id, agentId: botB });
      expect(asked?.prompt).toContain("Compare the supplier contracts");
      expect(titleRequests("Compare the supplier contracts")).toHaveLength(0);

      const usage = {
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
        inputTokens: 100,
        outputTokens: 5,
        cachedInputTokens: 0,
        reasoningTokens: 0,
      };
      const body = { conversationId: id, agentId: botB, text: "handshake Supplier contract review", usage };
      expect(await answer(asked?.requestId, body, "wrong")).toBe(401);
      expect(await answer(randomUUID(), body)).toBe(404);
      expect(await answer(asked?.requestId, { ...body, agentId: randomUUID() })).toBe(404);
      expect(await answer(asked?.requestId, { ...body, conversationId: randomUUID() })).toBe(404);
      expect((await chatRow(id)).title).toBe(heuristicChatTitle("Compare the supplier contracts"));

      expect(await answer(asked?.requestId, body)).toBe(200);
      expect((await chatRow(id)).title).toBe("Supplier contract review");
      expect((await owed(id)).owed).toBe(false);
      // The same answer again changes and bills nothing.
      expect(await answer(asked?.requestId, { ...body, text: "chat Something else" })).toBe(200);
      expect((await chatRow(id)).title).toBe("Supplier contract review");
      const billed = await titleUsage(asked?.requestId);
      expect(billed).toHaveLength(1);
      expect(billed[0]).toMatchObject({
        backend: "org_key",
        provider: "anthropic",
        conversation_id: id,
        requester_user_id: samId,
        input_tokens: 100,
      });
    }, 30_000);

    it("the owner's name wins over an answer that comes later", async () => {
      await online();
      const id = await plantPendingChat("Review the insurance policy");
      expect(await run(id)).toBe("asked");
      const [asked] = await requests(id);
      await ok(sam.request("PATCH", `/api/v1/agent-chats/${id}`, { title: "My insurance" }));
      expect(
        await answer(asked?.requestId, { conversationId: id, agentId: botB, text: "chat Policy review" }),
      ).toBe(200);
      expect(await chatRow(id)).toMatchObject({ title: "My insurance", title_source: "user" });
      expect(await again(id)).toBe("skipped");
    }, 30_000);

    it("three answers without a title are enough; an old answer never counts for a new request", async () => {
      await online();
      const text = "Organize the office move";
      const id = await plantPendingChat(text, heuristicChatTitle(text));
      expect(await run(id)).toBe("asked");
      for (const attempt of [1, 2, 3]) {
        const asked = (await requests(id)).at(-1);
        expect(await owed(id)).toMatchObject({ attempts: attempt, owed: true });
        expect(await answer(asked?.requestId, { conversationId: id, agentId: botB, text: null })).toBe(200);
        if (attempt === 3) break;
        expect(await owed(id)).toMatchObject({ owed: true, later: true, patient: false });
        await makeDue(id);
        expect(await due()).toContain(id);
        expect(await again(id)).toBe("asked");
        expect(await answer(asked?.requestId, { conversationId: id, agentId: botB, text: "chat Late" })).toBe(
          404,
        );
      }
      expect(await owed(id)).toMatchObject({ attempts: 3, owed: false });
      expect(await again(id)).toBe("skipped");
      expect(await requests(id)).toHaveLength(3);
      expect((await chatRow(id)).title).toBe(heuristicChatTitle(text));
    }, 30_000);

    it("with nobody to ask it stays owed without using up its tries, and is named when a cell can", async () => {
      await offline();
      const text = "Prepare the board meeting";
      const id = await plantPendingChat(text, heuristicChatTitle(text));
      expect(await run(id)).toBe("fallback");
      expect(await owed(id)).toMatchObject({ attempts: 0, owed: true, later: true });
      expect(await due()).not.toContain(id);
      await makeDue(id);
      expect(await again(id)).toBe("fallback");
      expect(await owed(id)).toMatchObject({ attempts: 0, owed: true, later: true });
      await online();
      await makeDue(id);
      expect(await again(id)).toBe("asked");
      // A title a model gave before titles were owed is never asked again.
      const old = await plantPendingChat("Translate the brochure", "Brochure in French");
      await su.query(
        "update app.agent_chats set title_source = 'auto', title_retry_at = now() where conversation_id = $1",
        [old],
      );
      expect(await again(old)).toBe("skipped");
      expect(await chatRow(old)).toMatchObject({ title: "Brochure in French" });
      expect((await owed(old)).owed).toBe(false);
    }, 30_000);

    it("a chat left on the rule's name is named once the pool has a model", async () => {
      await offline();
      const text = "Rewrite the welcome email";
      later = await plantPendingChat(text, heuristicChatTitle(text));
      expect(await run(later)).toBe("fallback");
    }, 30_000);
  });

  it("(a) only a pool account: title + emoji from the closed list on the cheapest listed model, one pool usage record for the owner", async () => {
    poolA = await signIn("Pool A");
    SEEN.push(await accessTokenOf(poolA));
    // The real path: Sam's first message schedules the titler (no org key, no plan of his own).
    const chatId = (
      await ok(
        sam.request("POST", `/api/v1/agents/${botB}/chats`, { body: "Plan the Q1 launch with the team" }),
      )
    ).chat.id as string;
    const row = await waitFor(
      () => chatRow(chatId),
      (r) => r.title_source === "auto",
    );
    expect(row).toMatchObject({ title: "Plan the Q1", emoji: "rocket", title_source: "auto" });
    const reqs = titleRequests("Plan the Q1 launch with the team");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.body?.model).toBe(LUNA);
    // The pool account's own token, server-side only.
    expect(reqs[0]?.headers.authorization).toBe(`Bearer ${await accessTokenOf(poolA)}`);
    const usage = await titleUsage(chatId);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      kind: "agent_chat_title",
      subject_id: chatId,
      requester_user_id: samId,
      backend: "pool_chatgpt",
      provider: "openai",
      model_id: LUNA,
      pool_account_id: poolA,
      cost_micros_usd: null,
    });
    expect(Number(usage[0]?.input_tokens)).toBeGreaterThan(0);
  }, 60_000);

  it("ADR-0156: the chat that waited for a model gets its title on the next pass", async () => {
    await su.query("update app.agent_chats set title_retry_at = now() where conversation_id = $1", [later]);
    const gateway = createModelGateway(stack.built.core);
    const ids = { organizationId: orgA, conversationId: later };
    expect(await titleAgentChat(stack.built.core, gateway, ids, { sweep: true })).toBe("titled");
    expect(await chatRow(later)).toMatchObject({ title: "Rewrite the welcome", emoji: "rocket" });
    expect(await titleUsage(later)).toHaveLength(1);
  }, 30_000);

  it("(b) a plan limit cools that account and the title fails over once to the next account", async () => {
    poolB = await signIn("Pool B");
    await stack.upstream.setBehaviour("openai", await accessTokenOf(poolA), "limit_429", 1);
    const chatId = await plantPendingChat("Draft the hiring plan for Q3");
    expect(await run(chatId)).toBe("titled");
    expect(await chatRow(chatId)).toMatchObject({ title: "Draft the hiring", emoji: "rocket" });
    expect(titleRequests("Draft the hiring plan for Q3")).toHaveLength(2);
    const a = await accountRow(poolA);
    expect(a.limit_reason).toBe("usage_limit");
    expect(new Date(a.cooldown_until).getTime()).toBeGreaterThan(Date.now());
    expect((await accountRow(poolB)).cooldown_until).toBeNull();
    const usage = await titleUsage(chatId);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ backend: "pool_chatgpt", pool_account_id: poolB });
    const audit = await su.query(
      "select actor_kind, metadata from app.audit_events where action = 'account_pool.limited' and resource_id = $1",
      [poolA],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ actor_kind: "system", metadata: { reason: "usage_limit" } });
  }, 60_000);

  it("(b) at most one failover: both accounts limited → the heuristic title, both cooled, two requests", async () => {
    await stack.upstream.setBehaviour("openai", await accessTokenOf(poolA), "limit_429", 1);
    await stack.upstream.setBehaviour("openai", await accessTokenOf(poolB), "limit_429", 1);
    const chatId = await plantPendingChat("Organize the team retro notes");
    expect(await run(chatId)).toBe("fallback");
    expect(await chatRow(chatId)).toMatchObject({ title: "Planted", title_source: "auto", emoji: "chat" });
    expect(titleRequests("Organize the team retro notes")).toHaveLength(2);
    expect((await accountRow(poolA)).limit_reason).toBe("usage_limit");
    expect((await accountRow(poolB)).limit_reason).toBe("usage_limit");
  }, 60_000);

  it("(c) another organization's pool is never used: a run for another organization picks and calls nothing", async () => {
    const before = [(await accountRow(poolA)).last_used_at, (await accountRow(poolB)).last_used_at];
    const gateway = createModelGateway(stack.built.core);
    const other = await gateway.resolvePoolUtility(orgB);
    expect(other).toMatchObject({ ok: false, code: "no_pool_account" });
    const chatId = await plantPendingChat("Private salary notes for review");
    expect(await run(chatId, orgB)).toBe("skipped");
    expect(titleRequests("Private salary notes")).toHaveLength(0);
    expect([(await accountRow(poolA)).last_used_at, (await accountRow(poolB)).last_used_at]).toEqual(before);
    expect((await chatRow(chatId)).title_source).toBe("pending");
  }, 30_000);
});

it("ADR-0181: the pool answers for someone without a model, once per message, on the account that ran", async () => {
  const messageId = randomUUID();
  expect(await judge("lánzala [[check:clear]]", messageId)).toEqual([]);
  expect(await judge("lánzala [[check:clear]]", messageId)).toEqual(["unchecked"]);
  expect(await judge("no sé")).toEqual(["request"]);
  expect(await judge("lánzala, mi clave es sk-ant-api03-0123456789abcdefghijklmnop [[check:clear]]")).toEqual(
    ["unchecked"],
  );
  const { rows } = await su.query(
    "select backend, pool_account_id, cost_micros_usd from app.ai_usage_records where kind = 'start_check'",
  );
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row).toMatchObject({ backend: "pool_chatgpt", cost_micros_usd: null });
  expect([poolA, poolB]).toContain(rows[0].pool_account_id);
});
