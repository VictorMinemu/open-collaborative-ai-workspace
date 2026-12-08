import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { type ModelProxyStack, startModelProxyStack } from "../../testing-model-proxy";
import { invite, pairDevice } from "../../testing-workzone";

/**
 * Phase 07.18.1-13 (D-10, PROXY-06; ADR-0018's rule, ADR-0055) on a real PostgreSQL + Redis, the full API and the
 * in-process fake Anthropic upstream: every generation the model proxy forwards writes exactly one `ai_usage_records`
 * row of kind `work_zone`, attributed to the session and the person whose prompt is running, with ids and numbers only.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("U");
/** Text the request bodies carry; it must never reach a usage row, an audit row or a log line (D-10). */
const MARKER = "usage-body-marker-91d2";

let stack: ModelProxyStack;
let su: pg.Client;
let victor: TestClient; // admin
let sam: TestClient; // developer, owner of the device and of the sessions
let samId = "";
let benId = ""; // another member, author of a prompt in Sam's session
let device: FakeDevice;
let projectId: string;

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const addToken = async (label: string, token: string) =>
  (await ok(victor.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

/** Sam starts a Claude session on the proxy device and brings it to idle; its id, proxy JWT and pool account. */
async function startProxied(): Promise<{ id: string; jwt: string; accountId: string }> {
  const created = await ok(
    sam.request("POST", "/api/v1/work-sessions", { projectId, runtime: "claude-code" }),
  );
  const id = created.id as string;
  const frame = await device.command("session.start", id);
  const account = frame.payload.account as Json;
  expect(account.kind).toBe("proxy");
  device.ack(frame.id);
  device.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  device.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => {
    const d = await sam.request("GET", `/api/v1/work-sessions/${id}`);
    return (d.body?.session as { status?: string } | undefined)?.status === "idle";
  });
  return { id, jwt: account.token as string, accountId: account.accountId as string };
}

const proxyUrl = (path: string) => `${stack.baseUrl}/api/v1/model-proxy/anthropic${path}`;

const messageBody = (text = `say hello ${MARKER} [[cache:3]]`, extra: Json = {}) =>
  JSON.stringify({
    model: "claude-opus-5-5",
    max_tokens: 64,
    stream: true,
    system: [{ type: "text", text: "You are Claude Code." }],
    messages: [{ role: "user", content: text }],
    ...extra,
  });

const anthropicHeaders = (jwt: string) => ({
  authorization: `Bearer ${jwt}`,
  "anthropic-version": "2023-06-01",
  "content-type": "application/json",
});

const messages = (jwt: string, body: string = messageBody(), init: RequestInit = {}) =>
  fetch(proxyUrl("/v1/messages?beta=true"), {
    method: "POST",
    headers: anthropicHeaders(jwt),
    body,
    ...init,
  });

/** The text a stream's `content_block_delta` events carry, joined. */
const streamedText = (sse: string) =>
  sse
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => JSON.parse(l.slice("data: ".length)) as Json)
    .filter((e) => e.type === "content_block_delta")
    .map((e) => e.delta.text as string)
    .join("");

const usageRows = async (sessionId: string): Promise<Json[]> =>
  (
    await su.query(
      "select * from app.ai_usage_records where kind = 'work_zone' and work_session_id = $1 order by created_at",
      [sessionId],
    )
  ).rows;

/** Waits until the session has `n` usage rows (the row is written after the stream ended, off the response). */
async function rowsOf(sessionId: string, n: number): Promise<Json[]> {
  await eventually(async () => (await usageRows(sessionId)).length >= n, 5_000);
  return usageRows(sessionId);
}

/** Lets any late usage write land before asserting there is none. */
const settle = () => new Promise((r) => setTimeout(r, 500));

beforeAll(async () => {
  stack = await startModelProxyStack({ env: { LOG_LEVEL: "debug" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  ({ client: sam, userId: samId } = await invite(stack, victor, "sam@example.test", "Sam", "developer"));
  ({ userId: benId } = await invite(stack, victor, "ben@example.test", "Ben", "developer"));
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
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

/** Every test starts from an empty pool with the default policy and no fake behaviour. */
beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.account_pool_policies");
  await stack.upstream.reset();
});

describe("tracer: a proxied Claude generation writes exactly one numeric usage row (D-10, PROXY-06)", () => {
  it("one work_zone row with the stream's counts, the session, the pool account and the owner as requester", async () => {
    const a = await addToken("A", TA);
    const { id, jwt, accountId } = await startProxied();
    expect(accountId).toBe(a);

    const res = await messages(jwt);
    expect(res.status).toBe(200);
    const text = await res.text();
    const output = streamedText(text);
    expect(output.length).toBeGreaterThan(0);

    const rows = await rowsOf(id, 1);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      kind: "work_zone",
      backend: "pool_claude",
      provider: "anthropic",
      model_id: "claude-opus-5-5",
      // ADR-0018's convention: the total input, cache reads included and reported apart (the fake: 100 + 3 cached).
      input_tokens: 103,
      cached_input_tokens: 3,
      output_tokens: output.length,
      reasoning_tokens: null,
      estimated: false,
      work_session_id: id,
      pool_account_id: a,
      requester_user_id: samId,
      generation_id: null,
      conversation_id: null,
      message_id: null,
      cost_micros_usd: null,
    });
    expect(row.subject_id).toMatch(/^[0-9a-f-]{36}$/);

    // A second generation is its own row (one subject per upstream request).
    const again = await messages(jwt);
    await again.text();
    const both = await rowsOf(id, 2);
    expect(both).toHaveLength(2);
    expect(new Set(both.map((r) => r.subject_id)).size).toBe(2);
  });

  it("the author of the running prompt is the requester (a member's prompt in the owner's session)", async () => {
    await addToken("A", TA);
    const { id, jwt } = await startProxied();
    const org = (await su.query("select organization_id from app.work_sessions where id = $1", [id])).rows[0]
      .organization_id as string;
    // Ben's prompt is the one the session is running now (status running), Sam's earlier one completed.
    await su.query(
      `insert into app.work_prompts (organization_id, work_session_id, author_user_id, body, status, position, dispatched_at, completed_at)
       values ($1, $2, $3, 'earlier', 'completed', 1, now() - interval '2 minutes', now() - interval '1 minute'),
              ($1, $2, $4, 'now', 'running', 2, now(), null)`,
      [org, id, samId, benId],
    );
    const res = await messages(jwt);
    await res.text();
    const [row] = await rowsOf(id, 1);
    expect(row!.requester_user_id).toBe(benId);
  });

  it("the client receives exactly the bytes the upstream sent (the tee changes nothing)", async () => {
    await addToken("A", TA);
    const { jwt } = await startProxied();
    const body = messageBody(`same bytes ${MARKER}`);
    const proxied = await (await messages(jwt, body)).text();
    // The same request straight to the fake (no proxy, no tee); only the fake's message counter differs.
    const direct = await (
      await fetch(`${stack.fake.baseUrl}/v1/messages?beta=true`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TA}`,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "oauth-2025-04-20",
          "content-type": "application/json",
        },
        body,
      })
    ).text();
    const normal = (s: string) => s.replace(/msg_fake_\d+/g, "msg_fake_N");
    expect(normal(proxied)).toBe(normal(direct));
    expect(proxied.length).toBeGreaterThan(0);
  });

  it("count_tokens and GET /v1/models add no row", async () => {
    await addToken("A", TA);
    const { id, jwt } = await startProxied();
    const count = await fetch(proxyUrl("/v1/messages/count_tokens?beta=true"), {
      method: "POST",
      headers: anthropicHeaders(jwt),
      body: messageBody(undefined, { stream: false }),
    });
    expect(count.status).toBe(200);
    await count.text();
    const models = await fetch(proxyUrl("/v1/models"), { headers: anthropicHeaders(jwt) });
    expect(models.status).toBe(200);
    await models.text();
    await settle();
    expect(await usageRows(id)).toHaveLength(0);
  });

  it("a non-streaming Messages answer is counted from its JSON usage", async () => {
    await addToken("A", TA);
    const { id, jwt } = await startProxied();
    const res = await messages(jwt, messageBody(`no stream ${MARKER}`, { stream: false }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as Json;
    const [row] = await rowsOf(id, 1);
    expect(row).toMatchObject({
      kind: "work_zone",
      input_tokens: 100,
      cached_input_tokens: null,
      output_tokens: json.usage.output_tokens,
      estimated: false,
      model_id: "claude-opus-5-5",
    });
  });
});

const allUsageRows = async (): Promise<Json[]> =>
  (await su.query("select * from app.ai_usage_records where kind = 'work_zone'")).rows;

describe("cut streams, refusals and throttles (D-10, T-07.18.1-13-04)", () => {
  it("aborted stream records one estimated row with message_start's input tokens", async () => {
    await addToken("A", TA);
    const { id, jwt } = await startProxied();
    const controller = new AbortController();
    // `[[slow]]`: 40 deltas 100 ms apart after message_start, so the client cuts mid-generation.
    const res = await messages(jwt, messageBody(`cut me ${MARKER} [[slow]]`), { signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: content_block_delta")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain("event: message_start");
    controller.abort();
    const rows = await rowsOf(id, 1);
    await settle();
    expect(await usageRows(id)).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "work_zone",
      backend: "pool_claude",
      input_tokens: 100,
      output_tokens: 0,
      estimated: true,
      requester_user_id: samId,
    });
  });

  it("a 401 refusal by the proxy and a 429 from upstream write no row", async () => {
    await addToken("A", TA);
    const { id, jwt } = await startProxied();
    const before = (await allUsageRows()).length;

    const refused = await messages(`${jwt.slice(0, -4)}AAAA`);
    expect(refused.status).toBe(401);
    await refused.text();

    await stack.upstream.setBehaviour("anthropic", TA, "throttle_429", 1);
    const throttled = await messages(jwt);
    expect(throttled.status).toBe(429);
    await throttled.text();

    await settle();
    expect(await usageRows(id)).toHaveLength(0);
    expect((await allUsageRows()).length).toBe(before);
  });
});

describe("no content anywhere (D-10, T-07.18.1-13-01)", () => {
  it("usage rows hold ids, enums and integers only; no row, audit row or log line carries a body or an SSE line", async () => {
    const rows = await allUsageRows();
    expect(rows.length).toBeGreaterThan(0);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const ids = [
      "id",
      "organization_id",
      "requester_user_id",
      "subject_id",
      "work_session_id",
      "pool_account_id",
    ];
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) {
        if (value === null || typeof value === "number" || typeof value === "boolean") continue;
        if (value instanceof Date) continue;
        if (ids.includes(column)) {
          expect(value, column).toMatch(uuid);
          continue;
        }
        if (column === "kind") expect(value).toBe("work_zone");
        else if (column === "backend") expect(value).toBe("pool_claude");
        else if (column === "provider") expect(value).toBe("anthropic");
        else if (column === "model_id") expect(value).toBe("claude-opus-5-5");
        else if (column === "cost_micros_usd") expect(value).toBeNull();
        else throw new Error(`unexpected text column ${column}`);
      }
    }
    const stored = [
      JSON.stringify(rows),
      JSON.stringify((await su.query("select * from app.audit_events")).rows),
    ].join("\n");
    for (const text of [stored, ...stack.logs]) {
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain("data: ");
      expect(text).not.toContain("content_block_delta");
      expect(text).not.toContain("text_delta");
      expect(text).not.toContain(TA);
    }
  });
});
