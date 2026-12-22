import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FakeModelRequest } from "../../../../../infra/fake-model/server.mjs";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { type ModelProxyStack, startModelProxyStack } from "../../testing-model-proxy";
import { serverChatgptAccessToken } from "../account-pool";
import { titleAgentChat } from "../ai-chat";
import { createModelGateway } from "../model-gateway";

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
async function plantPendingChat(body: string): Promise<string> {
  const id = randomUUID();
  await su.query(
    `insert into app.conversations (id, organization_id, kind, visibility, layout, created_by)
     values ($1, $2, 'agent_chat', 'private', 'text', $3)`,
    [id, orgA, samId],
  );
  await su.query(
    `insert into app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source, emoji, origin_kind)
     values ($1, $2, $3, $4, 'Planted', 'pending', 'chat', 'human')`,
    [id, orgA, botB, samId],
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

describe("ADR-0114: agent chat titles on the subscription pool", () => {
  it("(d) no pool account: the heuristic title and the origin emoji, `auto`, no usage, no model request", async () => {
    const chatId = await plantPendingChat("Summarize the supplier contract terms please");
    expect(await run(chatId)).toBe("fallback");
    expect(await chatRow(chatId)).toMatchObject({ title: "Planted", title_source: "auto", emoji: "chat" });
    expect(await titleUsage(chatId)).toHaveLength(0);
    expect(titleRequests("Summarize the supplier contract")).toHaveLength(0);
  }, 30_000);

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
