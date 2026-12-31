import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice, sentAgain } from "../../testing-device";
import { type ModelProxyStack, startModelProxyStack } from "../../testing-model-proxy";
import { invite, pairDevice } from "../../testing-workzone";
import { serverChatgptAccessToken } from "../account-pool";

/**
 * Phase 07.18.1-16 (D-09, D-10, PROXY-05, PROXY-06; Pitfalls 4, 5, 6, 7) on a real PostgreSQL + Redis, the full API and
 * the in-process fake upstreams: a pool account that hits its plan limit mid-session is cooled and replaced by the
 * proxy with the 07.18 rules (the `account.switched` line, the `account_pool.switched` / `.limited` audit), before the
 * CLI notices when no byte went downstream yet, and never by retrying a stream already partly sent.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("A");
const TB = setupToken("B");
const TC = setupToken("C");
const TD = setupToken("D");
const TOKENS = [TA, TB, TC, TD];
/** The ChatGPT access tokens this file saw (scanned against the stored rows). */
const SEEN: string[] = [];

let stack: ModelProxyStack;
let su: pg.Client;
let victor: TestClient; // admin
let sam: TestClient; // developer, owner of the device and of the sessions
let device: FakeDevice;
let projectId: string;
let orgA = "";
/** A 07.18 device (pool support, no proxy, Claude signed in): its sessions carry the token, it reports limits itself. */
let legacy: FakeDevice;
let legacyProjectId: string;

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const addToken = async (label: string, token: string) =>
  (await ok(victor.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

/** Sam starts a session of `runtime` on the proxy device and brings it to idle; its id, proxy JWT and pool account. */
async function startProxied(
  runtime: "claude-code" | "codex" = "claude-code",
  on: { device: FakeDevice; projectId: string } = { device, projectId },
  kind = "proxy",
): Promise<{ id: string; jwt: string; accountId: string }> {
  const created = await ok(
    sam.request("POST", "/api/v1/work-sessions", { projectId: on.projectId, runtime }),
  );
  const id = created.id as string;
  const frame = await on.device.command("session.start", id);
  const account = frame.payload.account as Json;
  expect(account.kind).toBe(kind);
  on.device.ack(frame.id);
  on.device.event(id, {
    type: "session.started",
    runtime,
    runtimeSessionId: `rt-${id}`,
    model: runtime === "codex" ? "gpt-6-astra" : "claude-opus-5-5",
    permissionMode: "default",
  });
  on.device.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => {
    const d = await sam.request("GET", `/api/v1/work-sessions/${id}`);
    return (d.body?.session as { status?: string } | undefined)?.status === "idle";
  });
  return { id, jwt: account.token as string, accountId: account.accountId as string };
}

const anthropicUrl = (path: string) => `${stack.baseUrl}/api/v1/model-proxy/anthropic${path}`;

const messageBody = (text = "say hello") =>
  JSON.stringify({
    model: "claude-opus-5-5",
    max_tokens: 64,
    stream: true,
    system: [{ type: "text", text: "You are Claude Code." }],
    messages: [{ role: "user", content: text }],
  });

const messages = (jwt: string, body: string = messageBody()) =>
  fetch(anthropicUrl("/v1/messages?beta=true"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${jwt}`,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body,
  });

/** The SSE event names of a stream body, in order. */
const eventNames = (text: string) =>
  text
    .split("\n")
    .filter((l) => l.startsWith("event: "))
    .map((l) => l.slice("event: ".length));

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

const sessionRow = async (id: string) =>
  (await su.query("select pool_account_id, last_error, status from app.work_sessions where id = $1", [id]))
    .rows[0] as Json;

const accountRow = async (id: string) =>
  (await su.query("select * from app.account_pool_accounts where id = $1", [id])).rows[0] as Json;

const auditOf = async (action: string, sessionId: string) =>
  (
    await su.query(
      "select metadata, device_id, actor_kind from app.audit_events where action = $1 and session_id = $2 order by occurred_at, id",
      [action, sessionId],
    )
  ).rows as Array<{ metadata: Json; device_id: string | null; actor_kind: string }>;

const switchedEvents = async (id: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'work_session.event' and payload->'event'->>'type' = 'account.switched' order by seq",
      [`ws:${id}`],
    )
  ).rows.map((r) => r.payload.event as Json);

/** The bearers the fake saw on its Anthropic Messages requests since `before`, in order. */
const anthropicBearers = (before: number) =>
  stack.fake
    .requests("anthropic")
    .slice(before)
    .map((r) => r.headers.authorization);

const usageRows = async (sessionId: string): Promise<Json[]> =>
  (
    await su.query(
      "select * from app.ai_usage_records where kind = 'work_zone' and work_session_id = $1 order by created_at",
      [sessionId],
    )
  ).rows;

/** Lets any late write (usage, a failover after the stream) land before asserting there is none. */
const settle = () => new Promise((r) => setTimeout(r, 500));

// ---------------------------------------------------------------- server-held ChatGPT accounts (plan 08's routes)

const siwc = () => `${stack.fake.baseUrl}/siwc`;

/** Víctor signs a ChatGPT account in for the Work Zone through the server, end to end; its pool account id. */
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

/** The account's current access token as the server holds it (no refresh while it is fresh). */
async function accessTokenOf(id: string): Promise<string> {
  const token = await serverChatgptAccessToken(stack.built.core, { organizationId: orgA, accountId: id });
  SEEN.push(token);
  return token;
}

const responsesBody = (text = "say hello") =>
  JSON.stringify({
    model: "gpt-6-astra",
    instructions: "You are Codex.",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
    tools: [],
    tool_choice: "auto",
    parallel_tool_calls: false,
    store: false,
    stream: true,
    include: [],
  });

const responses = (jwt: string, body: string = responsesBody()) =>
  fetch(`${stack.baseUrl}/api/v1/model-proxy/openai/v1/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${jwt}`,
      "content-type": "application/json",
      accept: "text/event-stream",
    },
    body,
  });

beforeAll(async () => {
  stack = await startModelProxyStack({ env: { LOG_LEVEL: "debug" } });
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
  orgA = setup.organization.id as string;
  ({ client: sam } = await invite(stack, victor, "sam@example.test", "Sam", "developer"));
  const paired = await pairDevice(stack, sam, "Fresh Mac");
  device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
    accountPool: 1,
    modelProxy: 1,
    claudeLoggedIn: false,
    codexLoggedIn: false,
  });
  device.send({
    type: "projects.sync",
    projects: [{ localId: "lp_repo", name: "repo", gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  const projects = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
  projectId = projects.find((p) => p.name === "repo")!.id as string;

  const pairedLegacy = await pairDevice(stack, sam, "Old Mac");
  legacy = await FakeDevice.connect(stack.baseUrl, pairedLegacy.token, undefined, { accountPool: 1 });
  legacy.send({
    type: "projects.sync",
    projects: [{ localId: "lp_old", name: "old-repo", gitRemote: null, defaultBranch: "main" }],
  });
  await legacy.next((f) => f.type === "projects.ack");
  const all = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
  legacyProjectId = all.find((p) => p.name === "old-repo")!.id as string;
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await legacy?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

/** Every test starts from an empty pool with the default policy (failover) and no fake behaviour. */
beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.account_pool_policies");
  await stack.upstream.reset();
  const res = await fetch(`${siwc()}/__scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(res.status).toBe(200);
});

describe("tracer: a Claude plan limit before the first byte fails over inside the same request (D-09, PROXY-05)", () => {
  it("cools A until its reset, switches the session to B, re-sends the same bytes there; the CLI sees one 200", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id, jwt, accountId } = await startProxied();
    expect(accountId).toBe(a);
    await stack.upstream.setBehaviour("anthropic", TA, "limit_429", 1);
    const body = messageBody("limit me");
    const before = stack.fake.requests("anthropic").length;
    const startedAt = Date.now();

    const res = await messages(jwt, body);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const names = eventNames(await res.text());
    expect(names[0]).toBe("message_start");
    expect(names.at(-1)).toBe("message_stop");

    // The fake saw A's token, then B's, with the same bytes both times.
    const seen = stack.fake.requests("anthropic").slice(before);
    expect(seen.map((r) => r.headers.authorization)).toEqual([`Bearer ${TA}`, `Bearer ${TB}`]);
    expect(seen.map((r) => r.rawBodySha256)).toEqual([sha256(body), sha256(body)]);

    // A cools until the reset the upstream named (the fake: about an hour), for its 5-hour window.
    const row = await accountRow(a);
    const until = new Date(row.cooldown_until).getTime();
    expect(until).toBeGreaterThan(startedAt + 3_500_000);
    expect(until).toBeLessThan(startedAt + 3_700_000);
    expect(row.limit_reason).toBe("five_hour");
    expect((await accountRow(b)).cooldown_until).toBeNull();

    // The session runs on B now; members see the 07.18 switch line and it is audited once each.
    expect((await sessionRow(id)).pool_account_id).toBe(b);
    const events = await switchedEvents(id);
    expect(events).toEqual([
      {
        type: "account.switched",
        fromLabel: "A",
        toLabel: "B",
        reason: "limit",
        until: new Date(row.cooldown_until).toISOString(),
      },
    ]);
    const switched = await auditOf("account_pool.switched", id);
    expect(switched).toHaveLength(1);
    expect(switched[0]!.metadata).toMatchObject({
      provider: "claude",
      fromAccountId: a,
      toAccountId: b,
      fromLabel: "A",
      toLabel: "B",
      reason: "limit",
    });
    const limited = await auditOf("account_pool.limited", id);
    expect(limited).toHaveLength(1);
    expect(limited[0]!.metadata).toMatchObject({ accountId: a, label: "A", reason: "five_hour" });
    const stored = JSON.stringify([events, switched, limited]);
    for (const token of [...TOKENS, jwt]) expect(stored).not.toContain(token);
  });

  it("the session's next request goes straight to B (sticky)", async () => {
    await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id, jwt } = await startProxied();
    await stack.upstream.setBehaviour("anthropic", TA, "limit_429", 1);
    await (await messages(jwt)).text();
    expect((await sessionRow(id)).pool_account_id).toBe(b);

    const before = stack.fake.requests("anthropic").length;
    const res = await messages(jwt);
    expect(res.status).toBe(200);
    await res.text();
    expect(anthropicBearers(before)).toEqual([`Bearer ${TB}`]);
    expect(await switchedEvents(id)).toHaveLength(1);
  });

  it("after the failover the request has exactly one usage row, on the account that answered (D-10, PROXY-06)", async () => {
    await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id, jwt } = await startProxied();
    await stack.upstream.setBehaviour("anthropic", TA, "limit_429", 1);
    const res = await messages(jwt);
    expect(res.status).toBe(200);
    await res.text();
    await eventually(async () => (await usageRows(id)).length >= 1, 5_000);
    await settle();
    const rows = await usageRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pool_account_id: b, backend: "pool_claude", estimated: false });
  });
});

describe("after the first byte, throttles, dead credentials and the switch cap (D-09; Pitfalls 5, 6, 7)", () => {
  it("a ChatGPT usage limit before the first byte fails over from G to H inside the same request", async () => {
    const g = await signIn("G");
    const h = await signIn("H");
    const { id, jwt, accountId } = await startProxied("codex");
    expect(accountId).toBe(g);
    const [tg, th] = [await accessTokenOf(g), await accessTokenOf(h)];
    await stack.upstream.setBehaviour("openai", tg, "limit_429", 1);
    const before = stack.fake.requests("responses").length;

    const res = await responses(jwt);
    expect(res.status).toBe(200);
    expect(eventNames(await res.text()).at(-1)).toBe("response.completed");
    const seen = stack.fake.requests("responses").slice(before);
    expect(seen.map((r) => r.headers.authorization)).toEqual([`Bearer ${tg}`, `Bearer ${th}`]);
    const row = await accountRow(g);
    expect(row.limit_reason).toBe("usage_limit");
    expect((await sessionRow(id)).pool_account_id).toBe(h);
    expect(await switchedEvents(id)).toMatchObject([{ fromLabel: "G", toLabel: "H", reason: "limit" }]);
  });

  it("never retries after the first byte: a Codex stream failing on G's usage limit reaches the client, G cools, the next request goes to H", async () => {
    const g = await signIn("G");
    const h = await signIn("H");
    const { id, jwt, accountId } = await startProxied("codex");
    expect(accountId).toBe(g);
    const [tg, th] = [await accessTokenOf(g), await accessTokenOf(h)];
    const before = stack.fake.requests("responses").length;
    const startedAt = Date.now();

    const res = await responses(jwt, responsesBody("run out [[plan:usage_limit]]"));
    expect(res.status).toBe(200);
    const text = await res.text();
    const names = eventNames(text);
    expect(names.filter((n) => n === "response.output_text.delta")).toHaveLength(3);
    expect(names.at(-1)).toBe("response.failed");
    expect(text).toContain("subscription_sharing_usage_limit_exceeded");
    // One upstream request only: the bytes already went downstream.
    expect(
      stack.fake
        .requests("responses")
        .slice(before)
        .map((r) => r.headers.authorization),
    ).toEqual([`Bearer ${tg}`]);

    // Once the stream ended: G cools for 5 minutes (no reset is reported) and the session moves to H.
    await eventually(async () => (await sessionRow(id)).pool_account_id === h, 5_000);
    const row = await accountRow(g);
    const until = new Date(row.cooldown_until).getTime();
    expect(until).toBeGreaterThanOrEqual(startedAt + 300_000);
    expect(until).toBeLessThan(Date.now() + 300_000 + 1_000);
    expect(row.limit_reason).toBe("usage_limit");
    expect(await switchedEvents(id)).toMatchObject([{ fromLabel: "G", toLabel: "H", reason: "limit" }]);
    expect(await auditOf("account_pool.switched", id)).toHaveLength(1);

    // The failed request is counted once, on G (it answered); the next request goes to H and is counted there.
    await eventually(async () => (await usageRows(id)).length >= 1, 5_000);
    const failed = await usageRows(id);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ pool_account_id: g, backend: "pool_chatgpt", estimated: true });

    const next = await responses(jwt);
    expect(next.status).toBe(200);
    await next.text();
    expect(stack.fake.requests("responses").at(-1)!.headers.authorization).toBe(`Bearer ${th}`);
    await eventually(async () => (await usageRows(id)).length >= 2, 5_000);
    await settle();
    const rows = await usageRows(id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ pool_account_id: h, estimated: false });
    const stored = JSON.stringify([rows, await auditOf("account_pool.limited", id)]);
    for (const token of SEEN) expect(stored).not.toContain(token);
  });

  it("ADR-0178: a turn cut in mid-answer by the limit is continued on the next account, in the same conversation", async () => {
    const g = await signIn("G");
    const h = await signIn("H");
    const { id, jwt, accountId } = await startProxied("codex");
    expect(accountId).toBe(g);
    const promptId = (await ok(sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "Work" })))
      .id as string;
    device.ack((await device.command("prompt", id)).id);
    device.event(id, { type: "prompt.started", promptId });
    const row = async () =>
      (await su.query("select status, pause from app.work_prompts where id = $1", [promptId])).rows[0];
    await eventually(async () => (await row()).status === "running");

    const res = await responses(jwt, responsesBody("run out [[plan:usage_limit]]"));
    expect(await res.text()).toContain("subscription_sharing_usage_limit_exceeded");
    // Noted before the CLI could read the failure, so its report of the turn's end finds it.
    expect((await row()).pause.reason).toBe("usage");
    device.event(id, { type: "session.error", message: "usage limit" });
    device.event(id, {
      type: "prompt.completed",
      promptId,
      isError: true,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    const again = await device.command("prompt", id);
    expect(again.payload).toMatchObject({
      promptId: sentAgain(promptId),
      text: expect.stringContaining("from where it stopped"),
    });
    expect((await sessionRow(id)).pool_account_id).toBe(h);
    device.ack(again.id);
    device.event(id, { type: "prompt.started", promptId });
    await eventually(async () => (await row()).status === "running");
    expect((await responses(jwt)).status).toBe(200);
    device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 0, outputTokens: 0 } });
    await eventually(async () => (await row()).status === "completed");
  });

  it("review WR-03: a usage limit reported as an in-stream `error` event cools G and moves the session to H", async () => {
    const g = await signIn("G");
    const h = await signIn("H");
    const { id, jwt, accountId } = await startProxied("codex");
    expect(accountId).toBe(g);
    const tg = await accessTokenOf(g);
    const before = stack.fake.requests("responses").length;

    const res = await responses(jwt, responsesBody("run out [[plan:usage_limit_event]]"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(eventNames(text).at(-1)).toBe("error");
    expect(
      stack.fake
        .requests("responses")
        .slice(before)
        .map((r) => r.headers.authorization),
    ).toEqual([`Bearer ${tg}`]);
    await eventually(async () => (await sessionRow(id)).pool_account_id === h, 5_000);
    expect((await accountRow(g)).limit_reason).toBe("usage_limit");
    expect(await switchedEvents(id)).toMatchObject([{ fromLabel: "G", toLabel: "H", reason: "limit" }]);
  });

  /** A Codex sign-in slot of `deviceId` placed right after `after` in the admin's order (before any later account). */
  async function seedSlotAfter(after: string, deviceId: string): Promise<string> {
    const slot = randomUUID();
    const { priority } = await accountRow(after);
    await su.query(
      "insert into app.account_pool_accounts (id, organization_id, provider, kind, label, device_id, slot_id, priority) values ($1, $2, 'chatgpt', 'device_slot', 'Slot', $3, $4, $5)",
      [slot, orgA, deviceId, randomUUID(), priority],
    );
    return slot;
  }

  it("review WR-04: a switch made by the proxy skips the device's own sign-in slot and lands on the next server-held account", async () => {
    const g = await signIn("G");
    const h = await signIn("H");
    const { id, jwt, accountId } = await startProxied("codex");
    expect(accountId).toBe(g);
    const deviceId = (await su.query("select device_id from app.work_sessions where id = $1", [id])).rows[0]
      .device_id as string;
    await seedSlotAfter(g, deviceId);
    const [tg, th] = [await accessTokenOf(g), await accessTokenOf(h)];
    await stack.upstream.setBehaviour("openai", tg, "limit_429", 1);
    const before = stack.fake.requests("responses").length;

    const res = await responses(jwt);
    expect(res.status).toBe(200);
    await res.text();
    expect(
      stack.fake
        .requests("responses")
        .slice(before)
        .map((r) => r.headers.authorization),
    ).toEqual([`Bearer ${tg}`, `Bearer ${th}`]);
    expect((await sessionRow(id)).pool_account_id).toBe(h);
    expect(await switchedEvents(id)).toMatchObject([{ fromLabel: "G", toLabel: "H", reason: "limit" }]);
  });

  it("review WR-04: with only the device's slot left, the session stays on its account and the proxy answers the no-account sentence", async () => {
    const g = await signIn("G");
    const { id, jwt } = await startProxied("codex");
    const deviceId = (await su.query("select device_id from app.work_sessions where id = $1", [id])).rows[0]
      .device_id as string;
    await seedSlotAfter(g, deviceId);
    await stack.upstream.setBehaviour("openai", await accessTokenOf(g), "limit_429", 1);

    const res = await responses(jwt);
    expect(res.status).toBe(429);
    await res.text();
    expect((await accountRow(g)).limit_reason).toBe("usage_limit");
    expect((await sessionRow(id)).pool_account_id).toBe(g);
    // G cools: the next request finds nothing the proxy can serve and says so, without moving the session.
    const next = await responses(jwt);
    expect(next.status).toBe(429);
    expect(((await next.json()) as Json).error.message).toMatch(/^No account in the pool is ready\./);
    expect((await sessionRow(id)).pool_account_id).toBe(g);
    expect(await switchedEvents(id)).toEqual([]);
    expect(await auditOf("account_pool.switched", id)).toEqual([]);
  });

  it("review WR-04: the proxy never moves a session to the device's own login (fallback on, Claude signed in there)", async () => {
    const a = await addToken("A", TA);
    const paired = await pairDevice(stack, sam, "Signed Proxy Mac");
    const signed = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
      accountPool: 1,
      modelProxy: 1,
      claudeLoggedIn: true,
      codexLoggedIn: false,
    });
    try {
      signed.send({
        type: "projects.sync",
        projects: [{ localId: "lp_signed", name: "signed-repo", gitRemote: null, defaultBranch: "main" }],
      });
      await signed.next((f) => f.type === "projects.ack");
      const all = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
      const signedProject = all.find((p) => p.name === "signed-repo")!.id as string;
      const { id, jwt, accountId } = await startProxied("claude-code", {
        device: signed,
        projectId: signedProject,
      });
      expect(accountId).toBe(a);
      await stack.upstream.setBehaviour("anthropic", TA, "limit_429", 1);

      const res = await messages(jwt);
      expect(res.status).toBe(429);
      await res.text();
      expect((await accountRow(a)).limit_reason).toBe("five_hour");
      expect((await sessionRow(id)).pool_account_id).toBe(a);
      const next = await messages(jwt);
      expect(next.status).toBe(429);
      expect(((await next.json()) as Json).error.message).toMatch(/^No account in the pool is ready\./);
      expect((await sessionRow(id)).pool_account_id).toBe(a);
      expect(await switchedEvents(id)).toEqual([]);
    } finally {
      await signed.close().catch(() => {});
    }
  });

  it("a transient throttle passes through with its retry-after and cools nothing (Pitfall 7)", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id, jwt } = await startProxied();
    await stack.upstream.setBehaviour("anthropic", TA, "throttle_429", 1);
    const before = stack.fake.requests("anthropic").length;

    const res = await messages(jwt);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(((await res.json()) as Json).error.type).toBe("rate_limit_error");
    expect(anthropicBearers(before)).toEqual([`Bearer ${TA}`]);
    await settle();
    const row = await accountRow(a);
    expect(row.cooldown_until).toBeNull();
    expect(row.credential_state).toBe("ok");
    expect((await sessionRow(id)).pool_account_id).toBe(a);
    expect(await switchedEvents(id)).toEqual([]);
    expect(await auditOf("account_pool.limited", id)).toEqual([]);
  });

  it("a 401 authentication_error confirmed by the server's own probe marks A needs_sign_in and the same request is retried on B", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id, jwt } = await startProxied();
    // A dead credential: the request and the server's probe both get 401 (review WR-05).
    await stack.upstream.setBehaviour("anthropic", TA, "auth_401", 2);
    const before = stack.fake.requests("anthropic").length;
    const probesBefore = stack.fake.requests("anthropic_models").length;

    const res = await fetch(anthropicUrl("/v1/messages?beta=true"), {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "device-chosen-beta",
        "x-device-header": "device-value",
        "content-type": "application/json",
      },
      body: messageBody(),
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(anthropicBearers(before)).toEqual([`Bearer ${TA}`, `Bearer ${TB}`]);
    // The probe: GET /v1/models with A's token and only the server's own headers.
    const probes = stack.fake.requests("anthropic_models").slice(probesBefore);
    expect(probes).toHaveLength(1);
    expect(probes[0]!.headers.authorization).toBe(`Bearer ${TA}`);
    expect(probes[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(probes[0]!.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(probes[0]!.headers["x-device-header"]).toBeUndefined();
    const row = await accountRow(a);
    expect(row.credential_state).toBe("needs_sign_in");
    expect(row.cooldown_until).toBeNull();
    expect((await sessionRow(id)).pool_account_id).toBe(b);
    expect(await switchedEvents(id)).toMatchObject([{ fromLabel: "A", toLabel: "B", reason: "unavailable" }]);
    expect(await auditOf("account_pool.limited", id)).toMatchObject([
      { metadata: { reason: "auth_failed" } },
    ]);
  });

  it("review WR-05: a 401 the server's probe does not confirm passes through and retires nothing", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id, jwt } = await startProxied();
    // Only the device's request gets 401 (e.g. a header the device chose); A's own probe answers 200.
    await stack.upstream.setBehaviour("anthropic", TA, "auth_401", 1);
    const before = stack.fake.requests("anthropic").length;
    const probesBefore = stack.fake.requests("anthropic_models").length;

    const res = await messages(jwt);
    expect(res.status).toBe(401);
    expect(((await res.json()) as Json).error.type).toBe("authentication_error");
    expect(anthropicBearers(before)).toEqual([`Bearer ${TA}`]);
    expect(stack.fake.requests("anthropic_models").slice(probesBefore)).toHaveLength(1);
    const row = await accountRow(a);
    expect(row.credential_state).toBe("ok");
    expect(row.cooldown_until).toBeNull();
    expect((await sessionRow(id)).pool_account_id).toBe(a);
    expect(await switchedEvents(id)).toEqual([]);
    expect(await auditOf("account_pool.limited", id)).toEqual([]);
  });

  it("review WR-05: a ChatGPT dead sign-in confirmed by the probe retires G and moves the request to H", async () => {
    const g = await signIn("G");
    const h = await signIn("H");
    const { id, jwt } = await startProxied("codex");
    const [tg, th] = [await accessTokenOf(g), await accessTokenOf(h)];
    await stack.upstream.setBehaviour("openai", tg, "auth_401", 2);
    const before = stack.fake.requests("responses").length;
    const probesBefore = stack.fake.requests("models").length;

    const res = await responses(jwt);
    expect(res.status).toBe(200);
    await res.text();
    expect(
      stack.fake
        .requests("responses")
        .slice(before)
        .map((r) => r.headers.authorization),
    ).toEqual([`Bearer ${tg}`, `Bearer ${th}`]);
    const probes = stack.fake.requests("models").slice(probesBefore);
    expect(probes.map((r) => r.headers.authorization)).toEqual([`Bearer ${tg}`]);
    expect((await accountRow(g)).credential_state).toBe("needs_sign_in");
    expect((await sessionRow(id)).pool_account_id).toBe(h);
  });

  it("review WR-05: a ChatGPT 401 the probe does not confirm passes through; G stays ready and the session on it", async () => {
    const g = await signIn("G");
    await signIn("H");
    const { id, jwt } = await startProxied("codex");
    const tg = await accessTokenOf(g);
    await stack.upstream.setBehaviour("openai", tg, "auth_401", 1);

    const res = await responses(jwt);
    expect(res.status).toBe(401);
    await res.text();
    expect((await accountRow(g)).credential_state).toBe("ok");
    expect((await sessionRow(id)).pool_account_id).toBe(g);
    expect(await switchedEvents(id)).toEqual([]);
  });

  it("at most three switches per request: with A, B, C and D all limited the fourth answer passes through", async () => {
    const ids = [
      await addToken("A", TA),
      await addToken("B", TB),
      await addToken("C", TC),
      await addToken("D", TD),
    ];
    const { id, jwt } = await startProxied();
    for (const t of TOKENS) await stack.upstream.setBehaviour("anthropic", t, "limit_429", 1);
    const before = stack.fake.requests("anthropic").length;

    const res = await messages(jwt);
    expect(res.status).toBe(429);
    const retryAfter = Number(res.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    expect(((await res.json()) as Json).error.type).toBe("rate_limit_error");
    expect(anthropicBearers(before)).toEqual(TOKENS.map((t) => `Bearer ${t}`));

    const switched = await auditOf("account_pool.switched", id);
    expect(switched.map((r) => [r.metadata.fromLabel, r.metadata.toLabel])).toEqual([
      ["A", "B"],
      ["B", "C"],
      ["C", "D"],
    ]);
    expect(await switchedEvents(id)).toHaveLength(3);
    // Every account that answered with its limit cools; the session stays on the last one tried.
    for (const accountId of ids) expect((await accountRow(accountId)).cooldown_until).not.toBeNull();
    expect((await sessionRow(id)).pool_account_id).toBe(ids[3]);
  });

  it("a device's session.account_limited frame changes nothing for a proxied session (Pitfall 4)", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id } = await startProxied();
    device.send({
      type: "session.account_limited",
      sessionId: id,
      promptId: null,
      accountId: a,
      reason: "five_hour",
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
      at: new Date().toISOString(),
    });
    await settle();
    const row = await accountRow(a);
    expect(row.cooldown_until).toBeNull();
    expect(row.limit_reason).toBeNull();
    expect((await sessionRow(id)).pool_account_id).toBe(a);
    expect(await switchedEvents(id)).toEqual([]);
    expect(await auditOf("account_pool.limited", id)).toEqual([]);
  });

  it("review WR-02: a start queued for a 07.18 daemon that comes back announcing the proxy is sent in the proxy form, never with the setup-token", async () => {
    const a = await addToken("A", TA);
    const paired = await pairDevice(stack, sam, "Updating Mac");
    const before = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, { accountPool: 1 });
    let after: FakeDevice | null = null;
    try {
      before.send({
        type: "projects.sync",
        projects: [{ localId: "lp_upd", name: "upd-repo", gitRemote: null, defaultBranch: "main" }],
      });
      await before.next((f) => f.type === "projects.ack");
      const all = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
      const updProject = all.find((p) => p.name === "upd-repo")!.id as string;
      const created = await ok(
        sam.request("POST", "/api/v1/work-sessions", { projectId: updProject, runtime: "claude-code" }),
      );
      const id = created.id as string;
      // Sent to the 07.18 daemon in the token form; never acked: the daemon self-updates and restarts.
      const first = await before.command("session.start", id);
      expect((first.payload.account as Json).kind).toBe("token");
      await before.close();

      // A restarted daemon explicitly reports zero live sessions. Omitting
      // the inventory parks the launch until the device supplies evidence.
      after = await FakeDevice.connect(stack.baseUrl, paired.token, [], {
        accountPool: 1,
        modelProxy: 1,
        claudeLoggedIn: false,
        codexLoggedIn: false,
      });
      const again = await after.command("session.start", id);
      expect(again.id).toBe(first.id);
      const account = again.payload.account as Json;
      expect(account).toMatchObject({ kind: "proxy", accountId: a, label: "A", provider: "claude" });
      expect(typeof account.token).toBe("string");
      expect(account).not.toHaveProperty("oauthToken");
      expect(JSON.stringify(again)).not.toContain(TA);
      expect(await stack.built.core.identity.verifyModelProxyToken(account.token as string)).toMatchObject({
        use: "session",
        sub: id,
        dev: paired.deviceId,
        rt: "claude-code",
      });
      after.ack(again.id);
    } finally {
      await before.close().catch(() => {});
      await after?.close().catch(() => {});
    }
  });

  it("the same frame still cools the account of a 07.18 token session on a device without the proxy", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const { id, accountId } = await startProxied(
      "claude-code",
      { device: legacy, projectId: legacyProjectId },
      "token",
    );
    expect(accountId).toBe(a);
    const resetsAt = new Date(Date.now() + 3_600_000);
    legacy.send({
      type: "session.account_limited",
      sessionId: id,
      promptId: null,
      accountId: a,
      reason: "five_hour",
      resetsAt: resetsAt.toISOString(),
      at: new Date().toISOString(),
    });
    await eventually(async () => (await accountRow(a)).cooldown_until !== null, 5_000);
    const row = await accountRow(a);
    expect(new Date(row.cooldown_until).toISOString()).toBe(resetsAt.toISOString());
    expect(row.limit_reason).toBe("five_hour");
    expect(await auditOf("account_pool.limited", id)).toHaveLength(1);
  });
});
