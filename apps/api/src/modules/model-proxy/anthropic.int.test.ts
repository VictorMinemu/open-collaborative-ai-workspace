import { createHash } from "node:crypto";
import { request } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { type ModelProxyStack, startModelProxyStack } from "../../testing-model-proxy";
import { invite, pairDevice } from "../../testing-workzone";

/**
 * Phase 07.18.1-10 (D-01, D-05, D-06, D-09, D-10; ADR-0055) on a real PostgreSQL + Redis, the full API and the
 * in-process fake Anthropic upstream: a not-signed-in proxy device's Claude Code request reaches Anthropic through the
 * API's model proxy on the session's pool setup-token, byte-identical, and streams back unbuffered.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("A");
const TB = setupToken("B");
/** Text the request bodies carry; it must never reach a log line (D-10). */
const MARKER = "proxy-body-marker-7f3a";
/** Every proxy credential minted in this file (scanned against the logs at the end). */
const SEEN_JWTS: string[] = [];

let stack: ModelProxyStack;
let su: pg.Client;
let victor: TestClient; // admin
let sam: TestClient; // developer, owner of the device
let device: FakeDevice;
let projectId: string;

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const addToken = async (label: string, token: string) =>
  (await ok(victor.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

/** Sam starts a Claude session on the proxy device and brings it to idle; its id and the proxy JWT of its start frame. */
async function startProxied(): Promise<{ id: string; jwt: string; accountId: string }> {
  const created = await ok(
    sam.request("POST", "/api/v1/work-sessions", { projectId, runtime: "claude-code" }),
  );
  const id = created.id as string;
  const frame = await device.command("session.start", id);
  const account = frame.payload.account as Json;
  expect(account.kind).toBe("proxy");
  SEEN_JWTS.push(account.token as string);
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

const messageBody = (extra: Json = {}) =>
  JSON.stringify({
    model: "claude-opus-5-5",
    max_tokens: 64,
    stream: true,
    system: [{ type: "text", text: "You are Claude Code." }],
    messages: [{ role: "user", content: `say hello ${MARKER}` }],
    ...extra,
  });

/** Claude Code's inference request as it sends it under `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`. */
const messages = (jwt: string, body: string = messageBody(), init: RequestInit = {}) =>
  fetch(proxyUrl("/v1/messages?beta=true"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${jwt}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "foo",
      "x-api-key": "junk",
      "content-type": "application/json",
    },
    body,
    ...init,
  });

/** The SSE event names of a stream body, in order. */
const eventNames = (text: string) =>
  text
    .split("\n")
    .filter((l) => l.startsWith("event: "))
    .map((l) => l.slice("event: ".length));

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/** A POST that declares `declaredLength` bytes and sends only `head`, then waits for the answer (status and text). */
function rawPost(
  jwt: string,
  path: string,
  declaredLength: number,
  head: string,
): Promise<{ status: number; text: string }> {
  const url = new URL(proxyUrl(path));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          "content-length": String(declaredLength),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          text += c;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, text });
          req.destroy();
        });
      },
    );
    req.on("error", reject);
    req.write(head);
  });
}

beforeAll(async () => {
  // Five requests a minute per credential (the production default is 600), so the limit test needs six only.
  stack = await startModelProxyStack({
    env: { LOG_LEVEL: "debug", OCW_MODEL_PROXY_RATE_PER_MINUTE: "5" },
  });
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

describe("tracer: a Claude Messages request streams through the proxy on the pool setup-token (D-01, D-06)", () => {
  it("reaches Anthropic with the setup-token and the OAuth beta, byte-identical, and streams back in order", async () => {
    await addToken("A", TA);
    const { jwt } = await startProxied();
    const body = messageBody();
    const before = stack.fake.requests("anthropic").length;

    const res = await messages(jwt, body);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-transform");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("set-cookie")).toBeNull();
    const text = await res.text();
    const names = eventNames(text);
    expect(names[0]).toBe("message_start");
    expect(names.at(-1)).toBe("message_stop");
    expect(names).toContain("content_block_delta");
    expect(names.indexOf("message_delta")).toBeLessThan(names.indexOf("message_stop"));

    const seen = stack.fake.requests("anthropic");
    expect(seen.length).toBe(before + 1);
    const upstream = seen.at(-1)!;
    expect(upstream.path).toBe("/v1/messages");
    expect(upstream.query).toBe("?beta=true");
    expect(upstream.headers.authorization).toBe(`Bearer ${TA}`);
    expect(upstream.headers["anthropic-beta"]).toBe("foo,oauth-2025-04-20");
    expect(upstream.headers["anthropic-version"]).toBe("2023-06-01");
    expect(upstream.headers["x-api-key"]).toBeUndefined();
    expect(upstream.headers.cookie).toBeUndefined();
    expect(upstream.headers.forwarded).toBeUndefined();
    expect(Object.keys(upstream.headers).filter((k) => k.startsWith("x-forwarded-"))).toEqual([]);
    expect(upstream.headers["accept-encoding"]).toBe("identity");
    expect(upstream.rawBodySha256).toBe(sha256(body));
    // The proxy credential never leaves the API.
    expect(JSON.stringify(upstream.headers)).not.toContain(jwt);
  });

  it("streams unbuffered: the first ping of a slow upstream arrives before the upstream finished", async () => {
    await addToken("A", TA);
    const { jwt } = await startProxied();
    await stack.upstream.setBehaviour("anthropic", TA, "slow_stream", 1);
    const started = Date.now();
    const res = await messages(jwt);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let firstPingAt: number | null = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (firstPingAt === null && text.includes("event: ping")) firstPingAt = Date.now();
    }
    const endedAt = Date.now();
    expect(firstPingAt).not.toBeNull();
    // The fake pings every 100 ms for 2 s before the content: a buffering proxy would deliver everything at the end.
    expect(firstPingAt! - started).toBeLessThan(1_500);
    expect(endedAt - firstPingAt!).toBeGreaterThan(1_000);
    expect(eventNames(text).at(-1)).toBe("message_stop");
  });

  it("uses the session's own pool account, sticky across requests (D-09)", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id, jwt, accountId } = await startProxied();
    expect(accountId).toBe(a);
    // The session moved to B (as a switch would). The JWT names no account: the proxy follows the session's row, not a
    // fresh selection (the strategy would pick A, first in the order).
    await su.query("update app.work_sessions set pool_account_id = $1 where id = $2", [b, id]);
    const before = stack.fake.requests("anthropic").length;
    for (let i = 0; i < 2; i++) {
      const res = await messages(jwt);
      expect(res.status).toBe(200);
      await res.text();
    }
    const both = stack.fake.requests("anthropic").slice(before);
    expect(both.map((r) => r.headers.authorization)).toEqual([`Bearer ${TB}`, `Bearer ${TB}`]);
    const row = await su.query("select pool_account_id from app.work_sessions where id = $1", [id]);
    expect(row.rows[0].pool_account_id).toBe(b);
  });
});

describe("resource limits: abort, body size, rate, connections (Security Domain, T-07.18.1-10-06)", () => {
  it("a client that disconnects aborts the upstream request within 2 s", async () => {
    await addToken("A", TA);
    const { jwt } = await startProxied();
    await stack.upstream.setBehaviour("anthropic", TA, "hold_open", 1);
    const controller = new AbortController();
    const res = await messages(jwt, messageBody(), { signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: ping")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain("event: ping");
    const held = stack.fake.requests("anthropic").at(-1)!;
    expect(held.aborted).toBe(false);
    controller.abort();
    await eventually(async () => held.aborted === true, 2_000);
  });

  it("a body over 32 MiB answers 413 request_too_large and never reaches upstream", async () => {
    await addToken("A", TA);
    const { jwt } = await startProxied();
    const before = stack.fake.requests().length;
    // The declared length is over the limit: the proxy answers before reading the body (fetch would hit EPIPE while
    // still uploading, so a raw request declares the length and sends the first bytes only).
    const res = await rawPost(jwt, "/v1/messages?beta=true", 33 * 1024 * 1024, messageBody());
    expect(res.status).toBe(413);
    expect(JSON.parse(res.text)).toEqual({
      type: "error",
      error: { type: "request_too_large", message: expect.any(String) },
    });
    expect(stack.fake.requests().length).toBe(before);
  });

  it("a body over the API's global 2 MiB limit is forwarded byte-identical", async () => {
    await addToken("A", TA);
    const { jwt } = await startProxied();
    const big = messageBody({ padding: "y".repeat(2 * 1024 * 1024 + 4096) });
    const res = await messages(jwt, big);
    expect(res.status).toBe(200);
    expect(eventNames(await res.text()).at(-1)).toBe("message_stop");
    expect(stack.fake.requests("anthropic").at(-1)!.rawBodySha256).toBe(sha256(big));
  });

  it("over the per-credential rate limit: the sixth request in a minute answers 429; another credential is not affected", async () => {
    await addToken("A", TA);
    const first = await startProxied();
    const second = await startProxied();
    const count = (jwt: string) =>
      fetch(proxyUrl("/v1/messages/count_tokens?beta=true"), {
        method: "POST",
        headers: {
          authorization: `Bearer ${jwt}`,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: messageBody({ stream: false }),
      });
    for (let i = 0; i < 5; i++) {
      const res = await count(first.jwt);
      expect(res.status, `request ${i + 1}`).toBe(200);
      await res.text();
    }
    const before = stack.fake.requests().length;
    const limited = await count(first.jwt);
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as Json).error.type).toBe("rate_limit_error");
    expect(stack.fake.requests().length).toBe(before);
    const other = await count(second.jwt);
    expect(other.status).toBe(200);
    await other.text();
  });

  it("15 concurrent streams of 15 sessions all run at once on a database pool of 10 connections", async () => {
    await addToken("A", TA);
    const sessions: string[] = [];
    for (let i = 0; i < 15; i++) sessions.push((await startProxied()).jwt);
    await stack.upstream.setBehaviour("anthropic", TA, "slow_stream", 15);
    const started = Date.now();
    const runs = await Promise.all(
      sessions.map(async (jwt) => {
        const res = await messages(jwt);
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let text = "";
        let firstPingAt = Number.POSITIVE_INFINITY;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          if (firstPingAt === Number.POSITIVE_INFINITY && text.includes("event: ping"))
            firstPingAt = Date.now();
        }
        return { status: res.status, text, firstPingAt, endedAt: Date.now() };
      }),
    );
    for (const run of runs) {
      expect(run.status).toBe(200);
      expect(eventNames(run.text).at(-1)).toBe("message_stop");
    }
    // Every stream was flowing before any of them ended: none waited for a connection another stream held.
    const lastFirstPing = Math.max(...runs.map((r) => r.firstPingAt));
    const firstEnd = Math.min(...runs.map((r) => r.endedAt));
    expect(lastFirstPing).toBeLessThan(firstEnd);
    expect(lastFirstPing - started).toBeLessThan(5_000);
  }, 60_000);

  it("review CR-01: a request without a valid credential is refused before its body is read", async () => {
    const before = stack.fake.requests().length;
    // 30 MiB declared (under the scope's 32 MiB), only the first bytes sent: an unauthenticated caller never gets the
    // API to wait for (and buffer) the rest.
    const answered = await Promise.race([
      rawPost("not-a-jwt", "/v1/messages?beta=true", 30 * 1024 * 1024, messageBody()),
      new Promise<null>((r) => setTimeout(() => r(null), 3_000)),
    ]);
    expect(answered).not.toBeNull();
    expect(answered!.status).toBe(401);
    expect(JSON.parse(answered!.text)).toMatchObject({
      type: "error",
      error: { type: "authentication_error" },
    });
    expect(stack.fake.requests().length).toBe(before);
  });

  it("review CR-01: the rate limit is keyed on the verified session, not on the bearer string", async () => {
    await addToken("A", TA);
    const { jwt } = await startProxied();
    const claims = await stack.built.core.identity.verifyModelProxyToken(jwt);
    expect(claims).not.toBeNull();
    // A second credential of the same session (every prompt frame mints one): it shares the session's bucket.
    const again = (
      await stack.built.core.identity.signModelProxyToken({
        use: "session",
        subject: claims!.sub,
        deviceId: claims!.dev,
        organizationId: claims!.org,
        runtime: claims!.rt,
      })
    ).token;
    SEEN_JWTS.push(again);
    expect(again).not.toBe(jwt);
    const count = (bearer: string) =>
      fetch(proxyUrl("/v1/messages/count_tokens?beta=true"), {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: messageBody({ stream: false }),
      });
    for (const bearer of [jwt, again, jwt, again, jwt]) {
      const res = await count(bearer);
      expect(res.status).toBe(200);
      await res.text();
    }
    const limited = await count(again);
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as Json).error.type).toBe("rate_limit_error");
    // Random bearers are refused as unauthenticated (never a 429 bucket of their own).
    for (let i = 0; i < 7; i++) {
      const res = await count(`random-${i}-${"x".repeat(40)}`);
      expect(res.status).toBe(401);
      await res.text();
    }
  });
});

describe("no content in logs (D-10, T-07.18.1-10-05)", () => {
  it("no API log line carries a request body, a proxy credential, a setup-token or an SSE line", () => {
    expect(stack.logs.length).toBeGreaterThan(0);
    expect(SEEN_JWTS.length).toBeGreaterThan(0);
    for (const line of stack.logs) {
      expect(line).not.toContain(MARKER);
      expect(line).not.toContain(TA);
      expect(line).not.toContain(TB);
      expect(line).not.toContain("data: ");
      expect(line).not.toContain("message_start");
      expect(line).not.toContain("anthropic-beta");
      for (const jwt of SEEN_JWTS) expect(line).not.toContain(jwt);
    }
  });
});
