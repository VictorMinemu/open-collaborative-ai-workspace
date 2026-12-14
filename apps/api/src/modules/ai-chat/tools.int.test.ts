import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { type AiStack, seedPlan, startAiStack, startSecondInstance, withoutTitles } from "../../testing-ai";
import { useTestWeb } from "../../testing-web";
import { invite } from "../../testing-workzone";

/**
 * Tools and instructions of AI chats (05-11, AICHAT-05/06, D-04). With Web enabled, the member's
 * ChatGPT plan gets the plan's hosted `web_search` tool; organization keys and the mock get the API-executed
 * workspace search function. Both can read through web_read. Every disabled state carries its
 * reason. Real PostgreSQL + Redis, the in-process fake (Responses API, chat completions, Anthropic, SearXNG).
 */

const site = useTestWeb();
let stack: AiStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let alex: TestClient;
let samId: string;
let alexId: string;

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const PLAN_MODEL = { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" } as const;
const MOCK_MODEL = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;
const SONNET = { backend: "org_key", provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;
const FAKE_KEY = "sk-ant-fake-05-11-not-secret";

const cid = () => `cm-${randomUUID()}`;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const createChat = (as: TestClient, body: string, extra: Json = {}) =>
  as.request("POST", "/api/v1/ai-chats", { clientMessageId: cid(), body, model: PLAN_MODEL, ...extra });
const send = (as: TestClient, chatId: string, body: string, extra: Json = {}) =>
  as.request("POST", `/api/v1/ai-chats/${chatId}/messages`, {
    clientMessageId: cid(),
    body,
    model: PLAN_MODEL,
    ...extra,
  });

const generation = async (id: string) =>
  (await su.query("select * from app.ai_generations where id = $1", [id])).rows[0] as Json;

async function settled(generationId: string, timeoutMs = 15_000): Promise<Json> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const g = await generation(generationId);
    if (g && g.status !== "running") return g;
    if (Date.now() > until) throw new Error(`generation ${generationId} still running`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const audit = async (action: string) =>
  (await su.query("select * from app.audit_events where action = $1 order by occurred_at", [action])).rows;

/** The chat's own model requests of one kind since `from` (auto titles left out). */
const requestsSince = (kind: "responses" | "openai" | "anthropic", from: number) =>
  withoutTitles(stack.fake.requests(kind)).slice(from);
const count = (kind: "responses" | "openai" | "anthropic") => withoutTitles(stack.fake.requests(kind)).length;

const toolTypes = (body: Json | null) => ((body?.tools ?? []) as Json[]).map((t) => t.type);
/** Offered tool names (OpenAI function tools and Anthropic tools). */
const toolNames = (body: Json | null) =>
  ((body?.tools ?? []) as Json[]).map((t) => t.function?.name ?? t.name ?? t.type);
const searchesSince = (from: number) => stack.fake.requests("search").slice(from);
const stateOf = (detail: Json, key: string) => (detail.tools as Json[]).find((t) => t.key === key);
const snapshot = (as: TestClient, chatId: string) => ok(as.request("GET", `/api/v1/ai-chats/${chatId}`));

beforeAll(async () => {
  stack = await startAiStack({ env: site.env() });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam Rivera", "standard"));
  ({ client: alex, userId: alexId } = await invite(
    stack,
    admin,
    "alex@example.test",
    "Alex Kim",
    "standard",
  ));
  await seedPlan(sam);
  await seedPlan(alex);
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("Web on a ChatGPT-plan model: the plan's hosted web search, with sources (D-04, AICHAT-06)", () => {
  let chatId: string;

  it("offers hosted search and the workspace reader and records the source domain", async () => {
    const before = count("responses");
    const created = await ok(createChat(sam, "news [[web ocw release]]", { tools: { web: true } }), 201);
    chatId = created.chat.id;
    const g = await settled(created.generation.id);
    expect(g.status).toBe("completed");
    const [req] = requestsSince("responses", before);
    expect(toolTypes(req?.body as Json)).toEqual(["web_search", "function"]);
    expect(toolNames(req?.body as Json)).toEqual(["web_search", "web_read"]);
    // The model is told it may search and must cite (its instructions travel as a developer item on the plan).
    expect(JSON.stringify(req?.body)).toContain("web search");
    expect(g.web_used).toBe(true);
    expect(g.source_domains).toEqual(["example.com"]);

    const snap = await snapshot(sam, chatId);
    const answer = (snap.messages as Json[]).at(-1);
    expect(answer?.generation).toMatchObject({ webUsed: true, sourceDomains: ["example.com"] });
    expect(answer?.body).toContain("https://example.com/ocw-fake/ocw-release");
    // Sticky per chat: the send's Web choice is the chat's setting now.
    expect(snap.chat.settings.tools).toEqual({ web: true });
    expect(stateOf(snap.chat, "web")).toMatchObject({ available: true, enabled: true, reason: null });

    const used = await audit("ai_generation.web_used");
    expect(used).toHaveLength(1);
    expect(used[0].metadata).toEqual({ generationId: g.id, domains: ["example.com"], searches: 1 });
    expect(used[0].user_id).toBe(samId);
  });

  it("Company Knowledge and MCP are present but never available; Skills is available and off (07.27-15, D-61)", async () => {
    const snap = await snapshot(sam, chatId);
    expect((snap.chat.tools as Json[]).map((t) => t.key)).toEqual([
      "web",
      "companyKnowledge",
      "mcp",
      "skills",
    ]);
    for (const key of ["companyKnowledge", "mcp"]) {
      expect(stateOf(snap.chat, key)).toMatchObject({
        available: false,
        enabled: false,
        reason: "not_available_yet",
      });
    }
    expect(stateOf(snap.chat, "skills")).toMatchObject({
      available: true,
      enabled: false,
      reason: null,
      shared: false,
    });
  });

  it("the setting stays on for the next send; a send with Web off sends no tools and turns it off", async () => {
    let before = count("responses");
    const sticky = await ok(send(sam, chatId, "again [[web ocw release]]"), 201);
    await settled(sticky.generation.id);
    expect(toolNames(requestsSince("responses", before)[0]?.body as Json)).toEqual([
      "web_search",
      "web_read",
    ]);

    before = count("responses");
    const off = await ok(send(sam, chatId, "no search [[web ocw release]]", { tools: { web: false } }), 201);
    const g = await settled(off.generation.id);
    const [req] = requestsSince("responses", before);
    expect(toolTypes(req?.body as Json)).toEqual([]);
    expect(g.web_used).toBe(false);
    expect(g.source_domains).toEqual([]);
    expect((await snapshot(sam, chatId)).chat.settings.tools).toEqual({ web: false });
  });

  it("a plan that refuses web_search fails the turn and marks that model as unable to search, for Sam only", async () => {
    const failed = await ok(
      send(sam, chatId, "hi [[plan:unsupported:web_search]]", { tools: { web: true } }),
      201,
    );
    const g = await settled(failed.generation.id);
    expect(g.status).toBe("failed");
    expect(g.error_code).toBe("unsupported_capability");
    expect(g.error_param).toBe("web_search");

    const mine = await ok(sam.request("GET", "/api/v1/ai-chat/models"));
    const astra = (mine.models as Json[]).find((m) => m.ref.modelId === "gpt-6-astra");
    const luna = (mine.models as Json[]).find((m) => m.ref.modelId === "gpt-5.6-luna");
    expect(astra?.caps.webSearch).toBe("none");
    expect(luna?.caps.webSearch).toBe("hosted");
    const theirs = await ok(alex.request("GET", "/api/v1/ai-chat/models"));
    expect((theirs.models as Json[]).find((m) => m.ref.modelId === "gpt-6-astra")?.caps.webSearch).toBe(
      "hosted",
    );

    // That model can't search on Sam's plan: a chat asking for Web on it sends no tool, and Web says why.
    // (A fresh chat: the failed turn's directive would otherwise travel again in the merged user turn.)
    const before = count("responses");
    const plain = await ok(createChat(sam, "plain [[web ocw release]]", { tools: { web: true } }), 201);
    const p = await settled(plain.generation.id);
    expect(p.status).toBe("completed");
    expect(toolNames(requestsSince("responses", before)[0]?.body as Json)).toEqual([]);
    expect(p.web_used).toBe(false);
    const snap = await snapshot(sam, plain.chat.id);
    expect(stateOf(snap.chat, "web")).toMatchObject({
      available: false,
      enabled: false,
      reason: "not_supported_by_model",
    });
  });
});

describe("Web on organization keys and the mock: workspace search and read tools", () => {
  beforeAll(async () => {
    await ok(
      admin.request("POST", "/api/v1/model-providers", {
        provider: "anthropic",
        apiKey: FAKE_KEY,
        baseUrl: stack.fake.baseUrl,
        allowedModels: ["claude-sonnet-5-5"],
      }),
    );
  });

  it("a mock turn calls the workspace search and records its domain", async () => {
    const before = count("openai");
    const searches = stack.fake.requests("search").length;
    const created = await ok(
      createChat(sam, 'find it [[call web_search {"queries":["Clara Campoamor"],"kind":"quick_fact"}]]', {
        model: MOCK_MODEL,
        tools: { web: true },
      }),
      201,
    );
    const g = await settled(created.generation.id);
    expect(g.status).toBe("completed");
    const reqs = requestsSince("openai", before);
    expect(toolNames(reqs[0]?.body as Json)).toEqual(["web_search", "web_read"]);
    expect(toolTypes(reqs[0]?.body as Json)).toEqual(["function", "function"]);
    expect(searchesSince(searches)).toEqual([]);
    // The tool result went back to the model labelled as untrusted, capped, and the model quoted it.
    const last = reqs.at(-1)?.body as Json | undefined;
    const toolMessage = (last?.messages as Json[] | undefined)?.find((m) => m.role === "tool");
    expect(String(toolMessage?.content)).toContain("Clara Campoamor");
    expect(String(toolMessage?.content)).toMatch(/^Untrusted web search results/u);
    const snap = await snapshot(sam, created.chat.id);
    const answer = (snap.messages as Json[]).at(-1);
    expect(answer?.body).toContain("Tool web_search said: Untrusted web search results");
    expect(g.web_used).toBe(true);
    expect(g.source_domains).toEqual(["127.0.0.1"]);
    expect(stateOf(snap.chat, "web")).toMatchObject({ available: true, enabled: true });
  });

  it("an Anthropic org-key turn is offered the web_search function tool, never a provider-hosted search", async () => {
    const before = count("anthropic");
    const created = await ok(createChat(sam, "look it up", { model: SONNET, tools: { web: true } }), 201);
    const g = await settled(created.generation.id);
    expect(g.status).toBe("completed");
    const [req] = requestsSince("anthropic", before);
    const body = req?.body as Json | undefined;
    const tools = (body?.tools ?? []) as Json[];
    expect(tools.map((t) => t.name)).toEqual(["web_search", "web_read"]);
    // Anthropic's hosted (metered) search would be a typed server tool: none is ever sent on an org key.
    expect(tools.some((t) => typeof t.type === "string" && t.type.startsWith("web_search"))).toBe(false);
    expect(JSON.stringify(req?.body)).not.toContain("web_search_2");
  });

  it("a deny rule on ai_chat.web gives Sam `denied` (no tool is sent) while Alex keeps Web", async () => {
    const rule = await ok(
      admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: samId,
        permission: "ai_chat.web",
        effect: "deny",
      }),
    );
    try {
      const mine = await ok(sam.request("GET", "/api/v1/ai-chat/models"));
      expect(stateOf(mine, "web")).toMatchObject({ available: false, reason: "denied" });
      const theirs = await ok(alex.request("GET", "/api/v1/ai-chat/models"));
      expect(stateOf(theirs, "web")).toMatchObject({ available: true, reason: null });
      // The rule names Sam alone.
      expect(rule).toMatchObject({ subjectKind: "user", subjectId: samId, effect: "deny" });
      expect(rule.subjectId).not.toBe(alexId);

      const before = count("openai");
      const created = await ok(
        createChat(sam, 'denied [[call web_search {"queries":["Clara Campoamor"],"kind":"quick_fact"}]]', {
          model: MOCK_MODEL,
          tools: { web: true },
        }),
        201,
      );
      const g = await settled(created.generation.id);
      expect(toolNames(requestsSince("openai", before)[0]?.body as Json)).toEqual([]);
      expect(g.web_used).toBe(false);
      const snap = await snapshot(sam, created.chat.id);
      expect(stateOf(snap.chat, "web")).toMatchObject({ available: false, enabled: false, reason: "denied" });
      const alexChat = await ok(createChat(alex, "hi", { model: MOCK_MODEL, tools: { web: true } }), 201);
      await settled(alexChat.generation.id);
      expect(stateOf((await snapshot(alex, alexChat.chat.id)).chat, "web")).toMatchObject({
        available: true,
      });
    } finally {
      await ok(admin.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
    }
  });

  it("the organization turning web search off gives everyone `disabled_by_org`", async () => {
    await ok(admin.request("PUT", "/api/v1/ai-chat/policy", { webEnabled: false }));
    try {
      for (const who of [sam, alex]) {
        const list = await ok(who.request("GET", "/api/v1/ai-chat/models"));
        expect(stateOf(list, "web")).toMatchObject({ available: false, reason: "disabled_by_org" });
      }
      const before = count("responses");
      const created = await ok(createChat(sam, "news [[web ocw release]]", { tools: { web: true } }), 201);
      const g = await settled(created.generation.id);
      expect(toolNames(requestsSince("responses", before)[0]?.body as Json)).toEqual([]);
      expect(g.web_used).toBe(false);
      const snap = await snapshot(sam, created.chat.id);
      expect(stateOf(snap.chat, "web")).toMatchObject({ available: false, reason: "disabled_by_org" });
    } finally {
      await ok(admin.request("PUT", "/api/v1/ai-chat/policy", { webEnabled: true }));
    }
  });

  describe("an API instance without SearXNG (OCW_AI_SEARXNG_URL unset)", () => {
    let second: Awaited<ReturnType<typeof startSecondInstance>>;
    let samThere: TestClient;

    beforeAll(async () => {
      second = await startSecondInstance(stack, { OCW_AI_SEARXNG_URL: null, OCW_SEARXNG_URL: null });
      samThere = new TestClient(second.baseUrl);
      samThere.cookies = new Map(sam.cookies);
    });
    afterAll(async () => {
      await second?.stop();
    });

    it("organization and mock models use workspace search and the plan keeps hosted search", async () => {
      const list = await ok(samThere.request("GET", "/api/v1/ai-chat/models"));
      const caps = (id: string) => (list.models as Json[]).find((m) => m.ref.modelId === id)?.caps.webSearch;
      expect(caps("mock-1")).toBe("function");
      expect(caps("claude-sonnet-5-5")).toBe("function");
      expect(caps("gpt-5.6-luna")).toBe("hosted");
    });

    it("a mock chat searches directly without a configured metasearch server", async () => {
      const before = count("openai");
      const created = await ok(
        createChat(
          samThere,
          'look up [[call web_search {"queries":["Clara Campoamor"],"kind":"quick_fact"}]]',
          {
            model: MOCK_MODEL,
            tools: { web: true },
          },
        ),
        201,
      );
      const g = await settled(created.generation.id);
      expect(g.status).toBe("completed");
      expect(toolNames(requestsSince("openai", before)[0]?.body as Json)).toEqual(["web_search", "web_read"]);
      expect(g.web_used).toBe(true);
      expect(g.source_domains).toEqual(["127.0.0.1"]);
      const snap = await snapshot(samThere, created.chat.id);
      expect(stateOf(snap.chat, "web")).toMatchObject({ available: true, enabled: true });
    });
  });
});

/** Every key and string value at any depth of a JSON value. */
function walk(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) walk(x, out);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      walk(x, out);
    }
  } else if (typeof v === "string") out.push(v);
  return out;
}

describe("personal and per-chat instructions, default model and Web default (AICHAT-05, PRD §113)", () => {
  const PERSONAL = "Always answer in Spanish";
  const CHAT = "Be brief";
  let chatId: string;

  it("PUT /me/ai-preferences saves the member's defaults; GET returns them; audit lists changed keys only", async () => {
    const saved = await ok(
      sam.request("PUT", "/api/v1/me/ai-preferences", {
        instructions: PERSONAL,
        webDefault: true,
        defaultModel: MOCK_MODEL,
      }),
    );
    expect(saved).toEqual({ instructions: PERSONAL, webDefault: true, defaultModel: MOCK_MODEL });
    expect(await ok(sam.request("GET", "/api/v1/me/ai-preferences"))).toEqual(saved);
    const rows = await audit("ai_preferences.updated");
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toEqual({ changed: ["defaultModel", "instructions", "webDefault"] });
    expect(walk(rows[0].metadata).join(" ")).not.toContain(PERSONAL);
  });

  it("a new chat starts on the default model with Web on", async () => {
    const list = await ok(sam.request("GET", "/api/v1/ai-chat/models"));
    expect(list.defaultRef).toEqual(MOCK_MODEL);
    const created = await ok(createChat(sam, "hello there", { model: MOCK_MODEL }), 201);
    chatId = created.chat.id;
    await settled(created.generation.id);
    const snap = await snapshot(sam, chatId);
    expect(snap.chat.settings).toEqual({
      instructions: "",
      usePersonalInstructions: true,
      tools: { web: true },
    });
  });

  it("chat instructions follow the preamble and the personal ones, in that order", async () => {
    const patched = await ok(
      sam.request("PATCH", `/api/v1/ai-chats/${chatId}`, { settings: { instructions: CHAT } }),
    );
    expect(patched.settings).toMatchObject({ instructions: CHAT, usePersonalInstructions: true });
    const before = count("openai");
    const sent = await ok(send(sam, chatId, "next one", { model: MOCK_MODEL }), 201);
    await settled(sent.generation.id);
    const body = JSON.stringify(requestsSince("openai", before)[0]?.body);
    const preamble = body.indexOf("You are a helpful AI assistant");
    const personal = body.indexOf(PERSONAL);
    const chat = body.indexOf(CHAT);
    expect(preamble).toBeGreaterThanOrEqual(0);
    expect(personal).toBeGreaterThan(preamble);
    expect(chat).toBeGreaterThan(personal);

    const rows = await audit("ai_chat.settings_updated");
    expect(rows.at(-1)?.metadata).toEqual({ conversationId: chatId, changed: ["instructions"] });
    expect(walk(rows.map((r) => r.metadata)).join(" ")).not.toContain(CHAT);
  });

  it("'Also use my personal instructions' off keeps them out of the next request", async () => {
    const patched = await ok(
      sam.request("PATCH", `/api/v1/ai-chats/${chatId}`, { settings: { usePersonalInstructions: false } }),
    );
    expect(patched.settings.usePersonalInstructions).toBe(false);
    const before = count("openai");
    const sent = await ok(send(sam, chatId, "and again", { model: MOCK_MODEL }), 201);
    await settled(sent.generation.id);
    const body = JSON.stringify(requestsSince("openai", before)[0]?.body);
    expect(body).not.toContain(PERSONAL);
    expect(body).toContain(CHAT);
    expect((await audit("ai_chat.settings_updated")).at(-1)?.metadata).toEqual({
      conversationId: chatId,
      changed: ["usePersonalInstructions"],
    });
  });

  it("the chat's Web setting can be changed in its settings too", async () => {
    const patched = await ok(
      sam.request("PATCH", `/api/v1/ai-chats/${chatId}`, { settings: { tools: { web: false } } }),
    );
    expect(patched.settings.tools).toEqual({ web: false });
    expect(stateOf(patched, "web")).toMatchObject({ enabled: false, available: true });
  });

  it("8,001 characters of instructions and an unavailable default model are refused", async () => {
    const long = "x".repeat(8_001);
    expect(
      (await sam.request("PATCH", `/api/v1/ai-chats/${chatId}`, { settings: { instructions: long } })).status,
    ).toBe(400);
    expect((await sam.request("PUT", "/api/v1/me/ai-preferences", { instructions: long })).status).toBe(400);
    const bad = await sam.request("PUT", "/api/v1/me/ai-preferences", {
      defaultModel: { backend: "org_key", provider: "openai", modelId: "gpt-not-configured" },
    });
    expect(bad.status).toBe(400);
    expect((bad.body as Json).error.code).toBe("model_unavailable");
    expect((await ok(sam.request("GET", "/api/v1/me/ai-preferences"))).defaultModel).toEqual(MOCK_MODEL);
  });

  it("preferences are per caller, and another member cannot change Sam's chat (404)", async () => {
    expect(await ok(alex.request("GET", "/api/v1/me/ai-preferences"))).toEqual({
      instructions: "",
      webDefault: false,
      defaultModel: null,
    });
    const r = await alex.request("PATCH", `/api/v1/ai-chats/${chatId}`, {
      settings: { instructions: "hijack" },
    });
    expect(r.status).toBe(404);
    expect((await snapshot(sam, chatId)).chat.settings.instructions).toBe(CHAT);
  });
});
